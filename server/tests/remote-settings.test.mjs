import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, serverDir } from '../config.mjs';
import { loadProfiles, matchProfile, profileStatus } from '../profiles.mjs';
import { handleRemoteSettingsApi, readSavedRemote, REMOTE_KEY_FILE } from '../remote-settings.mjs';
import { handleRemoteBody } from '../remote.mjs';
import { createRuntimeConfig, saveRouteSettings, validateRouteSettings } from '../route-settings.mjs';
import { SessionStore } from '../sessions/store.mjs';

const settingsPath = '/api/remote/settings';
const keyPath = '/api/remote/key';
const testPath = '/api/remote/test';
const modelsPath = '/api/remote/models';
const uiKey = 'fake-ui-token-settings-test';
const envKey = 'fake-env-token-settings-test';
const configKey = 'fake-config-token-settings-test';

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'workbench-test-'));
  const dbPath = join(dataDir, 'workbench.db');
  const keyFile = join(dataDir, REMOTE_KEY_FILE);
  const localPath = join(dataDir, 'config.local.json');
  let store;
  let config;
  const restart = (env = {}, log) => {
    store?.close();
    store = new SessionStore(dbPath);
    const loaded = loadConfig({ WORKBENCH_DATA_DIR: dataDir, ...env }, {
      localPath,
      readSavedRemote: (dir) => readSavedRemote(dir, store)
    });
    config = createRuntimeConfig(loaded, store, log);
    return config;
  };
  t.after(() => {
    store?.close();
    for (const path of [keyFile, localPath, dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      rmSync(path, { force: true });
    }
    rmdirSync(dataDir);
  });
  restart();
  return {
    dbPath, keyFile, localPath, restart,
    saved: (name = 'remote') => store.getSetting(name),
    setRoute(body) {
      saveRouteSettings(config, store, validateRouteSettings(config, body));
    },
    async call(method, path, body = {}) {
      const { pathname, searchParams } = new URL(path, 'http://127.0.0.1');
      const response = await handleRemoteSettingsApi(method, pathname, body, config, store, searchParams);
      for (const key of [uiKey, envKey, configKey]) {
        assert.equal(JSON.stringify(response.json).includes(key), false, '响应不能含有密钥');
      }
      return response;
    }
  };
}

async function fakeUpstream(t, handler) {
  const upstream = createServer(handler);
  await new Promise((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    upstream.closeAllConnections();
    return new Promise((resolve) => upstream.close(resolve));
  });
  return `http://127.0.0.1:${upstream.address().port}`;
}

test('路由设置：重开同一会话库恢复路由，配置文件保持原样', (t) => {
  const f = fixture(t);
  const defaults = JSON.stringify({ route: 'direct' });
  writeFileSync(f.localPath, defaults);
  const env = { WORKBENCH_REMOTE_BASE_URL: 'https://demo.example', WORKBENCH_REMOTE_MODEL: 'demo' };
  const initial = f.restart(env);
  assert.equal(initial.route, 'direct');
  f.setRoute({ route: 'remote' });
  assert.deepEqual(f.saved('route'), { route: 'remote' });

  const restarted = f.restart(env);
  assert.equal(restarted.route, 'remote');
  assert.equal(readFileSync(f.localPath, 'utf8'), defaults);
});

test('路由设置：已保存的远程路由失效时回到配置默认值，只记录一行', (t) => {
  const f = fixture(t);
  writeFileSync(f.localPath, JSON.stringify({ route: 'direct' }));
  const env = { WORKBENCH_REMOTE_BASE_URL: 'https://demo.example', WORKBENCH_REMOTE_MODEL: 'demo' };
  f.restart(env);
  f.setRoute({ route: 'remote' });
  assert.equal(f.restart(env).route, 'remote');

  const logs = [];
  const restarted = f.restart({}, (message) => logs.push(message));
  assert.equal(restarted.remote.configured, false);
  assert.equal(restarted.route, 'direct');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /默认值/);
  assert.throws(() => f.setRoute({ route: 'remote' }), /还没有配置外部接口/);
});

