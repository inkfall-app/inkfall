import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { ApprovalHub } from '../mcp/approvals.mjs';
import { McpManager } from '../mcp/manager.mjs';
import { handleMessages } from '../pipeline.mjs';
import { toChatCompletions } from '../remote.mjs';
import { ChatModeGate } from '../tools/chat-mode.mjs';
import { filterToolHistory } from '../tools/history.mjs';
import { runToolLoop } from '../tools/loop.mjs';
import { buildToolset, executeTool, recallTool } from '../tools/registry.mjs';

const profile = {
  capabilities: { tools: true, contextLength: 8192 },
  thinking: { toggle: 'none', output: 'native' },
  request: { maxTokensDefault: 256 },
  systemPreamble: '', sampling: {}
};
const config = () => ({ tools: {
  workspace: '.', filesOnRemote: true, web: true, archiveResults: true, execLocal: true,
  memoryOnRemote: true, sessionsOnRemote: true, mcpOnRemote: true
} });
const invoke = (tools, name, args = {}) => executeTool(tools, name, JSON.stringify(args));
const invokeDeferred = (tools, name, args = {}) => invoke(tools, 'call_tool', { name, arguments: args });
const message = { role: 'user', content: 'question' };

function fixture(options = {}) {
  const calls = [];
  const logs = [];
  const server = { id: 'mcp-id', alias: 'test', enabled: true, onRemote: true };
  const tool = {
    name: 'echo', description: 'echo tool', state: 'enabled', approval: 'ask',
    annotations: { readOnlyHint: true }
  };
  const extra = (name, capability, core) => ({
    name, description: name, group: 'test', core, capability, readOnly: capability === 'read',
    parameters: { type: 'object' },
    async run() {
      calls.push(name);
      return { content: name };
    }
  });
  const mcp = {
    store: { getTool: () => tool, getServer: () => server },
    toolsFor: () => ({ usable: [{ server, tool }], excluded: [] }),
    resourceServersFor: () => [server],
    async callTool() {
      calls.push('mcp_test_echo');
      return { content: [{ type: 'text', text: 'echo' }] };
    }
  };
  const tools = buildToolset({
    config: config(), route: 'direct', profile, mcp, images: [{ id: 'image' }],
    vision: { provider: 'remote' },
    store: { logToolCall: (entry) => logs.push(entry) },
    extraTools: [extra('fake_write', 'write', true), extra('fake_execute', 'execute', false), extra('fake_read', 'read', false)],
    ...options
  });
  return { tools, calls, logs };
}

function denied(result, reason) {
  assert.equal(result.isError, true);
  assert.match(result.content, /^【工作台提示】/);
  assert.match(result.content, reason);
  assert.equal(result.untrusted, false);
}

test('防打转按工具和错误文字计数，排队中的包装调用同样会被停用', async () => {
  const { tools } = fixture();
  tools.ctx.execTurn = { toolQueue: Promise.resolve(), repeatError: null, toolsDisabled: false };
  const blank = () => invoke(tools, 'read_file');
  assert.equal((await blank()).turnNotice, undefined);
  assert.equal((await blank()).turnNotice, undefined);
  assert.equal((await invoke(tools, 'read_file', { path: 5 })).turnNotice, undefined);
  assert.equal((await blank()).turnNotice, undefined);
  assert.equal((await blank()).turnNotice, undefined);
  assert.equal((await invoke(tools, 'list_dir', { path: 5 })).turnNotice, undefined);
  const results = await Promise.all([
    blank(), blank(), blank(), blank(), blank(), invokeDeferred(tools, 'run_command', { program: 'printf' })
  ]);
  assert.deepEqual(results.map(({ turnNotice }) => Boolean(turnNotice)), [false, false, true, false, true, false]);
  denied(results[5], /本轮执行工具已停用/);
});

