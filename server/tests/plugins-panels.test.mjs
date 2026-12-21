import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { rejectForeignRequest } from '../guard.mjs';
import { handlePluginApi, PLUGIN_PANEL_EVENTS, streamPluginPanels } from '../plugins/routes.mjs';
import { PluginStore } from '../plugins/store.mjs';

const root = '/api/plugins';
const id = 'local.panel';
const panelPath = `/${id}/panel/`;
const entry = 'panel/index.html';
const host = '127.0.0.1:8093';
const opaque = { host, origin: 'null', 'sec-fetch-site': 'cross-site' };
const fixture = (path) => readFileSync(new URL('./fixtures/plugins/panel/' + path, import.meta.url));
const file = (path, data) => ({ path, base64: Buffer.from(data).toString('base64') });

function files(edit = () => {}, extra = []) {
  const manifest = JSON.parse(fixture('plugin.json'));
  edit(manifest);
  return [
    file('plugin.json', JSON.stringify(manifest)),
    file(entry, fixture(entry)),
    file('panel/panel.js', fixture('panel/panel.js')),
    ...extra
  ];
}

function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'workbench-panels-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const store = new PluginStore(db, { dataDir, profiles: [] });
  const api = (method, path, body, headers = { host }, fingerprint) => {
    const pathname = root + path;
    if (rejectForeignRequest(headers, { method, path: pathname })) return { status: 403 };
    return handlePluginApi(method, pathname, body, store, headers, fingerprint);
  };
  const install = (packageFiles = files()) => {
    const stage = api('POST', '/stage', { files: packageFiles });
    assert.equal(stage.status, 200, JSON.stringify(stage.json));
    assert.equal(stage.json.panels[0].entry, entry);
    const installed = api('POST', '/install', { stageId: stage.json.stageId });
    assert.equal(installed.status, 201, JSON.stringify(installed.json));
    return installed.json.plugin;
  };
  return { api, dataDir, install, store };
}

test('panel manifest validates entry, shape, count and exact permission', (t) => {
  const { api } = setup(t);
  for (const [edit, expected] of [
    [(m) => { m.panels[0].entry = 'panel/panel.js'; }, 'pluginPanelEntry'],
    [(m) => { m.panels[0].entry = 'panel/missing.html'; }, 'pluginPanelEntry'],
    [(m) => { m.panels[0].entry = '../index.html'; }, 'pluginPathInvalid'],
    [(m) => { m.panels[0].other = true; }, 'pluginUnknownField'],
    [(m) => { m.panels.push({ ...m.panels[0] }); }, 'pluginDuplicate'],
    [(m) => { m.panels = Array.from({ length: 6 }, (_, i) => ({ ...m.panels[0], id: 'panel' + i })); }, 'pluginShape'],
    [(m) => { m.permissions = []; }, 'pluginPermissionsMismatch'],
    [(m) => { m.panels = []; }, 'pluginPermissionsMismatch']
  ]) {
    const result = api('POST', '/stage', { files: files(edit) });
    assert.equal(result.status, 400);
    assert.ok(result.json.issues.some(({ key }) => key === expected), JSON.stringify(result.json.issues));
  }
  const five = api('POST', '/stage', { files: files((m) => {
    m.panels = Array.from({ length: 5 }, (_, i) => ({ ...m.panels[0], id: 'panel' + i }));
  }) });
  assert.equal(five.status, 200);
  assert.equal(five.json.panels.length, 5);
});

test('only the enabled current fingerprint can serve verified panel assets', (t) => {
  const { api, dataDir, install } = setup(t);
  const plugin = install();
  const get = () => api('GET', panelPath + entry);
  const enable = (enabled) => assert.equal(api('PATCH', '/' + id, { enabled }).status, 200);
  assert.deepEqual(api('GET', '').json.plugins[0].panels, plugin.panels);
  assert.equal(get().status, 404);
  enable(true);
  assert.deepEqual(get().data, fixture(entry));

  const changed = 'Updated panel';
  const update = files((m) => { m.version = '2.0.0'; }).map((item) =>
    item.path === entry ? file(entry, changed) : item);
  const replacement = install(update);
  assert.notEqual(plugin.fingerprint, replacement.fingerprint);
  assert.equal(get().status, 404);
  enable(true);
  assert.equal(get().data.toString(), changed);
  assert.equal(api('GET', panelPath + entry, undefined, { host }, plugin.fingerprint).status, 404);
  assert.equal(api('GET', panelPath + entry, undefined, { host }, replacement.fingerprint).status, 200);

  const target = join(dataDir, 'plugins', 'packages', id, replacement.fingerprint, entry);
  writeFileSync(target, 'Another panel'); // Same length, different content.
  assert.equal(get().status, 404);
  writeFileSync(target, changed);
  enable(false);
  assert.equal(get().status, 404);
  enable(true);
  assert.equal(api('DELETE', '/' + id).status, 200);
  assert.equal(get().status, 404);
});