test('外部接口设置：地址和模型存会话库，密钥单独存放并在重启时读回', async (t) => {
  const f = fixture(t);
  const initial = await f.call('GET', settingsPath);
  assert.deepEqual(initial.json, {
    baseUrl: '', model: '', host: '', configured: false,
    keySet: false, keySource: '', sources: { baseUrl: '', model: '' }
  });
  const key = await f.call('POST', keyPath, { apiKey: uiKey });
  assert.equal(key.status, 200);
  assert.equal(key.json.keySet, true);
  assert.equal(key.json.keySource, 'ui');
  assert.equal(f.saved(), undefined);
  assert.equal(readFileSync(f.keyFile, 'utf8').trim() === uiKey, true);

  const address = await f.call('POST', settingsPath, { baseUrl: ' https://api.example.com/ ' });
  assert.equal(address.json.baseUrl, 'https://api.example.com/v1');
  assert.equal(address.json.configured, false);
  const expected = {
    baseUrl: 'https://api.example.com/v1', model: 'demo', host: 'api.example.com', configured: true,
    keySet: true, keySource: 'ui', sources: { baseUrl: 'ui', model: 'ui' }
  };
  assert.deepEqual((await f.call('POST', settingsPath, { model: ' demo ' })).json, expected);
  assert.deepEqual(f.saved(), { baseUrl: 'https://api.example.com/', model: 'demo' });
  for (const path of [f.dbPath, `${f.dbPath}-wal`]) {
    if (existsSync(path)) assert.equal(readFileSync(path).includes(uiKey), false);
  }

  writeFileSync(f.localPath, JSON.stringify({ route: 'remote' }));
  const restarted = f.restart();
  assert.equal(restarted.route, 'remote');
  assert.equal(restarted.remote.apiKey === uiKey, true);
  assert.equal(readFileSync(f.dbPath).includes(uiKey), false);
  assert.deepEqual((await f.call('GET', settingsPath)).json, expected);

  const rotated = await f.call('POST', keyPath, { apiKey: '  fake-rotated-token  ' });
  assert.equal(rotated.status, 200);
  assert.equal(readFileSync(f.keyFile, 'utf8').trim() === 'fake-rotated-token', true);
  assert.equal(JSON.stringify(rotated.json).includes('fake-rotated-token'), false);
  const cleared = await f.call('POST', keyPath, { apiKey: '' });
  assert.equal(cleared.json.keySet, false);
  assert.equal(cleared.json.keySource, '');
  assert.equal(cleared.json.configured, true, '无认证的接口仍可使用');
  assert.equal(existsSync(f.keyFile), false);
  assert.equal(f.restart().remote.apiKey, '');
});