test('tool capability matrix for direct and remote routes', async () => {
  for (const route of ['direct', 'remote']) {
    for (const readOnly of [false, true]) {
      const { tools, calls } = fixture({ route, readOnly });
      const names = [...tools.tools, ...tools.deferred].map(({ name }) => name);
      const readable = true;
      const unrestricted = !readOnly;
      for (const name of ['list_dir', 'read_file', 'search_files', 'search_sessions', 'search_memory']) {
        assert.equal(names.includes(name), readable, name);
      }
      for (const name of ['remember', 'fetch_url', 'look_at_image', 'mcp_test_echo', 'read_mcp_resource']) {
        assert.equal(names.includes(name), unrestricted, name);
      }
      const local = route === 'direct' && !readOnly;
      assert.equal(names.includes('fake_write'), local);
      assert.equal(names.includes('fake_execute'), local);
      const write = await invoke(tools, 'fake_write');
      const execute = await invokeDeferred(tools, 'fake_execute');
      if (local) {
        assert.equal(write.content, 'fake_write');
        assert.equal(execute.content, 'fake_execute');
        assert.deepEqual(calls, ['fake_write', 'fake_execute']);
      } else {
        const reason = route === 'direct' ? /只读模式/ : /外部路由不提供/;
        denied(write, reason);
        denied(execute, reason);
        assert.deepEqual(calls, []);
      }
    }
  }
});

test('read-only hard calls are logged as host errors and meta search hides blocked tools', async () => {
  const { tools, logs, calls } = fixture({ readOnly: true });
  for (const name of ['remember', 'fetch_url', 'look_at_image', 'mcp_test_echo', 'read_mcp_resource']) {
    denied(await invoke(tools, name), /只读模式/);
    denied(await invokeDeferred(tools, name), /只读模式/);
  }
  const search = await invoke(tools, 'tool_search', { query: 'fake echo' });
  assert.deepEqual(JSON.parse(search.content).map(({ name }) => name), ['fake_read']);
  assert.equal((await invokeDeferred(tools, 'fake_read')).content, 'fake_read');
  assert.deepEqual(calls, ['fake_read']);
  assert.equal(logs.filter((entry) => entry.isError).length, 10);
  for (const log of logs.filter((entry) => entry.isError)) {
    assert.match(log.result, /只读模式/);
    assert.equal(log.args, null);
  }
  const localVision = fixture({ readOnly: true, vision: { provider: 'local' } }).tools;
  assert.ok(localVision.tools.some(({ name }) => name === 'look_at_image'));
  const noTools = fixture({ profile: { ...profile, capabilities: { tools: false } } }).tools;
  assert.deepEqual(noTools.tools, []);
});

test('stale toolsets recheck route, switches and target capability', async () => {
  let route = 'direct';
  const settings = config();
  const vision = { provider: 'local' };
  const mode = new AbortController();
  const { tools, calls } = fixture({ config: settings, vision, modeSignal: mode.signal, getRoute: () => route });
  settings.tools.web = false;
  denied(await invoke(tools, 'fetch_url'), /联网工具已关闭/);
  route = 'remote';
  denied(await invokeDeferred(tools, 'fake_execute'), /外部路由不提供/);
  denied(await invoke(tools, 'fake_write'), /外部路由不提供/);
  route = 'direct';
  mode.abort();
  vision.provider = 'remote';
  denied(await invoke(tools, 'look_at_image'), /只读模式/);
  assert.deepEqual(JSON.parse((await invoke(tools, 'tool_search', { query: 'fake echo' })).content).map(({ name }) => name), ['fake_read']);
  assert.deepEqual(calls, []);
});

const use = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const result = (id, content) => ({ type: 'tool_result', tool_use_id: id, content });
const assistant = (...content) => ({ role: 'assistant', content });
const long = 'private long data '.repeat(80);

