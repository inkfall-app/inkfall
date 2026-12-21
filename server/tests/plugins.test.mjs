import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { rejectForeignRequest } from '../guard.mjs';
import { handlePluginApi, pluginBodyLimit } from '../plugins/routes.mjs';
import { PluginStore } from '../plugins/store.mjs';
import { loadProfiles, matchProfile, profileStatus, validateProfile } from '../profiles.mjs';

const root = '/api/plugins';
const id = 'local.notes';
const renderPath = '/local.notes/commands/outline/render';
const builtinProfiles = loadProfiles(fileURLToPath(new URL('../profiles/', import.meta.url)));
const fixture = (path) => readFileSync(new URL('./fixtures/plugins/' + path, import.meta.url));
const outline = fixture('outline/prompts/outline.md');
const manifest = () => JSON.parse(fixture('outline/plugin.json').toString('utf8'));
const file = (path, data = '') => ({ path, base64: Buffer.from(data).toString('base64') });
const upload = (data = manifest(), template = outline) => [
  file('plugin.json', JSON.stringify(data)),
  file('prompts/outline.md', template)
];
const editManifest = (edit, template) => {
  const data = manifest();
  edit(data);
  return upload(data, template);
};

function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'workbench-plugins-'));
  let db;
  let store;
  let profiles;
  const start = () => {
    db = new DatabaseSync(join(dataDir, 'workbench.db'));
    profiles = builtinProfiles.slice();
    store = new PluginStore(db, { dataDir, profiles });
  };
  const call = (method, path = '', body = {}) => handlePluginApi(method, root + path, body, store);
  const staging = join(dataDir, 'plugins', 'staging');
  const packages = join(dataDir, 'plugins', 'packages');
  const stage = (files = upload()) => {
    const res = call('POST', '/stage', { files });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json;
  };
  const install = (preview = stage()) => {
    const res = call('POST', '/install', { stageId: preview.stageId });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.plugin;
  };
  t.after(() => {
    db?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  start();
  return {
    staging, packages, call, stage, install,
    profiles: () => profiles,
    db: () => db,
    restart() {
      db.close();
      start();
    }
  };
}

function rejectUpload(call, staging, files, key, field) {
  const { status, json } = call('POST', '/stage', { files });
  assert.equal(status, 400, JSON.stringify(json));
  assert.ok(json.reasons.length > 0);
  assert.ok(json.issues.some((issue) => issue.key === key &&
    (field === undefined || issue.params.field === field)), JSON.stringify(json));
  assert.deepEqual(readdirSync(staging), []);
}

test('manifest fixtures reject unknown components, invalid versions and undeclared variables', (t) => {
  const { call, staging } = setup(t);
  const bad = (name) => file('plugin.json', fixture(name + '/plugin.json'));
  const result = call('POST', '/stage', { files: [bad('unsupported')] });
  assert.equal(result.status, 400);
  assert.deepEqual(result.json.issues.filter(({ key }) => key === 'pluginUnknownField').map(({ params }) => params.value),
    ['widgets']);
  rejectUpload(call, staging, [bad('invalid-schema')], 'pluginShape');
  rejectUpload(call, staging, [bad('undeclared'), file('outline.txt', fixture('undeclared/outline.txt'))], 'pluginVariable');
});

test('validates every manifest field, permissions, command and argument', async (t) => {
  const { call, staging } = setup(t);
  const cases = [
    ['invalid JSON', [file('plugin.json', '{')], 'pluginInvalidManifest'],
    ['non-object JSON', [file('plugin.json', '[]')], 'pluginInvalidManifest'],
    ['invalid manifest UTF-8', [file('plugin.json', [255])], 'pluginInvalidManifest'],
    ['missing plugin.json', [file('nested/other.json', '{}')], 'pluginMissingManifest'],
    ['unknown field', (m) => { m.metadata = {}; }, 'pluginUnknownField'],
    ['plugin ID pattern', (m) => { m.id = 'Upper'; }, 'pluginShape', 'id'],
    ['plugin ID length', (m) => { m.id = 'x'.repeat(65); }, 'pluginShape', 'id'],
    ['plugin ID reserved basename', (m) => { m.id = 'con.notes'; }, 'pluginPathInvalid', 'id'],
    ['blank name', (m) => { m.name = ''; }, 'pluginTextLength', 'name'],
    ['name too long', (m) => { m.name = 'a'.repeat(101); }, 'pluginTextLength', 'name'],
    ['missing version', (m) => { delete m.version; }, 'pluginTextLength', 'version'],
    ['version too long', (m) => { m.version = 'a'.repeat(65); }, 'pluginTextLength', 'version'],
    ['missing description', (m) => { delete m.description; }, 'pluginTextLength', 'description'],
    ['description too long', (m) => { m.description = 'a'.repeat(2001); }, 'pluginTextLength', 'description'],
    ['missing permissions', (m) => { delete m.permissions; }, 'pluginPermissionsMismatch'],
    ['absent permission', (m) => { m.permissions = []; }, 'pluginPermissionsMismatch'],
    ['unneeded permission', (m) => { m.commands = []; }, 'pluginPermissionsMismatch'],
    ['unknown permission', (m) => { m.permissions = ['unknown']; }, 'pluginPermissionsMismatch'],
    ['duplicate permission', (m) => { m.permissions.push(m.permissions[0]); }, 'pluginPermissionsMismatch'],
    ['commands type', (m) => { m.commands = null; }, 'pluginShape', 'commands'],
    ['command type', (m) => { m.commands = [false]; }, 'pluginShape', 'commands[0]'],
    ['command ID pattern', (m) => { m.commands[0].id = 'x/xx'; }, 'pluginShape', 'commands[0].id'],
    ['duplicate command ID', (m) => { m.commands.push(m.commands[0]); }, 'pluginDuplicate'],
    ['missing title', (m) => { delete m.commands[0].title; }, 'pluginTextLength', 'commands[0].title'],
    ['title too long', (m) => { m.commands[0].title = 'x'.repeat(101); }, 'pluginTextLength', 'commands[0].title'],
    ['command extra field', (m) => { m.commands[0].mode = 'text'; }, 'pluginUnknownField'],
    ['template path', (m) => { m.commands[0].template = '../outline.md'; }, 'pluginPathInvalid'],
    ['missing template file', (m) => { m.commands[0].template = 'missing.md'; }, 'pluginTemplateMissing'],
    ['template at unlisted path', [file('plugin.json', JSON.stringify(manifest()))], 'pluginTemplateMissing'],
    ['template too large', upload(manifest(), Buffer.alloc(32 * 1024 + 1, 65)), 'pluginTemplateText'],
    ['template invalid UTF-8', upload(manifest(), [255]), 'pluginTemplateText'],
    ['template NUL', upload(manifest(), 'abc\0def'), 'pluginTemplateText'],
    ['expression', upload(manifest(), '{{topic + context}}'), 'pluginVariable'],
    ['arguments missing', (m) => { delete m.commands[0].arguments; }, 'pluginShape', 'commands[0].arguments (0–10)'],
    ['arguments too many', (m) => { m.commands[0].arguments = Array(11).fill({}); }, 'pluginShape'],
    ['argument type', (m) => { m.commands[0].arguments = [null]; }, 'pluginShape', 'commands[0].arguments[0]'],
    ['argument name pattern', (m) => { m.commands[0].arguments[0].name = '0topic'; }, 'pluginShape', 'commands[0].arguments[0].name'],
    ['argument name length', (m) => { m.commands[0].arguments[0].name = 'a'.repeat(33); }, 'pluginShape', 'commands[0].arguments[0].name'],
    ['duplicate argument', (m) => { m.commands[0].arguments.push(m.commands[0].arguments[0]); }, 'pluginDuplicate'],
    ['argument extra field', (m) => { m.commands[0].arguments[0].default = 'default'; }, 'pluginUnknownField'],
    ['argument label missing', (m) => { delete m.commands[0].arguments[0].label; }, 'pluginTextLength'],
    ['argument label too long', (m) => { m.commands[0].arguments[0].label = 'a'.repeat(101); }, 'pluginTextLength'],
    ['argument required type', (m) => { m.commands[0].arguments[0].required = 'yes'; }, 'pluginShape']
  ];
  for (const [label, input, key, field] of cases) {
    await t.test(label, () => rejectUpload(call, staging, typeof input === 'function' ? editManifest(input) : input, key, field));
  }
});

test('rejects ambiguous or unsafe paths and never creates staging for invalid uploads', async (t) => {
  const { call, staging } = setup(t);
  for (const [label, path] of [
    ['absolute', '/notes.txt'], ['drive', 'C:\\notes.txt'], ['drive-relative', 'C:notes.txt'],
    ['UNC', '\\\\host\\share\\notes.txt'], ['parent', '../notes.txt'], ['mixed separators', 'a/b\\../notes.txt'],
    ['dot', 'a/./notes.txt'], ['empty segment', 'a//notes.txt'], ['empty path', ''],
    ['trailing separator', 'a/'], ['NUL', 'notes\0.txt'], ['control', 'notes\u0085.txt'],
    ['device', 'CON'], ['device with extension', 'NUL.txt'], ['COM with extension', 'COM1.txt'],
    ['LPT superscript device', 'a/LPT².txt'], ['data stream', 'notes.txt:stream'],
    ['trailing dot', 'notes.txt.'], ['trailing space', 'notes.txt '], ['trailing folder space', 'a /notes.txt'],
    ['invalid Windows character', 'note?.txt']
  ]) {
    await t.test(label, () => rejectUpload(call, staging, [...upload(), file(path)], 'pluginPathInvalid'));
  }
  for (const [label, pair] of [
    ['duplicate', ['a.txt', 'a.txt']], ['case fold', ['A.txt', 'a.txt']],
    ['slash normalization', ['a/b.txt', 'a\\b.txt']], ['Unicode normalization', ['é.txt', 'e\u0301.txt']],
    ['directory casing', ['Dir/a.txt', 'dir/b.txt']], ['file and directory', ['a', 'a/b.txt']]
  ]) {
    await t.test(label, () => rejectUpload(call, staging, [...upload(), ...pair.map((path) => file(path))], 'pluginFileConflict'));
  }
});

test('limits files, nesting, encoding and body size', (t) => {
  const { call, staging } = setup(t);
  rejectUpload(call, staging, [], 'pluginFileCount');
  rejectUpload(call, staging, [...upload(), ...Array.from({ length: 199 }, (_, i) => file('extra-' + i))], 'pluginFileCount');
  rejectUpload(call, staging, [...upload(), file('a/b/c/d/e/f/g/h/i.txt')], 'pluginPathDepth');
  const nested = [...upload(), file('a/b/c/d/e/f/g/h/i.txt')].map(({ path, base64 }) => ({ path: 'root/' + path, base64 }));
  rejectUpload(call, staging, nested, 'pluginPathDepth');
  rejectUpload(call, staging, [...upload(), { path: 'bad.txt', base64: 'abc*' }], 'pluginBase64');
  rejectUpload(call, staging, [...upload(), { path: 'bad.txt', base64: 'YR==' }], 'pluginBase64');
  rejectUpload(call, staging, [...upload(), file('huge.bin', Buffer.alloc(1024 * 1024 + 1))], 'pluginFileSize');
  const encoded = Buffer.alloc(1024 * 1024).toString('base64');
  const large = [...upload(), ...Array.from({ length: 5 }, (_, i) => ({ path: 'big-' + i, base64: encoded }))];
  rejectUpload(call, staging, large, 'pluginTotalSize');
  assert.equal(call('POST', '/stage', { path: 'C:\\local-folder' }).status, 400);
  assert.equal(call('POST', '/stage', { files: [...upload(), { path: [], base64: '' }] }).status, 400);
  assert.deepEqual(readdirSync(staging), []);
  assert.equal(pluginBodyLimit('POST', root + '/stage'), 8 * 1024 * 1024);
  assert.equal(pluginBodyLimit('POST', root + renderPath), 256 * 1024);
  assert.equal(pluginBodyLimit('POST', root + '/install'), undefined);
  assert.equal(pluginBodyLimit('GET', root + '/stage'), undefined);
  assert.ok(Buffer.byteLength(JSON.stringify({ files: large })) < pluginBodyLimit('POST', root + '/stage'));
  assert.ok(rejectForeignRequest({ host: 'localhost:8090', 'sec-fetch-site': 'cross-site' }, { method: 'POST', path: root + '/stage' }));
});

test('stages browser folder paths and derives a stable fingerprint independent of order and wrapper', (t) => {
  const { call, stage, staging } = setup(t);
  const files = [...upload(), file('a/b/c/d/e/f/g/h.txt')];
  const browser = files.map(({ path, base64 }) => ({ path: '笔记助手\\' + path, base64 })).reverse();
  const preview = stage(browser);
  assert.match(preview.stageId, /^[a-f0-9]{32}$/);
  assert.match(preview.fingerprint, /^[a-f0-9]{16}$/);
  assert.equal(preview.name, '笔记助手');
  assert.deepEqual(preview.permissions, ['commands:contribute']);
  assert.equal(preview.commands[0].title, '整理提纲');
  assert.equal(preview.isUpdate, false);
  assert.equal(preview.oldVersion, null);
  assert.equal(stage(files).fingerprint, preview.fingerprint);
  assert.equal(call('GET').json.plugins.length, 0);
  assert.equal(call('DELETE', '/stage/' + preview.stageId).status, 200);
  assert.equal(existsSync(join(staging, preview.stageId)), false);
  assert.equal(call('POST', '/install', { stageId: preview.stageId }).status, 404);
});

test('installs disabled, enables, persists on restart, updates disabled, and uninstalls', (t) => {
  const { call, staging, packages, stage, install, restart } = setup(t);
  const plugin = install();
  assert.equal(plugin.enabled, false);
  assert.equal(plugin.source, '本地目录');
  assert.ok(Number.isInteger(plugin.installedAt));
  assert.deepEqual(call('GET').json.plugins, [plugin]);
  assert.deepEqual(readdirSync(staging), []);
  const installed = join(packages, id, plugin.fingerprint);
  assert.ok(readFileSync(join(installed, 'prompts', 'outline.md')).equals(outline));
  assert.deepEqual(call('GET', '/commands').json.commands, []);
  assert.equal(call('POST', renderPath, { arguments: { topic: 'test' } }).status, 404);
  const enabled = call('PATCH', '/' + id, { enabled: true }).json.plugin;
  assert.equal(enabled.enabled, true);
  const commands = call('GET', '/commands').json.commands;
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command, '/local.notes:outline');
  assert.equal(commands[0].pluginName, plugin.name);
  assert.equal(call('PATCH', '/' + id, { enabled: false }).json.plugin.enabled, false);
  assert.deepEqual(call('GET', '/commands').json.commands, []);
  call('PATCH', '/' + id, { enabled: true });
  restart();
  assert.deepEqual(call('GET').json.plugins, [enabled]);
  assert.deepEqual(call('GET', '/commands').json.commands, commands);
  const update = stage(editManifest((m) => { m.version = '2.0.0'; }));
  assert.equal(update.isUpdate, true);
  assert.equal(update.oldVersion, '1.0.0');
  assert.equal(call('GET').json.plugins[0].enabled, true);
  const updated = install(update);
  assert.equal(updated.enabled, false);
  assert.equal(updated.version, '2.0.0');
  assert.notEqual(updated.fingerprint, plugin.fingerprint);
  assert.equal(existsSync(installed), false);
  assert.deepEqual(readdirSync(join(packages, id)), [updated.fingerprint]);
  assert.deepEqual(call('GET', '/commands').json.commands, []);
  assert.equal(call('DELETE', '/' + id).status, 200);
  assert.deepEqual(readdirSync(packages), []);
  assert.deepEqual(readdirSync(staging), []);
  restart();
  assert.deepEqual(call('GET').json.plugins, []);
});

