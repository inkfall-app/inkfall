// 用户停止回复后：没送到页面的工具回执留给下一轮，下一条消息等上一轮收尾。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { toChatCompletions } from '../remote.mjs';
import { execHistoryStatus } from '../tools/exec-history.mjs';
import { filterToolHistory } from '../tools/history.mjs';
import { runToolLoop } from '../tools/loop.mjs';
import { buildToolset } from '../tools/registry.mjs';
import { forgetReceipts, rememberReceipts, restoreReceipts, stopSettled, trackTurn } from '../tools/stopped-receipts.mjs';

const profile = { id: 'fixture', capabilities: { tools: true, contextLength: 1048576 }, thinking: { toggle: 'none', output: 'native' } };
const tool = (name, run) => ({ name, group: 'fixture', core: true, readOnly: true, capability: 'read', description: name,
  parameters: { type: 'object', properties: {} }, run });
const history = (...ids) => [{ role: 'user', content: '问' },
  { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'slow', input: {} })) }];
const result = (message, id) => message.content.find((block) => block.type === 'tool_result' && block.tool_use_id === id);

async function stoppedTurn(session, run) {
  const toolset = buildToolset({ config: { tools: { workspace: '', web: false } }, store: { logToolCall() {} },
    route: 'direct', sessionId: session, profile, extraTools: [tool('slow', run), tool('quick', async () => ({ content: '快的做完了' }))] });
  const frames = [];
  const res = Object.assign(new EventEmitter(), {
    writeHead() { this.headersSent = true; }, flushHeaders() {},
    write(frame) { frames.push(frame); return true; }, end() { this.writableEnded = true; }
  });
  const calls = ['slow', 'quick'].map((name, index) => ({ index, id: `${session}-${name}`, type: 'function', function: { name, arguments: '{}' } }));
  const loop = runToolLoop({ messages: [{ role: 'user', content: '问' }] }, new EventEmitter(), res, {
    remote: { model: 'fixture', baseUrl: '' }, profile, toolset,
    openStream: async () => ({ ok: true, chunks: [{ id: 'x', choices: [{ delta: { tool_calls: calls }, finish_reason: 'tool_calls' }] }] })
  });
  return { loop, stop: () => res.emit('close'), sent: () => frames.join('') };
}

test('停止时已经做完的调用，回执补进下一轮历史；页面已有的不覆盖', async () => {
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  let finish;
  const turn = await stoppedTurn('stop-a', () => { started(); return new Promise((resolve) => { finish = () => resolve({ content: '慢的也做完了' }); }); });
  await running;
  turn.stop();
  let settled = false;
  const waiting = stopSettled('stop-a').then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false, '上一轮还没收尾，下一条消息要等');
  finish();
  await turn.loop;
  await waiting;
  assert.doesNotMatch(turn.sent(), /tool_result/);

  const messages = history('stop-a-slow', 'stop-a-quick');
  messages[1].content.push({ type: 'tool_result', tool_use_id: 'stop-a-quick', content: '页面上的', is_error: false });
  restoreReceipts('stop-a', messages);
  assert.equal(result(messages[1], 'stop-a-slow').content, '慢的也做完了');
  assert.equal(messages[1].content.filter((block) => block.tool_use_id === 'stop-a-quick').length, 1);
  assert.equal(result(messages[1], 'stop-a-quick').content, '页面上的');
  const other = history('stop-a-slow');
  restoreReceipts('stop-b', other);
  assert.equal(other[1].content.length, 1, '别的会话拿不到');
  forgetReceipts('stop-a');
  const gone = history('stop-a-slow');
  restoreReceipts('stop-a', gone);
  assert.equal(gone[1].content.length, 1, '删除会话后不再保留');
});

