import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runToolLoop } from '../tools/loop.mjs';
import { prepareCalls, runBatch } from '../tools/loop-guard.mjs';
import { buildToolset, executeTool, recentToolCalls } from '../tools/registry.mjs';
import { mergeToolSettings, validateToolSettingsPatch } from '../tools/settings.mjs';

const KEY = 'fixture-only-secret';
const REMOTE = {
  baseUrl: 'https://api.deepseek.com/v1', host: 'api.deepseek.com', model: 'fixture', apiKey: KEY, configured: true
};
const profile = { capabilities: { tools: true, contextLength: 8192 }, thinking: { toggle: 'reasoning_effort', output: 'native' } };
const item = (title, extra) => ({
  title, url: `https://example.test/${title}`, date: '2026-11-25T00:00:00Z', site_name: 'Example',
  summary: '外部摘要', rerank_score: 1, snippet: 'omitted snippet', content: 'omitted body',
  site_icon: 'https://icons.example.test/never-load', ...extra
});

function fixture({ settings, remote = REMOTE, respond = () => Response.json({ results: [] }), ...mode } = {}) {
  const requests = [];
  const logs = [];
  const config = { remote, tools: { web: true, webSearch: 'deepseek', ...settings } };
  const toolset = buildToolset({
    config, route: 'remote', profile, store: { logToolCall: (entry) => logs.push(entry) },
    extraCtx: { fetchImpl: (url, options) => {
      requests.push({ url, options });
      return respond();
    } },
    ...mode
  });
  return { toolset, requests, logs, call: (args) => executeTool(toolset, 'web_search', JSON.stringify(args)) };
}

test('web_search uses the web and mode gates and requires a key from the exact provider hostname', async () => {
  for (const [options, reason] of [
    [{ settings: { webSearch: 'off' } }, /搜索已关闭/],
    [{ remote: { ...REMOTE, baseUrl: 'https://api.deepseek.com.example.test/v1' } }, /先在外部接口/],
    [{ remote: { ...REMOTE, apiKey: '' } }, /先在外部接口/],
    [{ readOnly: true }, /只读模式/],
    [{ settings: { web: false } }, /联网工具已关闭/],
    [{ route: 'direct', settings: { workspace: '.', execFiles: true, execLocal: true } }, /这个工具暂停使用/]
  ]) {
    const { toolset, requests, call } = fixture(options);
    assert.ok(!toolset.tools.some(({ name }) => name === 'web_search'));
    assert.match(toolset.unavailable.find(({ name }) => name === 'web_search').reason, reason);
    assert.match((await call({ query: 'test' })).content, reason);
    assert.equal(requests.length, 0);
  }
});

test('validates parameters without spending requests and uses the correct POST with the default count', async () => {
  const { requests, call } = fixture();
  for (const args of [{}, { query: 2 }, { query: ' \t\n' }, { query: '字'.repeat(129) },
    { query: 'a', count: 0 }, { query: 'a', count: 11 }, { query: 'a', count: 1.5 }]) {
    assert.equal((await call(args)).isError, true);
  }
  assert.equal(requests.length, 0);
  const query = 'site:example.test "双引号" lang:zh,en after:2025';
  assert.equal((await call({ query: ` ${query} ` })).isError, false);
  const [{ url, options }] = requests;
  assert.equal(url, 'https://api.deepseek.com/v1/tools/search');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.authorization, `Bearer ${KEY}`);
  assert.equal(options.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(options.body), { query, count: 5, need_content: false });
  assert.ok(options.signal instanceof AbortSignal);
});

test('sorts and limits untrusted search results, exposes only title and link in the card, and logs counts', async () => {
  const { requests, logs, call } = fixture({ respond: () => Response.json({ results: [
    item('low'), item('high', { rerank_score: 3, summary: '🧭'.repeat(801) }), item('middle', { rerank_score: 2 })
  ] }) });
  const result = await call({ query: 'find docs', count: 2 });
  assert.equal(result.isError, false);
  assert.equal(result.untrusted, true);
  assert.ok(result.content.indexOf('high') < result.content.indexOf('middle'));
  assert.match(result.content, /2026-11-25T00:00:00Z\nExample/);
  assert.equal([...result.content].filter((char) => char === '🧭').length, 800);
  assert.doesNotMatch(result.content, /low|omitted|never-load/);
  assert.equal(result.searchDisplay, 'high\nhttps://example.test/high\n\nmiddle\nhttps://example.test/middle');
  assert.equal(requests.length, 1);
  assert.deepEqual(logs[0].args, { query: 'find docs', count: 2 });
  assert.equal(logs[0].result, '成功，2 条结果');
  assert.ok(logs[0].elapsedMs >= 0);

  const long = fixture({ respond: () => Response.json({ results: Array.from({ length: 10 }, (_, n) =>
    item(String(n), { url: `https://example.test/${n}/${'u'.repeat(1800)}`, summary: 'x'.repeat(800) })) }) });
  const limited = await long.call({ query: 'bound output', count: 10 });
  assert.ok(limited.content.length <= 10_000);
});