test('unchanged reinstall and content-only update are both disabled', (t) => {
  const { call, stage, install, packages } = setup(t);
  const first = install();
  call('PATCH', '/' + id, { enabled: true });
  const identical = install(stage());
  assert.equal(identical.fingerprint, first.fingerprint);
  assert.equal(identical.enabled, false);
  call('PATCH', '/' + id, { enabled: true });
  const next = install(stage(upload(manifest(), '{{topic}} / {{context}}')));
  assert.equal(next.version, first.version);
  assert.notEqual(next.fingerprint, first.fingerprint);
  assert.equal(next.enabled, false);
  assert.deepEqual(readdirSync(join(packages, id)), [next.fingerprint]);
});

test('expires staged uploads and cleans orphan directories on restart', (t) => {
  const { call, stage, staging, packages, install, restart } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const expired = stage();
  t.mock.timers.tick(30 * 60 * 1000);
  assert.deepEqual(readdirSync(staging), []);
  assert.equal(call('POST', '/install', { stageId: expired.stageId }).status, 404);
  const installed = install();
  stage();
  mkdirSync(join(packages, 'orphan', '0123456789abcdef'), { recursive: true });
  mkdirSync(join(packages, id, '0123456789abcdef'));
  restart();
  assert.deepEqual(readdirSync(staging), []);
  assert.deepEqual(readdirSync(packages), [id]);
  assert.deepEqual(readdirSync(join(packages, id)), [installed.fingerprint]);
});

