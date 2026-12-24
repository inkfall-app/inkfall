import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { checkSessionDatabase, handleDiagnosticsApi, oauthTokenState, probeLlamaVersion } from '../diagnostics.mjs';
import { McpManager } from '../mcp/manager.mjs';
import { McpStore } from '../mcp/store.mjs';
import { createRuntimeConfig } from '../route-settings.mjs';
import { SessionStore } from '../sessions/store.mjs';

const say = (_zh, en) => en;
const endpoint = '/api/diagnostics';
const hour = 60 * 60 * 1000;

function fixture(t, local, env = {}) {
  const dir = mkdtempSync(fileURLToPath(new URL('./.diagnostics-test-', import.meta.url)));
  const localPath = join(dir, 'config.local.json');
  const sessionStore = new SessionStore(join(dir, 'workbench.db'));
  const mcpStore = new McpStore(sessionStore.db, { dataDir: dir });
  const mcpManager = new McpManager(mcpStore);
  t.after(() => {
    sessionStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const reload = () => createRuntimeConfig(loadConfig({ WORKBENCH_DATA_DIR: dir, ...env }, { localPath }), sessionStore);
  if (local) writeFileSync(localPath, JSON.stringify(local));
  let config = reload();
  const pluginStore = { list: () => [], packages: join(dir, 'packages') };
  const call = (method = 'GET', path = endpoint, check) => handleDiagnosticsApi(method, path, {
    config, sessionStore, mcpManager, pluginStore, managers: [],
    searchParams: new URLSearchParams({ lang: 'en-US', ...(check ? { check } : {}) })
  });
  return {
    dir, localPath, sessionStore, mcpStore, mcpManager, pluginStore, call,
    config: () => config,
    reload: () => { config = reload(); }
  };
}

test('uses per-field configuration sources and safely reports an invalid local file', async (t) => {
  const f = fixture(t, null, { WORKBENCH_REMOTE_API_KEY: 'fake-do-not-return' });
  const check = async () => (await f.call('GET', endpoint, 'config')).json[0];
  const defaults = await check();
  assert.equal(defaults.level, 'info');
  assert.ok(defaults.details[0].endsWith('config.default.json'));
  writeFileSync(f.localPath, JSON.stringify({ llama: { exe: 'file.exe' }, modelsDir: 'file-models' }));
  f.sessionStore.setSetting('localEngine', { llamaExe: join(f.dir, 'saved.exe'), modelsDir: '' });
  f.reload();
  const merged = await check();
  assert.equal(merged.level, 'ok');
  assert.ok(merged.details[0].endsWith('Saved in Settings'));
  assert.ok(merged.details[1].endsWith('config.local.json'));
  assert.equal(f.config().llama.exe, join(f.dir, 'saved.exe'));
  writeFileSync(f.localPath, '{ "broken": "fake-do-not-return"');
  const broken = await check();
  assert.equal(broken.level, 'error');
  assert.ok(!JSON.stringify(broken).includes('fake-do-not-return'));
  assert.equal(broken.fix, undefined);
});

test('classifies access and refresh tokens at expiry and the 24-hour boundary', () => {
  const now = Date.now();
  assert.deepEqual(oauthTokenState({}, now), { status: 'missing', refresh: false });
  assert.deepEqual(oauthTokenState({ access_token: 'test' }, now), { status: 'unknown', refresh: false });
  assert.deepEqual(oauthTokenState({ access_token: 'test', expires_at: now, refresh_token: 'test-refresh' }, now),
    { status: 'expired', refresh: true });
  assert.equal(oauthTokenState({ access_token: 'test', expires_at: now + 24 * hour }, now).status, 'soon');
  assert.equal(oauthTokenState({ access_token: 'test', expires_at: now + 24 * hour + 1 }, now).status, 'valid');
});

test('clears only an expired, non-refreshable OAuth token and preserves its client and service', async (t) => {
  const f = fixture(t);
  const server = f.mcpStore.addServer({ alias: 'fakeservice', transport: 'http', url: 'http://127.0.0.1:1/mcp' });
  const { id } = server;
  const files = f.mcpStore.oauthFiles;
  const fixPath = `${endpoint}/fix/clear-oauth-${id}`;
  const token = { access_token: 'fake-access-secret', expires_at: Date.now() - 10_000 };
  files.save(id, { ...token, refresh_token: 'fake-refresh-secret' });
  let result = (await f.call('GET', endpoint, 'mcp')).json[0];
  assert.equal(result.level, 'info');
  assert.equal(result.fix, undefined);
  assert.equal((await f.call('POST', fixPath)).status, 409);

  const client = { clientId: 'test-client', clientSecret: 'fake-client-secret', binding: { resource: server.url } };
  files.save(id, { ...client, ...token });
  const active = f.mcpManager.authorization(server);
  result = (await f.call('GET', endpoint, 'mcp')).json[0];
  assert.equal(result.level, 'warn');
  assert.equal(result.fix.id, `clear-oauth-${id}`);
  assert.ok(!JSON.stringify(result).includes('secret'));
  assert.equal((await f.call('GET', fixPath)).status, 405);
  const repaired = await f.call('POST', fixPath);
  assert.equal(repaired.status, 200);
  assert.match(repaired.json.message, /Sign in again/);
  assert.deepEqual(files.load(id), client);
  assert.equal(active.token, undefined);
  assert.equal(f.mcpStore.getServer(id).url, server.url);
  assert.equal((await f.call('GET', endpoint, `mcp-${id}`)).json[0].fix, undefined);
  assert.equal((await f.call('POST', fixPath)).status, 409);
});

test('fix rejects unknown IDs and clears a token-only file only while expired', async (t) => {
  const f = fixture(t);
  const server = f.mcpStore.addServer({ alias: 'tokenonly', transport: 'http', url: 'http://127.0.0.1:1/mcp' });
  const files = f.mcpStore.oauthFiles;
  for (const invalid of ['migrate-config', 'clear-oauth-..%2Fworkbench.db', 'constructor', 'rescan-models/extra']) {
    assert.equal((await f.call('POST', `${endpoint}/fix/${invalid}`)).status, 404);
  }
  assert.equal((await f.call('POST', `${endpoint}/fix/clear-oauth-mcp_000000000000`)).status, 409);
  const fix = `${endpoint}/fix/clear-oauth-${server.id}`;
  files.save(server.id, { access_token: 'dummy', expires_at: Date.now() + hour });
  assert.equal((await f.call('POST', fix)).status, 409);
  assert.ok(existsSync(files.file(server.id)));
  files.save(server.id, { access_token: 'dummy', expires_at: Date.now() - hour });
  assert.equal((await f.call('POST', fix)).status, 200);
  assert.ok(!existsSync(files.file(server.id)));
  assert.ok(f.mcpStore.getServer(server.id));
});

test('runs llama --version and bounds a hung version command', async (t) => {
  let version;
  try {
    version = await probeLlamaVersion(process.execPath);
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.skip('Sandbox refused to spawn the fake executable (EPERM)');
    return;
  }
  assert.equal(version, 'ok');
  const versionArgs = ['-e', 'if (process.argv.includes("--version")) setTimeout(() => {}, 5000)', '--', '--version'];
  assert.equal(await probeLlamaVersion(process.execPath, { timeout: 100, versionArgs }), 'failed');
});

test('checks a live WAL database and a truncated database without repairing either', async (t) => {
  const f = fixture(t);
  const live = join(f.dir, 'workbench.db');
  const liveFiles = [live, `${live}-wal`, `${live}-shm`];
  const beforeCheck = liveFiles.map((file) => readFileSync(file));
  const good = await checkSessionDatabase(live, say);
  assert.equal(good.level, 'info');
  assert.match(good.summary, /Main database passed quick_check/);
  assert.match(good.details[1], /-wal present, -shm present/);
  assert.deepEqual(liveFiles.map((file) => readFileSync(file)), beforeCheck);

  const standalone = join(f.dir, 'standalone.db');
  const db = new DatabaseSync(standalone);
  db.exec('CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES (\'test\')');
  db.close();
  assert.equal((await checkSessionDatabase(standalone, say)).level, 'ok');
  assert.ok(!existsSync(`${standalone}-wal`) && !existsSync(`${standalone}-shm`));
  const truncated = readFileSync(standalone).subarray(0, 200);
  const damaged = join(f.dir, 'damaged.db');
  writeFileSync(damaged, truncated);
  const bad = await checkSessionDatabase(damaged, say);
  assert.equal(bad.level, 'error');
  assert.equal(bad.fix, undefined);
  assert.match(bad.details.at(-1), /Back up/);
  assert.deepEqual(readFileSync(damaged), truncated);
  assert.ok(!existsSync(`${damaged}-wal`) && !existsSync(`${damaged}-shm`));
});

test('WORKBENCH_PORT validates and overrides the configured port', (t) => {
  const f = fixture(t, { port: 17093 });
  assert.equal(f.config().port, 17093);
  assert.equal(f.config().portSource, 'config.local.json');
  for (const port of ['1024', '65535']) {
    assert.equal(loadConfig({ WORKBENCH_PORT: port }, { localPath: f.localPath }).port, Number(port));
  }
  for (const port of ['1023', '65536', '', ' 8100', '8100.0', '0x1f9d', '8e3']) {
    assert.throws(() => loadConfig({ WORKBENCH_PORT: port }, { localPath: f.localPath }), /WORKBENCH_PORT/);
  }
  for (const port of ['8094', '8095']) {
    assert.throws(() => loadConfig({ WORKBENCH_PORT: port }, { localPath: f.localPath }), { code: 'WORKBENCH_PORT_RESERVED' });
  }
  const desktop = loadConfig({ WORKBENCH_PORT: '8096', WORKBENCH_PORT_SOURCE: 'desktop.json' }, { localPath: f.localPath });
  assert.equal(desktop.port, 8096);
  assert.equal(desktop.portSource, 'desktop.json');
});

test('checks plugin manifests and hook files without running the hook', async (t) => {
  const f = fixture(t);
  const id = 'fixture-plugin';
  const fingerprint = '0123456789abcdef';
  const directory = join(f.pluginStore.packages, id, fingerprint);
  mkdirSync(directory, { recursive: true });
  f.pluginStore.list = () => [{ id, fingerprint }];
  const manifest = join(directory, 'plugin.json');
  const check = async () => (await f.call('GET', endpoint, 'plugins')).json[0];
  writeFileSync(manifest, '{');
  assert.equal((await check()).level, 'warn');
  writeFileSync(manifest, JSON.stringify({ id, hooks: [{ id: 'fixture-hook', entry: 'fixture.mjs' }] }));
  assert.match((await check()).details.join(' '), /missing script/);
  const sentinel = join(directory, 'hook-ran');
  writeFileSync(join(directory, 'fixture.mjs'),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinel)}, 'ran');`);
  assert.equal((await check()).level, 'ok');
  assert.equal(existsSync(sentinel), false);
});

test('full offline scan isolates a failing check, reports WSL as info and uses the saved remote models test', async (t) => {
  const fakeKey = 'dummy-key-for-local-fixture';
  const fake = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/v1/models' || req.headers.authorization !== `Bearer ${fakeKey}`) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: fakeKey }] }));
  });
  await new Promise((resolve, reject) => fake.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => fake.close(resolve)));
  const f = fixture(t, { remote: { baseUrl: `http://127.0.0.1:${fake.address().port}`, model: 'fixture' } },
    { WORKBENCH_REMOTE_API_KEY: fakeKey, WORKBENCH_PORT: '8096', WORKBENCH_PORT_SOURCE: 'desktop.json' });
  f.config().exec = { wsl: { wslExe: join(f.dir, 'missing-wsl.exe'), distro: 'Fixture' } };
  f.config().modelsDir = f.dir;
  f.pluginStore.list = () => { throw new Error('fake plugin failure'); };
  writeFileSync(join(f.dir, 'one.gguf'), 'fake gguf');
  const { status, json } = await f.call();
  assert.equal(status, 200);
  const windows = process.platform === 'win32';
  assert.equal(json.length, windows ? 6 : 5);
  assert.equal(json.find(({ id }) => id === 'plugins').level, 'error');
  const wsl = json.find(({ id }) => id === 'wsl');
  assert.equal(Boolean(wsl), windows);
  if (windows) {
    assert.equal(wsl.level, 'info');
    assert.equal(wsl.fix, undefined);
    assert.match(wsl.details[0], /Virtualization may be disabled/);
  }
  const engine = json.find(({ id }) => id === 'engine');
  assert.match(engine.summary, /8096 \(desktop.json\)/);
  assert.match(engine.details.join(' '), /External API model list is reachable/);
  assert.ok(!JSON.stringify(json).includes(fakeKey));
  const rescanned = await f.call('POST', `${endpoint}/fix/rescan-models`);
  assert.equal(rescanned.status, 200);
  assert.equal(rescanned.json.modelCount, 1);
});