test('errors map to fixed messages and provider text, icons, and echoed keys are excluded everywhere', async () => {
  for (const [status, reason] of [
    [400, /参数无效/], [401, /key 无效/], [402, /DeepSeek 余额不足/],
    [408, /稍后重试/], [429, /稍后重试/], [500, /稍后重试/], [504, /下游超时.*稍后重试/]
  ]) {
    const { logs, call } = fixture({ respond: () => Response.json({ error: { message: KEY } }, { status }) });
    const result = await call({ query: 'error test' });
    assert.equal(result.isError, true);
    assert.match(result.content, reason);
    assert.ok(!JSON.stringify({ result, logs }).includes(KEY));
  }
  const throwing = fixture({ respond: () => { throw new Error(KEY); } });
  assert.match((await throwing.call({ query: 'error' })).content, /无法读取/);
  const { logs, requests, call } = fixture({ respond: () => Response.json({ results: [
    item('echo', { title: KEY, summary: KEY, date: KEY, site_name: KEY, site_icon: KEY }),
    item('unsafe', { url: `https://example.test/${KEY}` }),
    item('script', { url: 'javascript:alert(1)' })
  ] }) });
  const result = await call({ query: 'echo' });
  const refused = await call({ query: KEY });
  const invalid = await call({ query: { nested: KEY }, [KEY]: 1 });
  assert.match(result.content, /已隐藏/);
  assert.match(refused.content, /含有凭据/);
  assert.equal(requests.length, 1);
  assert.doesNotMatch(result.content, /unsafe|javascript/);
  assert.ok(!JSON.stringify({ result, refused, invalid, logs, recent: recentToolCalls() }).includes(KEY));
});

test('同批网页搜索只合并等价查询，超长原文不能借用合法请求，搜索次数按实际请求扣除', async () => {
  const f = fixture({ respond: () => Response.json({ results: [] }) });
  const calls = [
    { query: 'docs' }, { query: ' docs ' }, { query: 'docs', count: 2 }, { query: 'docs' + ' '.repeat(128) }
  ].map((args, i) => ({ name: 'web_search', arguments: JSON.stringify(args), id: 'web_' + i }));
  const results = await runBatch(f.toolset, calls, prepareCalls(calls, new Set()), { outside: [], workspace: false });
  assert.deepEqual(results.map((r) => r.merged), [false, true, false, false]);
  assert.deepEqual(results.map((r) => r.isError), [false, false, false, true]);
  assert.equal(f.requests.length, 2);
  assert.equal(f.toolset.ctx.searchBudget.used, 2);
  assert.match(results.at(-1).content, /1–128/);
});

test('counts attempted searches across parallel tool calls and resets for each user turn', async () => {
  const { requests, call } = fixture({ respond: () => Response.json({ results: [] }) });
  const results = await Promise.all(Array.from({ length: 7 }, () => call({ query: 'test' })));
  assert.equal(requests.length, 5);
  for (const result of results.slice(5)) assert.match(result.content, /每轮最多 5 次/);
  assert.equal((await fixture().call({ query: 'next' })).isError, false);
});

test('the loop sends summaries with the same-round reasoning and shows only titles and links in card metadata', async () => {
  const f = fixture({ respond: () => Response.json({ results: [item('article')] }) });
  const req = new EventEmitter();
  const res = new PassThrough();
  Object.assign(res, { writeHead() { this.headersSent = true; }, flushHeaders() {} });
  const events = [];
  res.on('data', (chunk) => events.push(chunk.toString()));
  const requests = [];
  await runToolLoop({ messages: [{ role: 'user', content: 'search' }] }, req, res, {
    remote: REMOTE, profile, toolset: f.toolset,
    openStream: async (_remote, payload) => {
      requests.push(structuredClone(payload));
      return { ok: true, chunks: (async function* () {
        yield { choices: [requests.length === 1 ? {
          finish_reason: 'tool_calls',
          delta: { reasoning_content: 'same-round reasoning', tool_calls: [{ index: 0, id: 'search1',
            function: { name: 'web_search', arguments: '{"query":"docs"}' } }] }
        } : { finish_reason: 'stop', delta: { content: 'done' } }] };
      })() };
    }
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].messages.find(({ tool_calls }) => tool_calls)?.reasoning_content, 'same-round reasoning');
  assert.match(requests[1].messages.find(({ role }) => role === 'tool').content,
    /^【外部资料 #([a-f0-9]{12}) 开始｜来源：web_search docs】\n[\s\S]*外部摘要[\s\S]*\n【外部资料 #\1 结束】$/u);
  assert.match(events.join(''), /"x_search_display":"article\\nhttps:\/\/example\.test\/article"/);
  assert.doesNotMatch(events.join(''), /never-load/);
  assert.ok(!events.join('').includes(KEY));
});

test('search provider setting accepts only the two defined values and respects its environment lock', async () => {
  assert.deepEqual(await validateToolSettingsPatch({ webSearch: 'deepseek', execOnRemote: true }, {}),
    { webSearch: 'deepseek', execOnRemote: true });
  await assert.rejects(validateToolSettingsPatch({ webSearch: true }, {}), /off 或 deepseek/);
  await assert.rejects(validateToolSettingsPatch({ webSearch: 'off' }, { WORKBENCH_TOOLS_WEB_SEARCH: 'deepseek' }), /固定/);
  assert.equal(mergeToolSettings({ webSearch: 'off' }, { webSearch: 'unknown' }, {}).webSearch, 'off');
});