test('rejects changes to staged content and stale update previews', (t) => {
  const { call, stage, staging, install } = setup(t);
  const changed = stage();
  writeFileSync(join(staging, changed.stageId, 'prompts', 'outline.md'), '{{topic}}');
  assert.equal(call('POST', '/install', { stageId: changed.stageId }).status, 409);
  assert.deepEqual(readdirSync(staging), []);
  const stale = stage();
  const first = install(stage(editManifest((m) => { m.version = '2.0.0'; })));
  assert.equal(call('POST', '/install', { stageId: stale.stageId }).status, 409);
  assert.deepEqual(call('GET').json.plugins, [first]);
  assert.deepEqual(readdirSync(staging), []);
});

test('a failed database commit preserves the old version and permits retry', (t) => {
  const { call, stage, staging, packages, install, db } = setup(t);
  const first = install();
  call('PATCH', '/' + id, { enabled: true });
  const next = stage(editManifest((m) => { m.version = '2.0.0'; }));
  db().exec("CREATE TRIGGER reject_update BEFORE UPDATE ON plugins BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
  assert.throws(() => call('POST', '/install', { stageId: next.stageId }), /test failure/);
  assert.deepEqual(readdirSync(join(packages, id)), [first.fingerprint]);
  assert.deepEqual(readdirSync(staging), [next.stageId]);
  assert.equal(call('GET').json.plugins[0].enabled, true);
  db().exec('DROP TRIGGER reject_update;');
  assert.equal(install(next).version, '2.0.0');
});

test('detects changes to installed files and repairs the package with a reinstall', (t) => {
  const { call, packages, install, restart } = setup(t);
  const plugin = install();
  call('PATCH', '/' + id, { enabled: true });
  writeFileSync(join(packages, id, plugin.fingerprint, 'prompts', 'outline.md'), 'changed');
  restart();
  assert.equal(call('GET').json.plugins[0].enabled, false);
  assert.equal(call('PATCH', '/' + id, { enabled: true }).status, 409);
  const repaired = install();
  assert.equal(repaired.fingerprint, plugin.fingerprint);
  assert.equal(call('PATCH', '/' + id, { enabled: true }).status, 200);
});

test('renders exact literals, optional values, and rejects invalid arguments or inactive commands', (t) => {
  const { call, install, stage } = setup(t);
  install(stage(upload(manifest(), 'A {{topic}} B {{context}} C {{topic}}')));
  call('PATCH', '/' + id, { enabled: true });
  assert.deepEqual(call('POST', renderPath, { arguments: { topic: '$& $1 {{context}}', context: '<b>' } }).json,
    { text: 'A $& $1 {{context}} B <b> C $& $1 {{context}}' });
  assert.equal(call('POST', renderPath, { arguments: { topic: '字'.repeat(1365) + 'a' } }).status, 200);
  assert.equal(call('POST', renderPath, { arguments: { topic: 'x' } }).json.text, 'A x B  C x');
  for (const args of [{}, { context: 'only' }, { topic: '' }, { topic: '  ' }, { topic: 42 },
    { topic: '字'.repeat(1366) }, { topic: 'x', unexpected: 'x' }, null, ['x']]) {
    assert.equal(call('POST', renderPath, { arguments: args }).status, 400);
  }
  assert.equal(call('POST', '/missing/commands/outline/render', {}).status, 404);
  assert.equal(call('POST', '/local.notes/commands/missing/render', {}).status, 404);
  call('PATCH', '/' + id, { enabled: false });
  assert.equal(call('POST', renderPath, { arguments: { topic: 'x' } }).status, 404);
  install(stage(upload(manifest(), '{{topic}}'.repeat(300))));
  call('PATCH', '/' + id, { enabled: true });
  assert.equal(call('POST', renderPath, { arguments: { topic: 'x'.repeat(4096) } }).status, 400);
});

test('validates API methods and handles IDs matching reserved endpoint names', (t) => {
  const { call, stage, install } = setup(t);
  assert.equal(call('PUT', '/stage').status, 405);
  assert.equal(call('POST', '/install', { stageId: '../outside' }).status, 400);
  assert.equal(call('PATCH', '/' + id, { enabled: 'yes' }).status, 400);
  assert.equal(call('PATCH', '/' + id, { enabled: true }).status, 404);
  assert.equal(call('DELETE', '/stage/anything'), null);
  for (const id of ['stage', 'stage-zip', 'install', 'commands']) {
    install(stage(editManifest((m) => { m.id = id; })));
    assert.equal(call('PATCH', '/' + id, { enabled: true }).status, 200);
    assert.equal(call('GET', '/commands').json.commands[0].pluginId, id);
    assert.equal(call('DELETE', '/' + id).status, 200);
  }
});

function makeZip(entries, { comment = '', changeEnd } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const {
      path, data = '', method = 0, packedData, flags = 0, attributes = 0, descriptor,
      localExtra = Buffer.alloc(0), centralExtra = Buffer.alloc(0), changeLocal, changeCentral
    } = entry;
    const name = Buffer.from(path);
    const plain = Buffer.from(data);
    const packed = packedData ?? (method === 8 ? deflateRawSync(plain) : plain);
    const mask = flags | (descriptor ? 8 : 0);
    const values = [crc32(plain), packed.length, plain.length];

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(mask, 6);
    local.writeUInt16LE(method, 8);
    if (!descriptor) values.forEach((value, index) => local.writeUInt32LE(value, 14 + index * 4));
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    const localName = Buffer.from(name);
    changeLocal?.(local, localName);
    const tail = Buffer.alloc(descriptor === 'signed' ? 16 : descriptor ? 12 : 0);
    if (descriptor === 'signed') tail.writeUInt32LE(0x08074b50);
    if (descriptor) values.forEach((value, index) => tail.writeUInt32LE(value, tail.length - 12 + index * 4));
    locals.push(local, localName, localExtra, packed, tail);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(0x0314, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(mask, 8);
    header.writeUInt16LE(method, 10);
    values.forEach((value, index) => header.writeUInt32LE(value, 16 + index * 4));
    header.writeUInt16LE(name.length, 28);
    header.writeUInt16LE(centralExtra.length, 30);
    header.writeUInt32LE(attributes, 38);
    header.writeUInt32LE(offset, 42);
    changeCentral?.(header, tail);
    central.push(header, name, centralExtra);
    offset += local.length + name.length + localExtra.length + packed.length + tail.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const commentBytes = Buffer.from(comment);
  end.writeUInt16LE(commentBytes.length, 20);
  changeEnd?.(end);
  return Buffer.concat([...locals, directory, end, commentBytes]);
}

const zipFiles = () => upload().map(({ path, base64 }) => ({ path, data: Buffer.from(base64, 'base64') }));
const stageZip = (call, zip) => call('POST', '/stage-zip', { base64: zip.toString('base64') });

test('ZIP and folder upload stage the same files and fingerprint across compression and ZIP metadata', (t) => {
  const { call, stage, install, staging } = setup(t);
  const files = [...zipFiles(), { path: '额外.txt', data: '说明' }, { path: 'empty.txt', data: '' }];
  const folder = stage(files.map(({ path, data }) => file('示例/' + path, data)));
  for (const method of [0, 8]) {
    const entries = [
      { path: '示例/', flags: 0x800, attributes: 0x41ed0010 },
      ...files.map((entry, index) => ({
        ...entry, path: '示例/' + entry.path, flags: 0x800, method,
        descriptor: ['signed', 'plain'][index], attributes: 0x81a40000
      })).reverse()
    ];
    const result = stageZip(call, makeZip(entries, { comment: '合法注释' }));
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.fingerprint, folder.fingerprint);
    assert.deepEqual(result.json.commands, folder.commands);
    const installed = install(result.json);
    assert.equal(installed.source, '本地 ZIP');
    assert.equal(installed.enabled, false);
  }
  assert.equal(call('DELETE', '/stage/' + folder.stageId).status, 200);
  assert.deepEqual(readdirSync(staging), []);
  assert.equal(pluginBodyLimit('POST', root + '/stage-zip'), pluginBodyLimit('POST', root + '/stage'));
  assert.ok(rejectForeignRequest({ host: 'localhost', 'sec-fetch-site': 'cross-site' }, {
    method: 'POST', path: root + '/stage-zip'
  }));
});

test('ZIP rejects unsupported, unsafe and inconsistent records before staging', async (t) => {
  const { call, staging } = setup(t);
  const withExtra = (entry) => makeZip([...zipFiles(), { path: 'extra', data: 'extra', ...entry }]);
  const withEnd = (changeEnd) => makeZip(zipFiles(), { changeEnd });
  const zip64Extra = Buffer.from([1, 0, 0, 0]);
  const cases = [
    ['encrypted', () => withExtra({ flags: 1 }), 'pluginZipEncrypted'],
    ['unknown flags', () => withExtra({ flags: 0x40 }), 'pluginZipInvalid'],
    ['ZIP64 count', () => withEnd((b) => b.writeUInt16LE(0xffff, 10)), 'pluginZip64'],
    ['ZIP64 central offset', () => withEnd((b) => b.writeUInt32LE(0xffffffff, 16)), 'pluginZip64'],
    ['ZIP64 central extra', () => withExtra({ centralExtra: zip64Extra }), 'pluginZip64'],
    ['ZIP64 local extra', () => withExtra({ localExtra: zip64Extra }), 'pluginZip64'],
    ['ZIP64 packed size', () => withExtra({ changeCentral: (b) => b.writeUInt32LE(0xffffffff, 20) }), 'pluginZip64'],
    ['ZIP64 locator', () => {
      const archive = makeZip(zipFiles());
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50);
      return Buffer.concat([archive.subarray(0, -22), locator, archive.subarray(-22)]);
    }, 'pluginZipInvalid'],
    ['other disk', () => withEnd((b) => b.writeUInt16LE(1, 4)), 'pluginZipMultiDisk'],
    ['central directory on another disk', () => withEnd((b) => b.writeUInt16LE(1, 6)), 'pluginZipMultiDisk'],
    ['unequal counts', () => withEnd((b) => b.writeUInt16LE(1, 8)), 'pluginZipMultiDisk'],
    ['entry on another disk', () => withExtra({ changeCentral: (b) => b.writeUInt16LE(1, 34) }), 'pluginZipMultiDisk'],
    ['unsupported method', () => withExtra({ method: 12 }), 'pluginZipMethod'],
    ['bytes after comment', () => Buffer.concat([makeZip(zipFiles(), { comment: 'note' }), Buffer.from([1])]), 'pluginZipInvalid'],
    ['truncated comment', () => makeZip(zipFiles(), { comment: 'note' }).subarray(0, -1), 'pluginZipInvalid'],
    ['central out of bounds', () => withEnd((b) => b.writeUInt32LE(0xfffffffe, 12)), 'pluginZipInvalid'],
    ['bad central entry size', () => withExtra({ changeCentral: (b) => b.writeUInt16LE(0xffff, 28) }), 'pluginZipInvalid'],
    ['invalid extra field size', () => withExtra({ localExtra: Buffer.from([2, 0, 1, 0]) }), 'pluginZipInvalid'],
    ['symlink', () => withExtra({ attributes: 0xa1ff0000 }), 'pluginZipFileType'],
    ['directory symlink', () => withExtra({ path: 'link/', data: '', attributes: 0xa1ff0000 }), 'pluginZipFileType'],
    ['FIFO', () => withExtra({ attributes: 0x11a40000 }), 'pluginZipFileType'],
    ['directory with data', () => withExtra({ path: 'dir/' }), 'pluginZipInvalid'],
    ['non-ASCII without UTF-8 flag', () => withExtra({ path: '笔记.txt' }), 'pluginZipEncoding'],
    ['invalid UTF-8', () => withExtra({ path: Buffer.from([255]), flags: 0x800 }), 'pluginZipEncoding'],
    ['local filename mismatch', () => withExtra({ changeLocal: (_, name) => { name[0] = 97; } }), 'pluginZipInvalid'],
    ['local method mismatch', () => withExtra({ changeLocal: (b) => b.writeUInt16LE(8, 8) }), 'pluginZipInvalid'],
    ['local flags mismatch', () => withExtra({ changeLocal: (b) => b.writeUInt16LE(0x800, 6) }), 'pluginZipInvalid'],
    ['local size mismatch', () => withExtra({ changeLocal: (b) => b.writeUInt32LE(4, 22) }), 'pluginZipInvalid'],
    ['local packed size mismatch', () => withExtra({ changeLocal: (b) => b.writeUInt32LE(4, 18) }), 'pluginZipInvalid'],
    ['local CRC mismatch', () => withExtra({ changeLocal: (b) => b.writeUInt32LE(0, 14) }), 'pluginZipInvalid'],
    ['local offset outside ZIP', () => withExtra({ changeCentral: (b) => b.writeUInt32LE(0xfffffffe, 42) }), 'pluginZipInvalid'],
    ['overlapping local records', () => withExtra({ changeCentral: (b) => b.writeUInt32LE(0, 42) }), 'pluginZipInvalid'],
    ['descriptor size mismatch', () => withExtra({
      descriptor: 'signed', changeCentral: (_, tail) => tail.writeUInt32LE(4, 12)
    }), 'pluginZipInvalid'],
    ['CRC disagrees with contents', () => withExtra({ packedData: Buffer.from('other') }), 'pluginZipIntegrity'],
    ['invalid deflate data', () => withExtra({ method: 8, packedData: Buffer.from([255]) }), 'pluginZipInflate'],
    ['deflate exceeds declared size', () => withExtra({
      data: 'x', method: 8, packedData: deflateRawSync('more output')
    }), 'pluginZipInflate'],
    ['bytes after deflate stream', () => withExtra({
      method: 8, packedData: Buffer.concat([deflateRawSync('extra'), Buffer.from([1])])
    }), 'pluginZipInvalid'],
    ['relative escape', () => withExtra({ path: '../extra' }), 'pluginPathInvalid'],
    ['directory path escape', () => withExtra({ path: '../', data: '' }), 'pluginPathInvalid'],
    ['same normalized paths', () => makeZip([...zipFiles(), { path: 'dir/extra' }, { path: 'dir\\EXTRA' }]), 'pluginFileConflict'],
    ['unsupported manifest', () => makeZip([{ path: 'plugin.json', data: fixture('unsupported/plugin.json') }]), 'pluginUnknownField']
  ];
  for (const [name, build, key] of cases) {
    await t.test(name, () => {
      const result = stageZip(call, build());
      assert.equal(result.status, 400, JSON.stringify(result.json));
      assert.ok(result.json.issues.some((item) => item.key === key), JSON.stringify(result.json));
      assert.deepEqual(readdirSync(staging), []);
    });
  }
});

