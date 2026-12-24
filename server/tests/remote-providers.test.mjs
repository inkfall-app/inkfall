import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config.mjs';
import { handleRemoteSettingsApi, readSavedRemote } from '../remote-settings.mjs';
import { providerKeyFile } from '../remote-providers.mjs';
import { createRuntimeConfig, saveRouteSettings, validateRouteSettings } from '../route-settings.mjs';
import { SessionStore } from '../sessions/store.mjs';

const keyA = 'fake-provider-key-aaaa';
const keyB = 'fake-provider-key-bbbb';
const keyC = 'fake-provider-key-cccc';

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'workbench-providers-'));
  const store = new SessionStore(join(dataDir, 'workbench.db'));
  const loaded = loadConfig({ WORKBENCH_DATA_DIR: dataDir }, {
    localPath: join(dataDir, 'config.local.json'),
    readSavedRemote: (dir) => readSavedRemote(dir, store)
  });
  const config = createRuntimeConfig(loaded, store);
  t.after(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    config, store, dataDir,
    async call(method, path, body = {}) {
      const { pathname, searchParams } = new URL(path, 'http://127.0.0.1');
      const response = await handleRemoteSettingsApi(method, pathname, body, config, store, searchParams);
      for (const key of [keyA, keyB, keyC]) {
        assert.equal(JSON.stringify(response.json).includes(key), false, '响应不能含有密钥');
      }
      return response;
    },
    setRoute(route) {
      saveRouteSettings(config, store, validateRouteSettings(config, { route }));
    }
  };
}