test('云端执行仅在外发目标匹配时披露联网搜索，转发调用也检查目标', async () => {
  const settings = config();
  Object.assign(settings.tools, { execFiles: true, execOnRemote: true, webSearch: 'deepseek' });
  settings.remote = { configured: true, model: 'deepseek-flash', host: 'api.deepseek.com',
    baseUrl: 'https://api.deepseek.com/v1', apiKey: 'fixture' };
  const extraCtx = { fetchImpl: async () => globalThis.Response.json({ results: [] }) };
  const { tools, calls } = fixture({ config: settings, route: 'remote', execRemote: true, extraCtx });
  const names = [...tools.tools, ...tools.deferred].map(({ name }) => name);
  assert.ok(names.includes('web_search') && names.includes('call_tool'));
  const search = await invoke(tools, 'web_search', { query: '测试' });
  assert.equal(search.isError, false, search.content);
  assert.ok(names.includes('fetch_url'));
  for (const name of ['look_at_image', 'mcp_test_echo', 'read_mcp_resource']) {
    assert.ok(!names.includes(name), name);
    denied(await invoke(tools, name), /这个工具暂停使用/);
    denied(await invokeDeferred(tools, name), /这个工具暂停使用/);
  }
  assert.deepEqual(calls, []);

  const local = fixture({ config: settings, extraCtx }).tools;
  assert.ok(!local.tools.some(({ name }) => name === 'web_search'));
  denied(await invoke(local, 'web_search', { query: '测试' }), /这个工具暂停使用/);
  denied(await invokeDeferred(local, 'web_search', { query: '测试' }), /这个工具暂停使用/);

  const history = { messages: [assistant(
    use('search', 'web_search', { query: '测试' }), result('search', '历史搜索结果'),
    use('deferred', 'call_tool', { name: 'web_search', arguments: { query: '测试' } }), result('deferred', '历史转发结果')
  )] };
  const retained = filterToolHistory(history, tools);
  assert.equal(retained.reasonForId('search'), null);
  assert.equal(retained.reasonForId('deferred'), null);

  settings.remote = { ...settings.remote, baseUrl: 'https://api.deepseek.com:8443/v1', host: 'api.deepseek.com:8443' };
  assert.ok(!tools.currentTools().some(({ name }) => name === 'web_search'));
  denied(await invoke(tools, 'web_search', { query: '测试' }), /外发目标已变化/);
  denied(await invokeDeferred(tools, 'web_search', { query: '测试' }), /外发目标已变化/);
  for (const id of ['search', 'deferred']) assert.match(retained.reasonForId(id), /外发目标已变化/);

  const mismatched = fixture({ config: settings, route: 'remote', execRemote: true, extraCtx }).tools;
  assert.ok(!mismatched.tools.some(({ name }) => name === 'web_search'));
  denied(await invoke(mismatched, 'web_search', { query: '测试' }), /搜索主机与本轮外发目标不一致/);
  const filtered = filterToolHistory(history, mismatched);
  assert.deepEqual(filtered.body.messages, []);
  for (const id of ['search', 'deferred']) assert.match(filtered.reasonForId(id), /搜索主机与本轮外发目标不一致/);
});

test('history filters arguments, short and long results, nested recalls, and old tool search', async () => {
  const body = { messages: [
    assistant(
      use('write', 'fake_write', { path: 'private-path' }), result('write', 'private short write'),
      use('memory', 'remember'), result('memory', 'private memory'),
      use('fetch', 'fetch_url'), result('fetch', long),
      use('mcp', 'call_tool', { name: 'mcp_test_echo', arguments: { text: 'private-mcp-input' } }), result('mcp', 'private MCP'),
      use('search', 'tool_search', { query: 'schema' }), result('search', 'private schema'),
      use('read', 'read_file', { path: 'visible.txt' }), result('read', 'allowed long data '.repeat(80)),
      { type: 'text', text: 'public answer' }
    ),
    assistant(
      use('recall-write', 'recall_tool_result', { id: 'write' }), result('recall-write', 'private copied write'),
      use('recall-fetch', 'recall_tool_result', { id: 'fetch' }), result('recall-fetch', long),
      use('recall-chain', 'recall_tool_result', { id: 'recall-fetch' }), result('recall-chain', 'private copied fetch'),
      use('recall-search', 'recall_tool_result', { id: 'search' }), result('recall-search', 'private copied search'),
      use('recall-read', 'recall_tool_result', { id: 'read' }), result('recall-read', 'visible copied read')
    ),
    { role: 'user', content: [result('unknown', 'private orphan'), { type: 'text', text: 'follow up' }] }
  ] };
  for (const archiveResults of [true, false]) {
    const settings = config();
    settings.tools.archiveResults = archiveResults;
    const { tools } = fixture({ config: settings, readOnly: true });
    const history = filterToolHistory(body, tools);
    const archived = tools.archive ? new Map() : undefined;
    const payload = toChatCompletions(history.body, { model: 'local', archived });
    assert.doesNotMatch(JSON.stringify(payload), /private|fake_write|mcp_test_echo|fetch_url|remember/);
    assert.match(JSON.stringify(payload), /public answer|visible copied read/);
    if (archived) {
      assert.deepEqual([...archived.keys()], ['read']);
      const withRecall = { ...tools, tools: [...tools.tools, recallTool(archived, history.reasonForId)] };
      denied(await invoke(withRecall, 'recall_tool_result', { id: 'recall-chain' }), /只读模式/);
      assert.match((await invoke(withRecall, 'recall_tool_result', { id: 'read' })).content, /allowed long data/);
    }
  }
  for (const route of ['remote']) {
    const { tools } = fixture({ route });
    const history = filterToolHistory(body, tools);
    assert.doesNotMatch(JSON.stringify(history.body), /private-path|private short write|private copied write/);
    assert.match(history.reasonForId('recall-write'), /外部路由不提供/);
  }
});