test('ZIP bounds compressed bytes, entries, declared expansion and ratio', (t) => {
  const { call, staging } = setup(t);
  const oneMiB = 1024 * 1024;
  const check = (archive, key) => {
    const result = stageZip(call, archive);
    assert.equal(result.status, 400, JSON.stringify(result.json));
    assert.equal(result.json.issues[0].key, key, JSON.stringify(result.json));
  };
  check(Buffer.alloc(5 * oneMiB + 1), 'pluginZipSize');
  check(makeZip([...zipFiles(), ...Array.from({ length: 199 }, (_, i) => ({ path: 'dir-' + i + '/' }))]), 'pluginZipCount');
  check(makeZip([...zipFiles(), { path: 'large', method: 8, data: Buffer.alloc(oneMiB + 1) }]), 'pluginFileSize');
  check(makeZip([...zipFiles(), { path: 'ratio', method: 8, data: Buffer.alloc(128 * 1024) }]), 'pluginZipRatio');
  const data = Buffer.concat(Array(64).fill(randomBytes(16 * 1024)));
  const packedData = deflateRawSync(data);
  assert.ok(data.length <= packedData.length * 100);
  check(makeZip([...zipFiles(), ...Array.from({ length: 5 }, (_, i) => ({
    path: 'data-' + i, method: 8, packedData, data
  }))]), 'pluginTotalSize');
  assert.equal(call('POST', '/stage-zip', { base64: 'YR==' }).json.issues[0].key, 'pluginBase64');
  assert.equal(call('POST', '/stage-zip', { path: 'local.zip' }).status, 400);
  assert.deepEqual(readdirSync(staging), []);
});