test('多家接口：已有的单一配置迁成第一家并作为当前那家', async (t) => {
  const f = fixture(t);
  await f.call('POST', '/api/remote/settings', { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', apiKey: keyA });
  const { status, json } = await f.call('GET', '/api/remote/providers');
  assert.equal(status, 200);
  assert.equal(json.providers.length, 1);
  const [first] = json.providers;
  assert.equal(first.name, 'DeepSeek');
  assert.equal(first.preset, 'deepseek');
  assert.equal(first.active, true);
  assert.equal(first.keySet, true);
  assert.equal(json.active, first.id);
  assert.equal(existsSync(join(f.dataDir, providerKeyFile(first.id))), true);
});

test('多家接口：新增、切换、再切回，密钥各归各家', async (t) => {
  const f = fixture(t);
  const added = await f.call('POST', '/api/remote/providers', {
    preset: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: keyA
  });
  assert.equal(added.status, 200);
  // 第一家直接成为当前那家
  assert.equal(added.json.active, added.json.id);
  assert.equal(f.config.remote.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(f.config.remote.apiKey, keyA);

  const second = await f.call('POST', '/api/remote/providers', {
    preset: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'qwen/qwen4', apiKey: keyB
  });
  assert.equal(second.json.active, added.json.id, '已有当前那家时新增的不自动切换');
  assert.equal(f.config.remote.apiKey, keyA);

  const switched = await f.call('POST', `/api/remote/providers/${second.json.id}/activate`);
  assert.equal(switched.status, 200);
  assert.equal(switched.json.active, second.json.id);
  assert.equal(f.config.remote.host, 'openrouter.ai');
  assert.equal(f.config.remote.model, 'qwen/qwen4');
  assert.equal(f.config.remote.apiKey, keyB);

  await f.call('POST', `/api/remote/providers/${added.json.id}/activate`);
  assert.equal(f.config.remote.apiKey, keyA);
  assert.equal(f.config.remote.model, 'deepseek-flash');
});

test('多家接口：正在用的那家不能删，别的可以删且密钥文件一起删掉', async (t) => {
  const f = fixture(t);
  const a = await f.call('POST', '/api/remote/providers', { baseUrl: 'https://api.deepseek.com/v1', model: 'm1', apiKey: keyA });
  const b = await f.call('POST', '/api/remote/providers', { baseUrl: 'https://api.moonshot.cn/v1', model: 'm2', apiKey: keyB });
  assert.equal(b.json.providers[1].name, 'Kimi');
  f.setRoute('remote');
  const refused = await f.call('DELETE', `/api/remote/providers/${a.json.id}`);
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /先切到/);

  const removed = await f.call('DELETE', `/api/remote/providers/${b.json.id}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.json.providers.length, 1);
  assert.equal(existsSync(join(f.dataDir, providerKeyFile(b.json.id))), false);
});

test('多家接口：改地址换了服务又没给新密钥时，旧密钥不带过去', async (t) => {
  const f = fixture(t);
  await f.call('POST', '/api/remote/providers', { baseUrl: 'https://api.deepseek.com/v1', model: 'm1', apiKey: keyA });
  const b = await f.call('POST', '/api/remote/providers', { baseUrl: 'https://api.openai.com/v1', model: 'm2', apiKey: keyB });
  const changed = await f.call('POST', `/api/remote/providers/${b.json.id}`, { baseUrl: 'https://api.siliconflow.cn/v1' });
  assert.equal(changed.status, 200);
  const item = changed.json.providers.find((p) => p.id === b.json.id);
  assert.equal(item.keySet, false);
  // 只改模型名，密钥保留
  const c = await f.call('POST', `/api/remote/providers/${b.json.id}`, { apiKey: keyC });
  assert.equal(c.json.providers.find((p) => p.id === b.json.id).keySet, true);
  const d = await f.call('POST', `/api/remote/providers/${b.json.id}`, { model: 'm3' });
  assert.equal(d.json.providers.find((p) => p.id === b.json.id).keySet, true);
});

test('多家接口：老接口改了当前那家，列表跟着同步', async (t) => {
  const f = fixture(t);
  const a = await f.call('POST', '/api/remote/providers', { baseUrl: 'https://api.deepseek.com/v1', model: 'm1', apiKey: keyA });
  await f.call('POST', '/api/remote/settings', { model: 'deepseek-pro' });
  const { json } = await f.call('GET', '/api/remote/providers');
  assert.equal(json.providers.find((p) => p.id === a.json.id).model, 'deepseek-pro');
});

test('多家接口：地址不是 https 时拒绝', async (t) => {
  const f = fixture(t);
  const out = await f.call('POST', '/api/remote/providers', { baseUrl: 'http://example.com/v1', model: 'm' });
  assert.equal(out.status, 400);
  assert.match(out.json.error, /https/);
});

test('充值页：用户填的优先，官方内置次之，中转站自动识别一次后记住', async (t) => {
  const f = fixture(t);
  const calls = [];
  let status = { success: true, data: { system_name: 'Relay', top_up_link: '' } };
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify(status), { headers: { 'content-type': 'application/json' } });
  });
  const official = await f.call('POST', '/api/remote/providers', { baseUrl: 'https://api.deepseek.com/v1', model: 'm1', apiKey: keyA });
  const known = await f.call('GET', `/api/remote/providers/${official.json.id}/top-up`);
  assert.deepEqual(known.json, { url: 'https://platform.deepseek.com/top_up', source: 'known', name: 'DeepSeek' });
  assert.equal(calls.length, 0, '官方的不用问');

  const relay = await f.call('POST', '/api/remote/providers', { name: '某中转', baseUrl: 'https://relay.example.com/v1', model: 'm2', apiKey: keyB });
  const id = relay.json.id;
  const detected = await f.call('GET', `/api/remote/providers/${id}/top-up`);
  assert.deepEqual(detected.json, { url: 'https://relay.example.com/topup', source: 'detected', name: '某中转' });
  assert.deepEqual(calls, ['https://relay.example.com/api/status']);
  await f.call('GET', `/api/remote/providers/${id}/top-up`);
  assert.equal(calls.length, 1, '识别结果记住了，不重复问');

  const bad = await f.call('POST', `/api/remote/providers/${id}`, { topUpUrl: 'javascript:alert(1)' });
  assert.equal(bad.status, 400);
  const saved = await f.call('POST', `/api/remote/providers/${id}`, { topUpUrl: 'https://relay.example.com/pay' });
  assert.equal(saved.json.providers.find((p) => p.id === id).topUpUrl, 'https://relay.example.com/pay');
  const user = await f.call('GET', `/api/remote/providers/${id}/top-up`);
  assert.deepEqual(user.json, { url: 'https://relay.example.com/pay', source: 'user', name: '某中转' });
  // 用户填的比内置表优先
  await f.call('POST', `/api/remote/providers/${official.json.id}`, { topUpUrl: 'https://example.com/mine' });
  assert.equal((await f.call('GET', `/api/remote/providers/${official.json.id}/top-up`)).json.source, 'user');

  // 换了服务：填的地址和识别结果都作废，重新识别
  status = { success: true, data: { quota_display_type: 'USD' } };
  const moved = await f.call('POST', `/api/remote/providers/${id}`, { baseUrl: 'https://other.example.com/v1', apiKey: keyC });
  assert.equal(moved.json.providers.find((p) => p.id === id).topUpUrl, '');
  const again = await f.call('GET', `/api/remote/providers/${id}/top-up`);
  assert.equal(again.json.url, 'https://other.example.com/wallet');
  assert.equal(calls.at(-1), 'https://other.example.com/api/status');
  // 只改名字、模型不影响已填的地址
  await f.call('POST', `/api/remote/providers/${id}`, { topUpUrl: 'https://other.example.com/pay' });
  const renamed = await f.call('POST', `/api/remote/providers/${id}`, { name: '新名字', model: 'm3' });
  assert.equal(renamed.json.providers.find((p) => p.id === id).topUpUrl, 'https://other.example.com/pay');
  // 清空恢复自动识别
  await f.call('POST', `/api/remote/providers/${id}`, { topUpUrl: '' });
  assert.equal((await f.call('GET', `/api/remote/providers/${id}/top-up`)).json.source, 'detected');
});

test('充值页：认不出时返回空，一小时内不重复问', async (t) => {
  const f = fixture(t);
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    count += 1;
    return new Response('<html></html>');
  });
  const relay = await f.call('POST', '/api/remote/providers', { baseUrl: 'https://relay.example.com/v1', model: 'm', apiKey: keyA });
  const first = await f.call('GET', `/api/remote/providers/${relay.json.id}/top-up`);
  assert.equal(first.status, 200);
  assert.equal(first.json.url, null);
  await f.call('GET', `/api/remote/providers/${relay.json.id}/top-up`);
  assert.equal(count, 1);
  assert.equal((await f.call('POST', `/api/remote/providers/${relay.json.id}/top-up`)).status, 405);
});

test('多家接口：本机服务没有密钥也算配好，能从云端切过去；云端没密钥仍算没配好', async (t) => {
  const f = fixture(t);
  await f.call('POST', '/api/remote/providers', {
    preset: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: keyA
  });
  for (const baseUrl of ['http://127.0.0.1:11434/v1', 'http://localhost:1234/v1']) {
    const { json } = await f.call('POST', '/api/remote/providers', { preset: 'ollama', baseUrl, model: 'qwen4:35b' });
    const item = json.providers.find((p) => p.id === json.id);
    assert.equal(item.keySet, false);
    assert.equal(item.keyOptional, true);
    assert.equal(item.configured, true, baseUrl);
    const switched = await f.call('POST', `/api/remote/providers/${json.id}/activate`);
    assert.equal(switched.status, 200);
    assert.equal(f.config.remote.baseUrl, baseUrl);
    assert.equal(f.config.remote.apiKey, '', '云端的密钥不能带到本机服务');
  }
  const cloud = await f.call('POST', '/api/remote/providers', { baseUrl: 'https://api.openai.com/v1', model: 'm' });
  const item = cloud.json.providers.find((p) => p.id === cloud.json.id);
  assert.equal(item.keyOptional, false);
  assert.equal(item.configured, false);
  // 名字里带 localhost 的外部域名不算本机
  const fake = await f.call('POST', '/api/remote/providers', { baseUrl: 'https://localhost.example.com/v1', model: 'm' });
  assert.equal(fake.json.providers.find((p) => p.id === fake.json.id).keyOptional, false);
});

test('多家接口：本机服务没选模型时不算配好', async (t) => {
  const f = fixture(t);
  const { json } = await f.call('POST', '/api/remote/providers', { preset: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' });
  assert.equal(json.providers[0].configured, false);
});