test('history recall rechecks permissions after early archival and blocks duplicate provenance', async () => {
  const mode = new AbortController();
  const { tools } = fixture({ modeSignal: mode.signal });
  const history = filterToolHistory({ messages: [assistant(
    use('fetch', 'fetch_url'), result('fetch', long),
    use('same', 'read_file'), use('same', 'fake_write'), result('same', 'ambiguous result')
  )] }, tools);
  const archived = new Map();
  toChatCompletions(history.body, { model: 'local', archived });
  assert.deepEqual([...archived.keys()], ['fetch']);
  const withRecall = { ...tools, tools: [...tools.tools, recallTool(archived, history.reasonForId)] };
  assert.equal((await invoke(withRecall, 'recall_tool_result', { id: 'fetch' })).content, long);
  mode.abort();
  denied(await invoke(withRecall, 'recall_tool_result', { id: 'fetch' }), /只读模式/);
  denied(await invoke(withRecall, 'recall_tool_result', { id: 'same' }), /编号重复/);
});

test('switching to read-only cancels the session approvals and old requests still receiving their body', async () => {
  const hub = new ApprovalHub();
  const mode = new ChatModeGate(hub);
  const other = hub.request({ tool: 'other' }, { sessionId: 'other' });
  const seen = [];
  const flow = { sessionId: 'session', send: (event) => seen.push(event) };
  const waiting = hub.request({ tool: 'pending' }, flow);
  const sampling = hub.sample({}, flow);
  const elicit = hub.elicit({}, flow);
  const old = mode.begin();
  old.bind('session', false);
  const receiving = mode.begin();
  mode.setReadOnly('session', true);
  assert.equal(await waiting, 'cancelled');
  assert.equal((await sampling).decision, 'cancel');
  assert.equal((await elicit).decision, 'cancel');
  assert.equal(old.signal.aborted, true);
  assert.equal(hub.list().length, 1);
  assert.equal(hub.decide(seen[0].id, 'once'), false);
  const late = mode.begin();
  late.bind('session', false);
  assert.equal(late.signal.aborted, true);
  mode.setReadOnly('session', false);
  receiving.bind('session', false);
  assert.equal(receiving.signal.aborted, true);
  const newTurn = mode.begin();
  newTurn.bind('session', false);
  assert.equal(newTurn.signal.aborted, false);
  hub.decide(hub.list()[0].id, 'deny');
  assert.equal(await other, 'deny');
  for (const turn of [old, receiving, late, newTurn]) turn.dispose();
  assert.equal(mode.turns.size, 0);
});

test('a remote execution switch revokes in-flight and unbound turns only for its own session', () => {
  const mode = new ChatModeGate();
  const active = mode.begin();
  active.bind('current', false, true);
  const readingBody = mode.begin();
  const unrelated = mode.begin();
  unrelated.bind('another', false, true);
  mode.setExecRemote('current', false);
  assert.equal(active.remoteExecSignal.aborted, true);
  assert.equal(active.signal.aborted, false);
  assert.equal(unrelated.remoteExecSignal.aborted, false);
  const staleFlag = mode.begin();
  staleFlag.bind('current', false, true);
  assert.equal(staleFlag.remoteExecSignal.aborted, true);
  mode.setExecRemote('current', true);
  readingBody.bind('current', false, true);
  assert.equal(readingBody.remoteExecSignal.aborted, true);
  const next = mode.begin();
  next.bind('current', false, true);
  assert.equal(next.remoteExecSignal.aborted, false);
});