const modelName = 'fixture-model-v1.gguf';
const profileId = 'plugin:local.notes:tuned';

const profileUpload = (fragment, pluginId = id) => [
  ...editManifest((m) => {
    m.id = pluginId;
    m.permissions = ['profiles:contribute', 'commands:contribute'];
    m.profiles = [{ id: 'tuned', file: 'profiles/tuned.json' }];
  }),
  file('profiles/tuned.json', JSON.stringify(fragment))
];

test('profile fragments reject fields outside the allowlist and invalid values at every level', async (t) => {
  const { call, staging } = setup(t);
  const forbidden = [
    'id', 'system', 'systemPrompt', 'systemPreamble', 'identity', 'preamble', 'command', 'args',
    'modelPath', 'baseUrl', 'apiKey', 'module', '__proto__'
  ];
  const cases = [
    ...forbidden.map((key) => [key, { [key]: 'fixture value' }]),
    ['capability field', { capabilities: { endpoint: 'fixture' } }],
    ['invalid capability', { capabilities: { tools: 'yes' } }],
    ['invalid context length', { capabilities: { contextLength: 0 } }],
    ['thinking field', { thinking: { instructions: 'fixture' } }],
    ['invalid output', { thinking: { output: 'raw' } }],
    ['marker field', { thinking: { tags: { open: '<think>', close: '</think>', prefix: '<foo>' } } }],
    ['marker free text', { thinking: { output: 'think-tags', tags: { open: 'some text', close: '</think>' } } }],
    ['markers require matching output', { thinking: { tags: { open: '<think>', close: '</think>' } } }],
    ['kwargs field', { thinking: { kwargs: { on: {}, off: {}, once: {} } } }],
    ['kwargs prompt', { thinking: { kwargs: { on: { system: 'fixture' }, off: {} } } }],
    ['kwargs arbitrary value', { thinking: { kwargs: { on: { reasoning_effort: 'fixture' }, off: {} } } }],
    ['request preamble setting', { request: { reminder: 'none' } }],
    ['invalid request budget', { request: { thinkingBudget: 0 } }],
    ['sampling cannot set outgoing fields', { sampling: { stream: 1 } }],
    ['sampling range', { sampling: { top_p: 1.1 } }],
    ['wildcard target', { match: ['fixture*'] }],
    ['character classes', { match: ['fixture[ab]'] }],
    ['path target', { match: ['/models/fixture'] }],
    ['Windows path target', { match: ['C:\\models\\fixture'] }],
    ['duplicate target', { match: [modelName, modelName.toUpperCase()] }],
    ['too many models', { match: Array.from({ length: 11 }, (_, i) => 'fixture-' + i) }],
    ['empty models', { match: [] }]
  ];
  for (const [name, fragment] of cases) {
    await t.test(name, () =>
      rejectUpload(call, staging, profileUpload({ match: [modelName], ...fragment }), 'pluginProfileInvalid'));
  }
  const source = profileUpload({ match: [modelName] });
  rejectUpload(call, staging, source.slice(0, -1), 'pluginTemplateMissing');
  rejectUpload(call, staging, [...source.slice(0, -1), file('profiles/tuned.json', [255])], 'pluginProfileInvalid');
  rejectUpload(call, staging, editManifest((m) => {
    m.profiles = [{ id: 'tuned', file: '../profile.json' }];
    m.permissions.push('profiles:contribute');
  }), 'pluginPathInvalid');
  rejectUpload(call, staging, editManifest((m) => {
    m.profiles = [{ id: 'tuned', file: 'profile.json' }];
  }), 'pluginPermissionsMismatch');
});