test('执行类回执只留状态：改动清单能到模型，命令输出不留；没开始的写成已取消', () => {
  const status = '已取消，120 ms\n改动 1 项\nkeep.txt · 已修改';
  rememberReceipts('stop-exec', [
    { type: 'tool_result', tool_use_id: 'cmd', content: 'stdout\n命令的输出', is_error: true, x_untrusted: true, x_outside_source: false, x_exec_status: status },
    { type: 'tool_result', tool_use_id: 'file', content: '错误：执行操作已取消', is_error: true, x_exec_status: '工具返回错误（详情已省略）' }
  ]);
  const messages = [{ role: 'user', content: '问' }, { role: 'assistant', content: [
    { type: 'tool_use', id: 'cmd', name: 'run_command', input: { program: 'node' } },
    { type: 'tool_use', id: 'file', name: 'write_file', input: { path: 'a.txt' } }] }, { role: 'user', content: '接着做' }];
  restoreReceipts('stop-exec', messages);
  const sent = toChatCompletions(filterToolHistory({ messages }, { blockReason: () => null }).body, { model: 'm' }).messages;
  const replies = Object.fromEntries(sent.filter(({ role }) => role === 'tool').map((item) => [item.tool_call_id, item.content]));
  assert.ok(replies.cmd.includes(status), replies.cmd);
  assert.ok(replies.file.includes('操作已取消'), replies.file);
  assert.doesNotMatch(JSON.stringify(sent), /命令的输出|没有留下/);
  forgetReceipts('stop-exec');
});

test('没被停止的回合不留等待，等待有上限', async () => {
  const idle = new AbortController();
  const release = trackTurn('stop-c', idle.signal);
  await stopSettled('stop-c', 50);
  release.end();
  const stuck = new AbortController();
  const releaseStuck = trackTurn('stop-c', stuck.signal);
  stuck.abort();
  const before = performance.now();
  await stopSettled('stop-c', 60);
  assert.ok(performance.now() - before >= 45);
  releaseStuck.end();
  await stopSettled('stop-c', 5000);
});

test('收尾期间会话被删，不再留回执；之后同编号的新会话照常', () => {
  const controller = new AbortController();
  const turn = trackTurn('stop-d', controller.signal);
  controller.abort();
  forgetReceipts('stop-d');
  turn.end([{ type: 'tool_result', tool_use_id: 'x', content: '旧内容' }]);
  const messages = history('x');
  restoreReceipts('stop-d', messages);
  assert.equal(messages[1].content.length, 1);
  const again = new AbortController();
  const next = trackTurn('stop-d', again.signal);
  again.abort();
  next.end([{ type: 'tool_result', tool_use_id: 'x', content: '新内容' }]);
  restoreReceipts('stop-d', messages);
  assert.equal(result(messages[1], 'x').content, '新内容');
  forgetReceipts('stop-d');
});

test('同一会话并发的回合、已留回执的编号都会避开', () => {
  const a = new AbortController(), b = new AbortController();
  const first = trackTurn('stop-e', a.signal), second = trackTurn('stop-e', b.signal);
  first.claim(['w']);
  const used = new Set();
  second.reserve(used);
  assert.deepEqual([...used], ['w']);
  const own = new Set();
  first.reserve(own);
  assert.equal(own.size, 0);
  a.abort();
  first.end([{ type: 'tool_result', tool_use_id: 'kept', content: 'x' }]);
  const later = new Set();
  second.reserve(later);
  assert.deepEqual([...later], ['w', 'kept']); // 并发回合已结束，它的编号照样避开
  second.end();
  forgetReceipts('stop-e');
});

test('后台进程没能确认结束的提示能进下一轮历史', () => {
  const status = '已取消，120 ms\n改动 0 项\n命令留下的后台进程没能确认结束，可能还在运行。';
  assert.equal(execHistoryStatus('run_command', { x_exec_status: status }), status);
});

test('并发回合先结束后，它用过的编号仍要避开；全部结束才释放', () => {
  const slow = trackTurn('stop-f', new AbortController().signal), fast = trackTurn('stop-f', new AbortController().signal);
  fast.claim(['same']);
  fast.end();
  const used = new Set();
  slow.reserve(used);
  assert.deepEqual([...used], ['same']);
  slow.end();
  const next = trackTurn('stop-f', new AbortController().signal), clean = new Set();
  next.reserve(clean);
  next.end();
  assert.equal(clean.size, 0);
});

test('等待收尾期间又停了一个回合，也要等到它', async () => {
  const a = new AbortController(), b = new AbortController();
  const first = trackTurn('stop-g', a.signal), second = trackTurn('stop-g', b.signal);
  a.abort();
  let settled = false;
  const waiting = stopSettled('stop-g').then(() => { settled = true; });
  b.abort();
  first.end();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  second.end();
  await waiting;
});