test('pending MCP approvals recheck before dispatch even if approval won the race', async () => {
  const hub = new ApprovalHub();
  const mode = new ChatModeGate(hub);
  const turn = mode.begin();
  turn.bind('session', false);
  const { tools, calls } = fixture({
    modeSignal: turn.signal,
    extraCtx: { approve: (info) => hub.request(info, { sessionId: 'session' }) }
  });
  const pending = invokeDeferred(tools, 'mcp_test_echo');
  hub.decide(hub.list()[0].id, 'once');
  mode.setReadOnly('session', true);
  denied(await pending, /只读模式/);
  assert.deepEqual(calls, []);
  turn.dispose();
});

test('MCP sampling completion cannot start after a mode switch', async () => {
  const hub = new ApprovalHub();
  const mode = new ChatModeGate(hub);
  const turn = mode.begin();
  turn.bind('sample-session', false);
  const manager = new McpManager({ getServer: () => ({ enabled: true }) });
  let completions = 0;
  const context = manager.interactionContext('server', {
    route: 'direct', sessionId: 'sample-session', modeSignal: turn.signal, mcpHub: hub, mcpSend() {},
    mcpComplete() { completions += 1; }
  });
  const pending = context.interact('sampling/createMessage', {
    messages: [{ role: 'user', content: { type: 'text', text: 'sample' } }],
    maxTokens: 20
  }, { signal: new AbortController().signal });
  hub.decide(hub.list()[0].id, 'once');
  mode.setReadOnly('sample-session', true);
  await assert.rejects(pending, /只读模式/);
  assert.equal(completions, 0);
  turn.dispose();
});

class Response extends EventEmitter {
  events = [];
  writeHead(status) { this.status = status; this.headersSent = true; }
  flushHeaders() {}
  write(line) {
    for (const part of String(line).split('\n')) {
      if (part.startsWith('data: ')) this.events.push(JSON.parse(part.slice(6)));
    }
  }
  end() { this.writableEnded = true; }
}

const completion = (delta, finish_reason = 'stop') => ({ choices: [{ delta, finish_reason }] });
const hardCall = (name, args = {}) => completion({
  tool_calls: [{ id: 'call', function: { name, arguments: JSON.stringify(args) } }]
}, 'tool_calls');