test('compiled profiles validate and match only exact model names while the plugin is enabled', (t) => {
  const { call, stage, install, restart, profiles } = setup(t);
  const find = (name) => matchProfile(profiles(), name);
  const capabilities = { tools: true, thinking: true, contextLength: 65536 };
  const thinking = {
    toggle: 'chat_template_kwargs', output: 'think-tags', history: 'keep',
    tags: { open: '<|think|>', close: '<|end|>' },
    kwargs: { on: { reasoning_effort: 'high' }, off: { enable_thinking: false } }
  };
  const request = { maxTokensDefault: 8192, thinkingBudget: 4096 };
  const sampling = { temperature: 0.4, top_p: 0.9, top_k: 40 };
  const preview = stage(profileUpload({ match: [modelName], capabilities, thinking, request, sampling }));
  assert.deepEqual(preview.profiles, [{
    id: profileId, match: [modelName], capabilities, settings: ['thinking', 'request', 'sampling']
  }]);
  assert.equal(find(modelName).id, 'generic');
  assert.equal(install(preview).enabled, false);
  assert.equal(find(modelName).id, 'generic');

  assert.equal(call('PATCH', '/' + id, { enabled: true }).status, 200);
  const matched = find('C:\\models\\' + modelName.toUpperCase());
  assert.equal(matched.id, profileId);
  assert.doesNotThrow(() => validateProfile(matched, profileId));
  assert.deepEqual(matched.capabilities, { ...find('').capabilities, ...capabilities });
  assert.deepEqual(matched.thinking, thinking);
  assert.deepEqual(matched.request, { ...find('').request, ...request });
  assert.deepEqual(matched.sampling, sampling);
  assert.equal(matched.systemPreamble, '');
  assert.equal(find('prefix-' + modelName).id, 'generic');
  assert.equal(find(modelName + '-suffix').id, 'generic');
  assert.equal(profileStatus(profiles(), { route: 'remote', remote: { model: modelName } }).profile.id, profileId);

  restart();
  assert.equal(call('GET').json.plugins[0].enabled, true);
  assert.deepEqual(find(modelName), matched);
  assert.equal(call('PATCH', '/' + id, { enabled: true }).status, 200);
  assert.equal(call('PATCH', '/' + id, { enabled: false }).status, 200);
  assert.equal(find(modelName).id, 'generic');
  restart();
  assert.equal(call('GET').json.plugins[0].enabled, false);
  assert.equal(find(modelName).id, 'generic');

  assert.equal(call('PATCH', '/' + id, { enabled: true }).status, 200);
  assert.equal(install(stage(profileUpload({ match: [modelName], capabilities }))).enabled, false);
  assert.equal(find(modelName).id, 'generic');
  assert.equal(call('PATCH', '/' + id, { enabled: true }).status, 200);
  assert.equal(call('DELETE', '/' + id).status, 200);
  assert.equal(find(modelName).id, 'generic');
});

