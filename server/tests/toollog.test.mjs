import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionStore } from '../sessions/store.mjs';
import { buildToolset, executeTool } from '../tools/registry.mjs';

const config = { tools: { workspace: '', filesOnRemote: false, web: false, archiveResults: true, memoryOnRemote: false } };
const profile = { capabilities: { tools: true }, thinking: {} };

test('工具日志：每次调用落盘，带对话编号、参数、是否出错、耗时、结果', async () => {
  const store = new SessionStore(':memory:');
  const toolset = buildToolset({ config, store, route: 'direct', profile, sessionId: 's1' });
  await executeTool(toolset, 'search_sessions', JSON.stringify({ query: '鹈鹕' }));
  await executeTool(toolset, 'no_such_tool', '{}');
  await executeTool(toolset, 'search_sessions', '{坏的');

  const [bad, missing, ok] = store.recentToolCalls();
  assert.deepEqual(
    { kind: ok.kind, name: ok.name, args: ok.args, isError: ok.isError, sessionId: ok.sessionId },
    { kind: 'call', name: 'search_sessions', args: { query: '鹈鹕' }, isError: false, sessionId: 's1' }
  );
  assert.match(ok.result, /没有找到「鹈鹕」/);
  assert.ok(Number.isFinite(ok.elapsedMs) && Number.isFinite(ok.at));
  assert.deepEqual([missing.name, missing.isError, missing.result], ['no_such_tool', true, '错误：没有这个工具：no_such_tool']);
  assert.equal(bad.args, null, '非法 JSON 无法逐字段处理，日志不落原文');
  assert.equal(bad.isError, true);
  assert.doesNotMatch(JSON.stringify(bad), /\{坏的/);
  assert.match(bad.result, /参数不是合法的 JSON/);
  store.close();
});

test('工具日志：长结果截断；只留最近 1000 条；limit 有上下限', () => {
  const store = new SessionStore(':memory:');
  store.logToolCall({ name: 'read_file', result: '字'.repeat(3000) });
  assert.match(store.recentToolCalls(1)[0].result, /^字{2000}…\[日志截断\]$/);
  for (let i = 0; i < 1005; i++) store.logToolCall({ name: `t${i}` });
  const all = store.recentToolCalls(500);
  assert.equal(all.length, 500);
  assert.equal(all[0].name, 't1004');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get().n, 1000);
  assert.equal(store.recentToolCalls(0).length, 1, 'limit 至少 1');
  store.close();
});

test('工具日志：写日志出错不影响工具本身', async () => {
  const store = new SessionStore(':memory:');
  const toolset = buildToolset({ config, store, route: 'direct', profile });
  store.logToolCall = () => {
    throw new Error('磁盘满了');
  };
  const original = console.error;
  const errors = [];
  console.error = (message) => errors.push(message);
  try {
    const result = await executeTool(toolset, 'search_sessions', JSON.stringify({ query: 'x' }));
    assert.equal(result.isError, false);
    assert.deepEqual(errors, ['工具日志写入失败：磁盘满了']);
  } finally {
    console.error = original;
    store.close();
  }
});