test('second-turn browser history keeps execution stubs and recall with execution disabled', async () => {
  const fileArgs = { path: 'notes/hello.md', content: '[已提交的正文 6 字，回传时省略]' };
  const commandArgs = { program: './scripts/job.py', args: ['[参数 1，回传时省略]'], cwd: 'src', timeout_ms: 1000, memory_mb: 1024 };
  const fileStatus = '已新建 notes/hello.md（+1 −0）';
  const commandStatus = '已退出（退出码 0），263 ms\n改动 2 项\nnotes/out.txt · 已导回新增\nnotes/ bin .txt · 跳过：文件超过 1 MiB';
  // web/src/services/chat/reply.ts places the calls and results together in the preceding assistant message.
  const messages = [
    { role: 'user', content: 'Create a file and run the job' },
    assistant(
      use('write', 'write_file', fileArgs),
      { ...result('write', ''), is_error: false, x_untrusted: false, x_exec_status: fileStatus },
      use('edit', 'edit_file', { path: 'notes/plan.txt' }),
      { ...result('edit', '用户拒绝'), is_error: true, x_untrusted: false },
      use('command', 'call_tool', { name: 'run_command', arguments: commandArgs }),
      { ...result('command', ''), is_error: false, x_untrusted: true,
        x_exec_status: commandStatus.replace(' bin .txt', '【bin】.txt') },
      use('legacy', 'run_command', { program: 'node', argCount: 2 }),
      { ...result('legacy', ''), is_error: false, x_untrusted: true, x_notes: [
        '已退出（退出码 0），15 ms', 'stdout 已截断', '改动 1 项\nold.txt · 已导回修改'
      ] },
      use('read', 'read_file', { path: 'public.txt' }),
      { ...result('read', 'ordinary read content'), is_error: false, x_untrusted: true },
      { type: 'text', text: 'Created the file and ran the job.' }
    ),
    { role: 'user', content: 'What happened?' }
  ];
  const settings = config();
  Object.assign(settings.tools, { execFiles: true, execCommand: true, execOnRemote: true });
  const execution = { execFiles: { scope: new AbortController(), journal: {} }, execWsl: { problem: () => null } };
  for (const [route, readOnly, gate] of [
    ['direct', true, /只读/], ['remote', false, /会话未开启/], ['direct', false, /未启用/]
  ]) {
    if (route === 'direct' && !readOnly) Object.assign(settings.tools, { execFiles: false, execCommand: false });
    const req = new PassThrough();
    const res = new Response();
    const sent = [];
    const run = async (body, request, response, matched, meta) => {
      assert.match(meta.toolset.blockReason('write_file'), gate);
      assert.match(meta.toolset.blockReason('run_command'), gate);
      await runToolLoop(body, request, response, {
        remote: { model: 'test' }, profile: matched, toolset: meta.toolset, boundary: meta.boundary,
        openStream: async (_remote, payload) => {
          sent.push(structuredClone(payload));
          return { ok: true, chunks: [sent.length === 1
            ? hardCall('recall_tool_result', { id: 'command' }) : completion({ content: 'done' })] };
        }
      });
      return true;
    };
    const work = handleMessages(req, res, {
      config: settings, route, profile, localTools: run, remote: run,
      selectTools: (route, profile, meta) => buildToolset({
        config: settings, route, profile, readOnly: meta.readOnly, execRemote: meta.execRemote, ...execution
      })
    });
    req.end(JSON.stringify({ messages, x_workbench: { session: 'session', readOnly, execRemote: false } }));
    await work;
    assert.equal(res.status, 200);
    assert.equal(sent.length, 2);
    const [first, recalled] = sent;
    assert.ok(!first.tools.some(({ function: { name } }) => ['write_file', 'edit_file', 'run_command'].includes(name)));
    const calls = first.messages.flatMap(({ tool_calls }) => tool_calls ?? []);
    const inputs = Object.fromEntries(calls.map(({ id, function: { arguments: args } }) => [id, JSON.parse(args)]));
    assert.deepEqual(inputs, {
      write: fileArgs, edit: { path: 'notes/plan.txt', old_text: '[原文已省略，历史记录未保留字数]', new_text: '[新文已省略，历史记录未保留字数]' },
      command: { name: 'run_command', arguments: commandArgs },
      legacy: { program: 'node', args: ['[参数 1，回传时省略]', '[参数 2，回传时省略]'] },
      read: { path: 'public.txt' }
    });
    const receipt = (id) => first.messages.find(({ tool_call_id }) => tool_call_id === id).content;
    const [, id] = /【工作台提示 #([a-f0-9]{12})】这是往轮的执行记录/u.exec(receipt('write'));
    const notice = `\n【工作台提示 #${id}】`;
    assert.equal(receipt('write').split(notice)[0], fileStatus);
    assert.equal(receipt('edit').split(notice)[0], '用户拒绝');
    assert.equal(receipt('command').split(notice)[0], commandStatus);
    assert.equal(receipt('legacy').split(notice)[0], '已退出（退出码 0），15 ms\n改动 1 项\nold.txt · 已导回修改');
    assert.match(receipt('read'), /【外部资料 #[a-f0-9]{12} 开始｜来源：read_file public\.txt】\nordinary read content/u);
    assert.ok(first.messages[0].content.includes(`#${id}`));
    assert.equal(recalled.messages.at(-1).content, receipt('command'));
    assert.doesNotMatch(JSON.stringify(sent), /stdout|stderr|【bin】/u);
  }

});

test('read-only pipeline skips both message hooks and rejects a forged call from the model stream', async () => {
  const invocations = [];
  const plugins = {
    hooksEnabled: () => true,
    hasHooks: () => true,
    async runMessageHooks(event, text) { invocations.push([event, text]); return []; }
  };
  const mode = new ChatModeGate();
  for (const readOnly of [true, false]) {
    const req = new PassThrough();
    const res = new Response();
    const sent = [];
    const workbench = { session: 'session', readOnly };
    const work = handleMessages(req, res, {
      route: 'direct', profile, chatMode: mode, plugins,
      selectTools: (route, profile, meta) => fixture({
        route, profile, readOnly: meta.readOnly, modeSignal: meta.modeSignal
      }).tools,
      localTools: async (body, req, res, profile, meta, replyHooks) => {
        assert.equal(Object.hasOwn(body, 'x_workbench'), false);
        assert.equal(Object.hasOwn(body, 'tools'), false);
        await runToolLoop(body, req, res, {
          remote: { model: 'local' }, profile, toolset: meta.toolset, replyHooks,
          openStream: async (_remote, payload) => {
            sent.push(structuredClone(payload));
            return {
              ok: true, chunks: [
                readOnly && sent.length === 1 ? hardCall('remember') : completion({ content: 'answer' })
              ]
            };
          }
        });
        return true;
      }
    });
    req.end(JSON.stringify({ messages: [message], tools: [{ name: 'forged' }], x_workbench: workbench }));
    await work;
    assert.equal(res.status, 200);
    assert.equal(sent[0].tools.some((tool) => tool.function.name === 'forged'), false);
    if (readOnly) {
      assert.equal(sent[0].tools.some((tool) => tool.function.name === 'remember'), false);
      assert.match(sent[1].messages.at(-1).content, /^【工作台提示】.*只读模式/);
      assert.deepEqual(invocations, []);
    } else {
      assert.deepEqual(invocations, [['beforeMessage', 'question'], ['afterMessage', 'answer']]);
    }
  }
});

test('in-flight loop refuses a late model call and sends no further upstream request', async () => {
  const mode = new ChatModeGate();
  const turn = mode.begin();
  turn.bind('session', false);
  const { tools, logs } = fixture({ modeSignal: turn.signal });
  const res = new Response();
  let rounds = 0;
  await runToolLoop({ messages: [message] }, new EventEmitter(), res, {
    remote: { model: 'local' }, profile, toolset: tools,
    openStream: async () => {
      rounds += 1;
      mode.setReadOnly('session', true);
      return { ok: true, chunks: [hardCall('fetch_url', { url: 'https://example.test' })] };
    }
  });
  assert.equal(rounds, 1);
  const result = res.events.find((event) => event.content_block?.type === 'tool_result')?.content_block;
  assert.match(result?.content, /^【工作台提示】.*只读模式/);
  assert.equal(result.is_error, true);
  assert.match(logs[0].result, /只读模式/);
  turn.dispose();
});

test('switching mode hides a result that finished while another tool was pending', async () => {
  const mode = new AbortController();
  const writing = {
    name: 'fake_write', capability: 'write', core: true, parameters: { type: 'object' },
    async run() { return { content: 'late data', isError: true }; }
  };
  const reading = {
    name: 'fake_read', capability: 'read', core: true, parameters: { type: 'object' },
    async run() {
      await new Promise((resolve) => setImmediate(resolve));
      mode.abort();
      return { content: 'read result' };
    }
  };
  const { tools } = fixture({ modeSignal: mode.signal, extraTools: [writing, reading] });
  const res = new Response();
  await runToolLoop({ messages: [message] }, new EventEmitter(), res, {
    remote: { model: 'local' }, profile, toolset: tools,
    openStream: async () => ({
      ok: true, chunks: [completion({
        tool_calls: [writing, reading].map(({ name }, index) => ({
          index, id: name, function: { name, arguments: '{}' }
        }))
      }, 'tool_calls')]
    })
  });
  const results = res.events.map((item) => item.content_block).filter((block) => block?.type === 'tool_result');
  assert.match(results[0].content, /^【工作台提示】.*只读模式/);
  assert.equal(results[0].is_error, true);
  assert.equal(results[1].content, 'read result');
});