test('profile enable fails with 409 for conflicts with builtin, other enabled or same-package profiles', (t) => {
  const { call, stage, install, profiles, restart } = setup(t);
  const enable = (pluginId) => call('PATCH', '/' + pluginId, { enabled: true });
  const builtin = builtinProfiles.find(({ match }) => match.length);
  const builtinTarget = 'prefix-' + builtin.match[0].toUpperCase() + '-suffix';
  install(stage(profileUpload({ match: [builtinTarget] }, 'local.builtin')));
  const conflict = enable('local.builtin');
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json.issues[0].params, {
    model: builtinTarget, profile: 'plugin:local.builtin:tuned', other: matchProfile(profiles(), builtinTarget).id
  });

  install(stage(profileUpload({ match: [modelName] })));
  install(stage(profileUpload({ match: [modelName.toUpperCase()] }, 'local.other')));
  assert.equal(enable(id).status, 200);
  const overlap = enable('local.other');
  assert.equal(overlap.status, 409);
  assert.equal(overlap.json.issues[0].key, 'pluginProfileConflict');
  assert.equal(overlap.json.issues[0].params.other, profileId);
  assert.equal(matchProfile(profiles(), modelName).id, profileId);
  assert.equal(call('GET').json.plugins.find((plugin) => plugin.id === 'local.other').enabled, false);
  restart();
  assert.equal(matchProfile(profiles(), modelName).id, profileId);
  assert.equal(enable('local.other').status, 409);
  assert.equal(call('PATCH', '/' + id, { enabled: false }).status, 200);
  assert.equal(enable('local.other').status, 200);
  assert.equal(matchProfile(profiles(), modelName).id, 'plugin:local.other:tuned');

  const selfOverlap = profileUpload({ match: ['another-fixture'] }, 'local.duplicate');
  const metadata = JSON.parse(Buffer.from(selfOverlap[0].base64, 'base64'));
  metadata.profiles.push({ ...metadata.profiles[0], id: 'also' });
  selfOverlap[0] = file('plugin.json', JSON.stringify(metadata));
  install(stage(selfOverlap));
  assert.equal(enable('local.duplicate').json.issues[0].params.other, 'plugin:local.duplicate:tuned');
});