test('外部接口设置：按字段取环境变量、配置文件、界面设置，锁定项拒绝修改', async (t) => {
  const f = fixture(t);
  await f.call('POST', settingsPath, { baseUrl: 'https://ui.example', model: 'ui' });
  await f.call('POST', keyPath, { apiKey: uiKey });
  writeFileSync(f.localPath, JSON.stringify({
    remote: { baseUrl: 'https://config.example/api', model: 'config', apiKey: configKey }
  }));
  const env = {
    WORKBENCH_REMOTE_BASE_URL: 'https://env.example/api',
    WORKBENCH_REMOTE_MODEL: 'env',
    WORKBENCH_REMOTE_API_KEY: envKey
  };
  const fromEnv = f.restart(env);
  assert.equal(fromEnv.remote.apiKey === envKey, true);
  assert.deepEqual((await f.call('GET', settingsPath)).json, {
    baseUrl: 'https://env.example/api', model: 'env', host: 'env.example', configured: true,
    keySet: true, keySource: 'env', sources: { baseUrl: 'env', model: 'env' }
  });

  const fromConfig = f.restart();
  assert.equal(fromConfig.remote.apiKey === configKey, true);
  assert.deepEqual((await f.call('GET', settingsPath)).json, {
    baseUrl: 'https://config.example/api', model: 'config', host: 'config.example', configured: true,
    keySet: true, keySource: 'config', sources: { baseUrl: 'config', model: 'config' }
  });
  for (const [envVars, reason] of [[env, /环境变量/], [{}, /config\.local\.json/]]) {
    f.restart(envVars);
    for (const [path, patch] of [[settingsPath, { baseUrl: '' }], [settingsPath, { model: 'new' }], [keyPath, { apiKey: '' }]]) {
      const response = await f.call('POST', path, patch);
      assert.equal(response.status, 400);
      assert.match(response.json.error, reason);
    }
  }

  writeFileSync(f.localPath, JSON.stringify({ remote: { model: 'config' } }));
  const mixed = f.restart({ WORKBENCH_REMOTE_BASE_URL: 'https://env.example/api' });
  assert.deepEqual((await f.call('GET', settingsPath)).json.sources, { baseUrl: 'env', model: 'config' });
  assert.equal(mixed.remote.apiKey === uiKey, true);
  assert.equal(f.saved().model, 'ui');
});

test('外部接口设置：复用地址校验，活动路由允许改模型名并拒绝清空', async (t) => {
  const f = fixture(t);
  const config = f.restart();
  for (const [patch, reason] of [
    [{ baseUrl: 'bad' }, /有效的 URL/],
    [{ baseUrl: 'http://api.example.com/v1' }, /https/],
    [{ baseUrl: 'https://user:password@api.example.com/v1' }, /凭据/],
    [{ baseUrl: 'https://api.example.com/v1?query=yes' }, /查询/],
    [{ model: 123 }, /字符串/],
    [{ unexpected: true }, /只接受地址、模型名和密钥/]
  ]) {
    const response = await f.call('POST', settingsPath, patch);
    assert.equal(response.status, 400);
    assert.match(response.json.error, reason);
  }
  assert.equal((await f.call('POST', keyPath, { apiKey: 'in valid' })).status, 400);
  assert.equal(f.saved(), undefined);
  assert.equal(existsSync(f.keyFile), false);

  await f.call('POST', settingsPath, { baseUrl: 'http://localhost:9999/custom///', model: 'first' });
  assert.equal(config.remote.baseUrl, 'http://localhost:9999/custom');
  config.route = 'remote';
  assert.equal((await f.call('POST', settingsPath, { model: 'second' })).status, 200);
  assert.equal(config.remote.model, 'second');
  for (const patch of [{ baseUrl: '' }, { model: '  ' }]) {
    const response = await f.call('POST', settingsPath, patch);
    assert.equal(response.status, 400);
    assert.equal(response.json.error, '先切回本地模型再清除');
  }
  assert.equal(config.remote.configured, true);
  assert.equal(f.saved().model, 'second');
  config.route = 'direct';
  assert.equal((await f.call('POST', settingsPath, { baseUrl: '' })).json.configured, false);
  assert.equal((await f.call('POST', settingsPath, { model: '' })).json.model, '');
});

test('测试连接：请求本机假服务的 GET /models，返回模型列表或 HTTP 401，过滤回显的密钥', async (t) => {
  const f = fixture(t);
  let status = 200;
  const requests = [];
  const baseUrl = await fakeUpstream(t, (req, res) => {
    requests.push({ method: req.method, url: req.url, authorized: req.headers.authorization === `Bearer ${uiKey}` });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200
      ? { data: [{ id: 'a' }, { id: 'b' }, { id: 42 }, { id: uiKey }] }
      : { error: { message: `坏密钥 ${uiKey}` } }));
  });
  await f.call('POST', keyPath, { apiKey: uiKey });
  assert.equal((await f.call('POST', testPath)).json.ok, false);
  await f.call('POST', settingsPath, { baseUrl });
  assert.deepEqual((await f.call('POST', testPath)).json, { ok: true, models: ['a', 'b'] });
  assert.deepEqual(requests, [{ method: 'GET', url: '/v1/models', authorized: true }]);
  status = 401;
  assert.deepEqual((await f.call('POST', testPath)).json, { ok: false, error: '外部接口返回 HTTP 401' });
});