test('panel assets have fixed MIME and security headers; other files and unsafe paths are rejected', (t) => {
  const { api, install } = setup(t);
  const assets = [
    ['a.css', 'text/css; charset=utf-8', 'style'],
    ['a.png', 'image/png', 'image'],
    ['a.jpg', 'image/jpeg', 'image'],
    ['a.jpeg', 'image/jpeg', 'image'],
    ['a.gif', 'image/gif', 'image'],
    ['a.webp', 'image/webp', 'image'],
    ['a.svg', 'image/svg+xml', 'image'],
    ['a.woff2', 'font/woff2', 'font'],
    ['panel/panel.js', 'text/javascript; charset=utf-8', 'script']
  ];
  const extra = assets.slice(0, -1).map(([path]) => file(path, 'asset'));
  extra.push(file('private.json', '{}'), file('helper.mjs', ''), file('panel/a #%.css', 'x'));
  install(files(undefined, extra));
  assert.equal(api('PATCH', '/' + id, { enabled: true }).status, 200);

  const document = api('GET', panelPath + entry, undefined, {
    host, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe'
  });
  assert.equal(document.status, 200);
  assert.deepEqual(document.headers, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; form-action 'none'; frame-ancestors 'self'; base-uri 'none'; sandbox allow-scripts",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store'
  });
  for (const [path, type, dest] of assets) {
    const response = api('GET', panelPath + path, undefined, { ...opaque, 'sec-fetch-dest': dest });
    assert.equal(response.status, 200, path);
    assert.equal(response.headers['content-type'], type);
    assert.equal(response.headers['access-control-allow-origin'],
      dest === 'font' || dest === 'script' ? 'null' : undefined);
  }
  assert.equal(api('GET', panelPath + 'a.svg', undefined, { host, 'sec-fetch-dest': 'document' }).status, 404);
  assert.equal(api('GET', panelPath + 'panel/a%20%23%25.css').status, 200);
  for (const path of ['plugin.json', 'private.json', 'helper.mjs', 'missing.png']) {
    assert.equal(api('GET', panelPath + path).status, 404, path);
  }
  for (const path of ['../index.html', '%2e%2e/index.html', '%2E%2E%5Cindex.html',
    '..%2F..%2Fremote.html', 'C%3A%5Cindex.html', '%00.html', '%2findex.html', 'bad%ff.html']) {
    assert.equal(api('GET', panelPath + path).status, 400, path);
  }
  assert.equal(api('HEAD', panelPath + entry).status, 405);
});

test('guard rejects opaque and cross-site reads and writes outside panel GETs', () => {
  for (const [method, path] of [
    ['GET', '/api/settings'], ['GET', '/api/sessions'], ['GET', '/api/plugins'], ['GET', PLUGIN_PANEL_EVENTS],
    ['PATCH', '/api/settings'], ['POST', '/api/sessions'], ['DELETE', '/api/plugins/local.panel'],
    ['POST', root + panelPath + entry], ['HEAD', root + panelPath + entry]
  ]) {
    for (const headers of [opaque, { host, origin: 'null' }, { host, 'sec-fetch-site': 'cross-site' }]) {
      assert.equal(typeof rejectForeignRequest(headers, { method, path }), 'string', `${method} ${path}`);
    }
  }
  const path = root + panelPath + entry;
  assert.equal(rejectForeignRequest(opaque, { method: 'GET', path }), null);
  assert.ok(rejectForeignRequest({ ...opaque, 'sec-fetch-dest': 'empty' }, { path }));
  assert.ok(rejectForeignRequest({ ...opaque, host: 'outside.example' }, { path }));
  assert.ok(rejectForeignRequest({ ...opaque, origin: 'https://outside.example' }, { path }));
});

test('panel event stream publishes enabled fingerprints and removes closed subscribers', (t) => {
  const { api, install, store } = setup(t);
  const plugin = install();
  const messages = [];
  const response = new EventEmitter();
  response.writeHead = (status, headers) => {
    assert.equal(status, 200);
    assert.equal(headers['content-type'], 'text/event-stream; charset=utf-8');
    assert.equal(headers['cache-control'], 'no-store');
  };
  response.write = (event) => { messages.push(JSON.parse(event.slice('data: '.length))); };
  streamPluginPanels({ resume() {} }, response, store);

  api('PATCH', '/' + id, { enabled: true });
  api('PATCH', '/' + id, { enabled: false });
  api('PATCH', '/' + id, { enabled: true });
  const update = install(files((m) => { m.version = '2.0.0'; }));
  api('PATCH', '/' + id, { enabled: true });
  api('DELETE', '/' + id);
  response.emit('close');
  install();
  api('PATCH', '/' + id, { enabled: true });
  assert.deepEqual(messages, [
    {}, { [id]: plugin.fingerprint }, {}, { [id]: plugin.fingerprint },
    {}, { [id]: update.fingerprint }, {}
  ]);
});