test('profile registration follows successful database writes', (t) => {
  const { call, stage, install, profiles, db } = setup(t);
  install(stage(profileUpload({ match: [modelName] })));
  const toggle = (enabled) => call('PATCH', '/' + id, { enabled });
  const block = () => db().exec("CREATE TRIGGER reject_enable BEFORE UPDATE ON plugins BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
  block();
  assert.throws(() => toggle(true), /test failure/);
  assert.equal(matchProfile(profiles(), modelName).id, 'generic');
  db().exec('DROP TRIGGER reject_enable;');
  assert.equal(toggle(true).status, 200);
  block();
  assert.throws(() => toggle(false), /test failure/);
  assert.equal(matchProfile(profiles(), modelName).id, profileId);
});

const validTheme = () => ({
  id: 'paper',
  name: '纸色',
  variables: {
    '--plugin-accent': '#1a2',
    '--plugin-accent-hover': '#11223344',
    '--plugin-background': '#FFFC',
    '--plugin-surface': '#fffefb',
    '--plugin-text': 'rgb(0, 128, 255)',
    '--plugin-text-muted': 'rgba(0%, 50%, 100%, .4)',
    '--plugin-border': 'hsl(360, 100%, 25%)',
    '--plugin-sidebar': 'hsla(0, 10%, 50%, 65%)',
    '--plugin-input': 'rgb(100% 128 0 / 35%)',
    '--plugin-bubble': 'hsl(220deg 50% 40% / .2)',
    '--plugin-glass': 'rgba(0 12 32 / 1)',
    '--plugin-glass-strong': 'hsla(220 70% 50% / 0)'
  },
  dark: { '--plugin-accent': '#ABCDEF' }
});

const themeUpload = (themes) => editManifest((m) => {
  m.permissions.push('themes:contribute');
  m.themes = themes;
});

test('themes preserve approved palettes and expose enable state across install, restart, disable and delete', (t) => {
  const { call, stage, install, restart } = setup(t);
  const themes = [validTheme(), { id: 'same', name: '同色', variables: { '--plugin-accent': '#000' } }];
  const preview = stage(themeUpload(themes));
  assert.deepEqual(preview.themes, themes);
  assert.equal(install(preview).enabled, false);
  assert.deepEqual(call('PATCH', '/' + id, { enabled: true }).json.plugin.themes, themes);
  restart();
  assert.equal(call('GET').json.plugins[0].enabled, true);
  assert.deepEqual(call('GET').json.plugins[0].themes, themes);
  assert.equal(call('PATCH', '/' + id, { enabled: false }).json.plugin.enabled, false);
  assert.equal(call('DELETE', '/' + id).status, 200);
  assert.deepEqual(call('GET').json.plugins, []);
});

test('themes reject CSS, unsafe or unknown variables, malformed colors and out-of-range numbers', async (t) => {
  const { call, staging } = setup(t);
  rejectUpload(call, staging, themeUpload([{ ...validTheme(), css: 'styles.css' }]), 'pluginUnknownField');
  rejectUpload(call, staging, themeUpload([validTheme(), validTheme()]), 'pluginDuplicate');
  rejectUpload(call, staging, themeUpload([{ ...validTheme(), variables: null }]), 'pluginShape');
  rejectUpload(call, staging, themeUpload([{ ...validTheme(), dark: [] }]), 'pluginShape');
  rejectUpload(call, staging, themeUpload([{ ...validTheme(), variables: { '--glass-blur': '#fff' } }]), 'pluginThemeVariable');
  rejectUpload(call, staging, themeUpload([{ ...validTheme(), dark: { ['__proto__']: '#fff' } }]), 'pluginThemeVariable');
  rejectUpload(call, staging, editManifest((m) => { m.themes = [validTheme()]; }), 'pluginPermissionsMismatch');
  const badColors = [
    null, 123, 'red', '#12345', '#nnn', '#000\n', 'rgb(1,2)', 'rgba(1,2,3)',
    'rgb(256,0,0)', 'rgb(-1,0,0)', 'rgb(0%,0,0%)', 'rgb(101% 0% 0%)',
    'rgba(0,0,0,1.01)', 'rgb(0 0 0 / 101%)', 'hsl(361, 50%, 50%)',
    'hsl(0 101% 50%)', 'hsl(0 45% 101%)', 'hsl(0 45 45)',
    'hsla(0, 0%, 0%, -0.1)', 'rgb(0,0,0)\n', 'rgb(\v0,0,0)', 'rgb(calc(0) 0 0)',
    'url(https://example.invalid/a)', 'var(--host)', 'expression(0)', '#fff;background:red',
    'rgb(0 0 0){}', 'rgb("0" 0 0)', "rgb('0' 0 0)"
  ];
  for (const color of badColors) {
    await t.test(JSON.stringify(color), () => rejectUpload(call, staging,
      themeUpload([{ ...validTheme(), dark: { '--plugin-accent': color } }]), 'pluginThemeColor'));
  }
});
