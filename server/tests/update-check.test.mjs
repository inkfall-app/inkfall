import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { APP_VERSION, handleUpdateApi, newer, UpdateChecker } from '../update-check.mjs';

const HOUR = 60 * 60 * 1000;
const release = (tag_name, more = {}) => new Response(JSON.stringify({ tag_name, body: '更新内容', html_url: 'https://evil.test/', ...more }));

function setup({ reply = () => release('v0.5.0'), version = '0.4.1' } = {}) {
  const saved = new Map(), requests = [];
  const store = { getSetting: (key) => structuredClone(saved.get(key) ?? null), setSetting: (key, value) => saved.set(key, structuredClone(value)) };
  const f = { requests, reply, time: 1_000_000_000_000, store };
  f.create = () => new UpdateChecker({ store, version, now: () => f.time,
    fetchImpl: async (url, options) => { requests.push({ url, options }); return f.reply(); } });
  f.checker = f.create();
  f.api = (method, path = '/api/update', body) => handleUpdateApi(method, path, body, f.checker);
  return f;
}

test('版本号和 web、desktop 的 package.json 一致', () => {
  for (const part of ['web', 'desktop']) {
    assert.equal(JSON.parse(readFileSync(new URL(`../../${part}/package.json`, import.meta.url), 'utf8')).version, APP_VERSION, part);
  }
});

test('按数字比版本；认不出的不提醒', () => {
  assert.ok(newer('0.10.0', '0.9.9'));
  assert.ok(newer('v1.0.0', '0.99.99'));
  for (const [a, b] of [['0.4.1', '0.4.1'], ['0.4.0', '0.4.1'], ['0.3.9', '0.4.0'], ['0.5.0-beta', '0.4.1'], ['', '0.4.1'], [undefined, '0.4.1']]) {
    assert.equal(newer(a, b), false, `${a} ${b}`);
  }
});

test('有新版：一天只问一次，重启也不重问；链接自己拼，请求不带版本号', async () => {
  const f = setup();
  const { json } = await f.api('GET');
  assert.equal(json.available, true);
  assert.equal(json.latest, '0.5.0');
  assert.equal(json.notes, '更新内容');
  assert.equal(json.url, 'https://github.com/inkfall-app/inkfall/releases/tag/v0.5.0');
  f.time += 23 * HOUR;
  await f.api('GET');
  f.checker = f.create();
  assert.equal((await f.api('GET')).json.available, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].url, 'https://api.github.com/repos/inkfall-app/inkfall/releases/latest');
  assert.doesNotMatch(JSON.stringify(f.requests[0].options.headers), /0\.4\.1/);
  f.time += HOUR;
  await f.api('GET');
  assert.equal(f.requests.length, 2);
});

test('升级后提醒自己消失', async () => {
  const f = setup();
  await f.api('GET');
  const upgraded = new UpdateChecker({ store: f.store, version: '0.5.0', now: () => f.time, fetchImpl: () => assert.fail('没到时间') });
  assert.equal((await upgraded.refresh()).available, false);
});

test('没连上：打开页面不报错，一小时后再试；手动检查才报错；之前查到的不丢', async () => {
  const f = setup();
  await f.api('GET');
  f.time += 25 * HOUR;
  for (const reply of [() => { throw new Error('offline'); }, () => new Response('', { status: 403 }), () => new Response('<html>'), () => release('nightly'),
    () => new Response(' '.repeat(300 * 1024))]) {
    f.reply = reply;
    const before = f.requests.length;
    const { status, json } = await f.api('GET');
    assert.equal(status, 200);
    assert.equal(json.available, true);
    await f.api('GET');
    assert.equal(f.requests.length, before + 1, '一小时内不重试');
    assert.equal((await f.api('POST', '/api/update/check')).status, 502);
    f.time += HOUR;
  }
});

test('关掉就不联网，也不提醒；再打开恢复', async () => {
  const f = setup();
  await f.api('GET');
  assert.equal((await f.api('PUT', '/api/update', { enabled: false })).json.available, false);
  f.time += 48 * HOUR;
  await f.api('GET');
  assert.equal((await f.api('POST', '/api/update/check')).status, 409);
  assert.equal(f.requests.length, 1);
  assert.equal((await f.api('PUT', '/api/update', { enabled: true })).json.available, true);
  for (const body of [undefined, {}, { enabled: 'no' }, { enabled: true, url: 'x' }]) assert.equal((await f.api('PUT', '/api/update', body)).status, 400);
  assert.equal((await f.api('DELETE')).status, 405);
  assert.equal(await f.api('GET', '/api/update/other'), null);
});

test('检查途中关掉开关：结果回来不会把开关改回去；同时检查只发一个请求', async () => {
  const f = setup();
  let answer;
  f.reply = () => new Promise((resolve) => { answer = () => resolve(release('v0.5.0')); });
  const both = [f.checker.refresh(), f.checker.check()];
  f.checker.setEnabled(false);
  answer();
  await Promise.all(both);
  assert.equal(f.requests.length, 1);
  assert.equal(f.checker.state().enabled, false);
  assert.equal(f.checker.state().available, false);
});

test('测试版：同号的正式版算新，更旧的正式版不算', () => {
  assert.equal(newer('0.4.3', '0.4.3-beta.1'), true);
  assert.equal(newer('0.4.4', '0.4.3-beta.1'), true);
  assert.equal(newer('0.4.2', '0.4.3-beta.1'), false);
  assert.equal(newer('0.4.3', '0.4.3'), false);
  assert.equal(newer('0.4.3-beta.2', '0.4.2'), false);
});