test('向导测试连接：未保存的地址可测试，GET /models 成功时不发送聊天请求', async (t) => {
  const f = fixture(t);
  const requests = [];
  const baseUrl = await fakeUpstream(t, (req, res) => {
    requests.push({ method: req.method, url: req.url, authorized: req.headers.authorization === `Bearer ${uiKey}` });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: uiKey }] }));
  });
  assert.deepEqual(await f.call('POST', testPath, { baseUrl, model: 'offline', apiKey: uiKey }), {
    status: 200, json: { ok: true, message: '连接成功' }
  });
  assert.deepEqual(requests, [{ method: 'GET', url: '/v1/models', authorized: true }]);
  assert.equal((await f.call('GET', settingsPath)).json.configured, false);
  assert.equal((await f.call('GET', settingsPath)).json.keySet, false);
});

test('向导测试连接：模型列表失败后回退到单 token 聊天，复用同服务的密钥且不转发上游正文', async (t) => {
  const f = fixture(t);
  const requests = [];
  let chatStatus = 200;
  const baseUrl = await fakeUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      method: req.method, url: req.url,
      authorized: req.headers.authorization === `Bearer ${uiKey}`,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
    });
    const status = req.method === 'GET' ? 405 : chatStatus;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? { choices: [{ message: { content: uiKey } }] } : { error: uiKey }));
  });
  const invalid = await f.call('POST', settingsPath, { baseUrl, model: 'saved', apiKey: 'in valid' });
  assert.equal(invalid.status, 400);
  assert.equal((await f.call('GET', settingsPath)).json.configured, false);
  const saved = await f.call('POST', settingsPath, { baseUrl, model: 'saved', apiKey: uiKey });
  assert.equal(saved.json.keySet, true);
  assert.deepEqual(f.saved(), { baseUrl, model: 'saved' });
  assert.equal(readFileSync(f.keyFile, 'utf8').trim() === uiKey, true);
  f.restart();

  const draft = { baseUrl, model: 'draft', apiKey: '' };
  assert.deepEqual((await f.call('POST', testPath, draft)).json, { ok: true, message: '连接成功' });
  assert.deepEqual(requests, [
    { method: 'GET', url: '/v1/models', authorized: true, body: null },
    {
      method: 'POST', url: '/v1/chat/completions', authorized: true,
      body: { model: 'draft', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1 }
    }
  ]);

  chatStatus = 401;
  assert.deepEqual((await f.call('POST', testPath, draft)).json, {
    ok: false, message: '外部接口返回 HTTP 401'
  });
  const otherUrl = await fakeUpstream(t, (req, res) => {
    requests.push({ authorized: Boolean(req.headers.authorization) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"data":[]}');
  });
  assert.equal((await f.call('POST', testPath, { ...draft, baseUrl: otherUrl })).json.ok, true);
  assert.deepEqual(requests.at(-1), { authorized: false });
});

