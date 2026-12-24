// 本机 Ollama、LM Studio 的实际上下文长度
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { effectiveProfile, loadProfiles, publicProfile } from '../profiles.mjs';
import { serviceContext } from '../service-context.mjs';
import { fileURLToPath } from 'node:url';

async function serve(t, handler) {
  const asked = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      asked.push(`${req.method} ${req.url}`);
      const body = handler(req.url, raw ? JSON.parse(raw) : null);
      if (body === undefined) res.writeHead(404).end('404');
      else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, asked };
}

test('Ollama：用已加载模型的实际长度，卸载后沿用上次的', async (t) => {
  let models = [{ name: 'demo:latest', model: 'demo:latest', context_length: 4096 }];
  const { baseUrl, asked } = await serve(t, (url) => url === '/api/ps' ? { models } : url === '/api/show' ? { parameters: '' } : undefined);
  assert.equal(await serviceContext({ baseUrl, model: 'demo' }, { now: 0 }), 4096);
  const before = asked.length;
  assert.equal(await serviceContext({ baseUrl, model: 'demo' }, { now: 1000 }), 4096);
  assert.equal(asked.length, before, '几秒内不重复问');
  models = [];
  assert.equal(await serviceContext({ baseUrl, model: 'demo' }, { now: 10_000 }), 4096);
  assert.equal(await serviceContext({ baseUrl, model: 'other' }, { now: 10_000 }), null);
  assert.ok(!asked.includes('POST /api/generate'), '平时查询不加载模型');
});

test('Ollama：没加载时认模型写死的 num_ctx；要求时先加载再看', async (t) => {
  let loaded = false;
  const { baseUrl, asked } = await serve(t, (url, body) => {
    if (url === '/api/ps') return { models: loaded ? [{ model: 'plain:latest', context_length: 32768 }] : [] };
    if (url === '/api/show') return { parameters: body.model === 'fixed' ? 'stop "x"\nnum_ctx                        8192\n' : '' };
    if (url === '/api/generate') { loaded = body.model === 'plain'; return { done: true }; }
    return undefined;
  });
  assert.equal(await serviceContext({ baseUrl, model: 'fixed' }), 8192);
  assert.equal(await serviceContext({ baseUrl, model: 'plain' }), null);
  assert.equal(await serviceContext({ baseUrl, model: 'plain' }, { load: new AbortController().signal }), 32768);
  assert.ok(asked.includes('POST /api/generate'));
  assert.equal(await serviceContext({ baseUrl, model: 'plain' }), 32768);
});

test('LM Studio：同一模型加载几份时按最短的算', async (t) => {
  const { baseUrl } = await serve(t, (url) => url === '/api/v1/models' ? { models: [
    { key: 'a/b', max_context_length: 262144, loaded_instances: [{ id: 'a/b', config: { context_length: 16384 } }, { id: 'a/b:2', config: { context_length: 8192 } }] },
    { key: 'c', loaded_instances: [] }
  ] } : undefined);
  assert.equal(await serviceContext({ baseUrl, model: 'a/b' }), 8192);
  assert.equal(await serviceContext({ baseUrl, model: 'c' }), null);
});

test('云端接口不问；别的本机服务和没开的服务按档案算', async (t) => {
  const { baseUrl, asked } = await serve(t, () => undefined);
  assert.equal(await serviceContext({ baseUrl: 'https://api.example.com/v1', model: 'x' }), null);
  assert.equal(asked.length, 0);
  assert.equal(await serviceContext({ baseUrl, model: 'x' }), null);
  assert.equal(await serviceContext({ baseUrl: 'http://127.0.0.1:1/v1', model: 'x' }), null);
});

test('服务出错或报的长度不像话：不沿用旧的，也不当真', async (t) => {
  let answer = { models: [{ model: 'x:latest', context_length: 4096 }] };
  const { baseUrl } = await serve(t, (url) => url === '/api/ps' ? answer : undefined);
  const at = (now) => serviceContext({ baseUrl, model: 'x' }, { now });
  assert.equal(await at(0), 4096);
  answer = 'junk';
  assert.equal(await at(10_000), null);
  for (const bad of [1, -5, 4096.5, '4096']) {
    answer = { models: [{ model: 'x:latest', context_length: bad }] };
    assert.equal(await at(20_000 + 10_000 * Math.random()), null);
  }
});

test('Ollama：卸载后查模型信息出错、或写死的长度不能用，不沿用旧的', async (t) => {
  for (const shown of [undefined, { parameters: 'num_ctx 128' }]) {
    let models = [{ model: 'x:latest', context_length: 4096 }];
    const { baseUrl } = await serve(t, (url) => url === '/api/ps' ? { models } : url === '/api/show' ? shown : undefined);
    assert.equal(await serviceContext({ baseUrl, model: 'x' }, { now: 0 }), 4096);
    models = [];
    assert.equal(await serviceContext({ baseUrl, model: 'x' }, { now: 10_000 }), null);
  }
});

test('核对时点停止：连第一次查询也马上放弃', async (t) => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 30);
  const start = performance.now();
  assert.equal(await serviceContext({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'x' }, { load: stop.signal }), null);
  assert.ok(performance.now() - start < 700);
});

test('档案里的长度换成实际的，比档案大也照实', async (t) => {
  const profiles = loadProfiles(fileURLToPath(new URL('../profiles', import.meta.url)));
  for (const [model, size] of [['some-model', 4096], ['big-model', 131072]]) {
    const { baseUrl } = await serve(t, (url) => url === '/api/ps' ? { models: [{ model, name: `${model}:latest`, context_length: size }] } : undefined);
    const remote = { configured: true, baseUrl, model };
    const profile = await effectiveProfile(profiles, { route: 'remote', model, remote });
    assert.equal(profile.capabilities.contextLength, size);
    assert.equal(publicProfile(profile).serviceContext, true);
    const direct = await effectiveProfile(profiles, { route: 'direct', model, remote });
    assert.equal(publicProfile(direct).serviceContext, undefined);
  }
});