test('外部模型列表：当前模型置顶，命中缓存，支持刷新、过期和配置变更', async (t) => {
  const f = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const requests = [];
  const baseUrl = await fakeUpstream(t, (req, res) => {
    const authorized = req.headers.authorization === `Bearer ${uiKey}`;
    requests.push({ method: req.method, url: req.url, authorized });
    const data = [{ id: 'a' }, { id: 'b' }, { id: 'a' }];
    if (authorized) data.push({ id: uiKey });
    res.end(JSON.stringify({ data }));
  });
  await f.call('POST', keyPath, { apiKey: uiKey });
  await f.call('POST', settingsPath, { baseUrl, model: '当前模型' });

  const first = await f.call('GET', modelsPath);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { models: ['当前模型', 'a', 'b'], cachedAt: now });
  now += 1000;
  assert.deepEqual(await f.call('GET', modelsPath), first);
  assert.deepEqual(requests, [{ method: 'GET', url: '/v1/models', authorized: true }]);

  const refreshed = await f.call('GET', `${modelsPath}?refresh=1`);
  assert.deepEqual(refreshed.json, { models: first.json.models, cachedAt: now });
  assert.equal(requests.length, 2);

  await f.call('POST', settingsPath, { model: 'b' });
  assert.deepEqual((await f.call('GET', modelsPath)).json, { models: ['b', 'a'], cachedAt: now });
  assert.equal(requests.length, 2);

  now += 10 * 60 * 1000;
  assert.equal((await f.call('GET', modelsPath)).json.cachedAt, now);
  assert.equal(requests.length, 3);

  await f.call('POST', settingsPath, { baseUrl: `${baseUrl}/other` });
  await f.call('GET', modelsPath);
  assert.equal(requests.length, 4);
  assert.equal(requests.at(-1).url, '/other/models');

  await f.call('POST', keyPath, { apiKey: '' });
  await f.call('GET', modelsPath);
  assert.equal(requests.length, 5);
  assert.equal(requests.at(-1).authorized, false);
});

test('外部模型列表：未配置时返回空列表，上游错误文本不回显密钥', async (t) => {
  const f = fixture(t);
  let calls = 0;
  const baseUrl = await fakeUpstream(t, (req, res) => {
    calls += 1;
    res.writeHead(401);
    res.end(JSON.stringify({ error: { message: req.headers.authorization } }));
  });
  assert.deepEqual(await f.call('GET', modelsPath), { status: 200, json: { models: [] } });
  await f.call('POST', keyPath, { apiKey: uiKey });
  await f.call('POST', settingsPath, { baseUrl });
  assert.deepEqual(await f.call('GET', `${modelsPath}?refresh=1`), { status: 200, json: { models: [] } });
  assert.equal(calls, 0);

  await f.call('POST', settingsPath, { model: 'demo' });
  assert.deepEqual(await f.call('GET', modelsPath), {
    status: 200, json: { models: [], error: '外部接口返回 HTTP 401' }
  });
  assert.equal(calls, 1);
});

test('外部路由使用中只改模型名，下一次对话和档案查询使用新模型', async (t) => {
  const f = fixture(t);
  const config = f.restart();
  const profiles = loadProfiles(join(serverDir, 'profiles'));
  const requests = [];
  const baseUrl = await fakeUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, model: JSON.parse(Buffer.concat(chunks)).model });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: [DONE]\n\n');
  });
  await f.call('POST', settingsPath, { baseUrl, model: 'demo' });
  f.setRoute({ route: 'remote' });

  async function chat() {
    const req = new EventEmitter();
    const res = new ServerResponse({ method: 'POST' });
    const remote = config.remote;
    await handleRemoteBody({ messages: [{ role: 'user', content: '你好' }] }, req, res, {
      remote, profile: matchProfile(profiles, remote.model)
    });
    assert.equal(res.statusCode, 200);
  }

  assert.equal(profileStatus(profiles, config).profile.id, 'generic');
  await chat();
  assert.equal((await f.call('POST', settingsPath, { model: 'deepseek-flash' })).status, 200);
  const status = profileStatus(profiles, config);
  assert.equal(status.model, 'deepseek-flash');
  assert.equal(status.profile.id, 'deepseek-flash');
  assert.equal(status.profile.capabilities.vision, true);
  await chat();
  assert.deepEqual(requests, [
    { url: '/v1/chat/completions', model: 'demo' },
    { url: '/v1/chat/completions', model: 'deepseek-flash' }
  ]);
});
