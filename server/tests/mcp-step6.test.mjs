import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { ApprovalHub } from '../mcp/approvals.mjs';
import { McpManager } from '../mcp/manager.mjs';
import { handleMcpApi } from '../mcp/routes.mjs';
import { McpStore } from '../mcp/store.mjs';
import { SessionStore } from '../sessions/store.mjs';
import { runToolLoop } from '../tools/loop.mjs';
import { buildToolset } from '../tools/registry.mjs';
import { fakeStep6 } from './fixtures/mcp-fake-step6.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/mcp-fake-step6.mjs', import.meta.url));
const WORKSPACE = fileURLToPath(new URL('../', import.meta.url));
const VALID = { nickname: '测试', count: 3, ratio: 0.25, ok: false, address: 'fake@example.test', color: 'red', tags: ['a'], titled: ['x'] };
const ROOT = { uri: pathToFileURL(WORKSPACE).href, name: '工作区' };

async function httpFake(modern) {
  const fake = fakeStep6(modern);
  let openSubscriptions = 0;
  const write = (res, message) => res.write(`event: message\r\ndata: ${JSON.stringify(message)}\r\n\r\n`);
  const web = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      fake.attachLegacy((message) => write(res, message));
      return;
    }
    if (req.method === 'DELETE') return res.writeHead(204).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const { method, id } = body;
    if (modern) {
      assert.equal(req.headers['mcp-method'], method);
      assert.equal(req.headers['mcp-protocol-version'], '2026-07-28');
    }
    if (id === undefined || !method) {
      fake.handle(body, () => {});
      return res.writeHead(202).end();
    }
    if (['server/discover', 'initialize', 'tools/list', 'prompts/list'].includes(method)) {
      return fake.handle(body, (message) => res.writeHead(200, {
        'content-type': 'application/json', ...(!modern && method === 'initialize' ? { 'mcp-session-id': 'fake-session' } : {})
      }).end(JSON.stringify(message)));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    if (method === 'subscriptions/listen') {
      openSubscriptions++;
      res.once('close', () => { openSubscriptions--; });
    }
    fake.handle(body, (message) => {
      write(res, message);
      if (message.id === id && !message.method) res.end();
    });
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  return {
    url: `http://127.0.0.1:${web.address().port}`,
    get openSubscriptions() { return openSubscriptions; },
    async close() {
      const done = new Promise((resolve) => web.close(resolve));
      web.closeAllConnections();
      await done;
    }
  };
}

async function setup(t, { mode = 'modern', transport = 'stdio', hubOptions, workspace = WORKSPACE, timeouts, idleMs = 0 } = {}) {
  const sessions = new SessionStore(':memory:');
  const store = new McpStore(sessions.db);
  let remoteAllowed = false;
  const manager = new McpManager(store, {
    idleMs, workspace, mcpOnRemote: () => remoteAllowed,
    clientOptions: { timeouts, closeGraceMs: 500 }
  });
  const approvals = new ApprovalHub(hubOptions);
  const fake = transport === 'http' ? await httpFake(mode === 'modern') : null;
  t.after(async () => {
    await manager.dispose();
    await fake?.close();
  });
  const server = store.addServer({
    transport, alias: 'fake', ...(fake ? { url: fake.url } : { command: 'node', args: [FAKE, mode] })
  });
  const events = [];
  const ctx = { mcpHub: approvals, mcpSend: (event) => events.push(event), route: 'direct' };
  const api = (method, url, body) => handleMcpApi({ method, url }, url.split('?')[0], body, { manager, approvals });
  return {
    manager, store, sessions, approvals, server, ctx, events, api, fake,
    allowRemote: () => { remoteAllowed = true; },
    call: (name, args, options) => manager.callTool(server.id, name, args, { ctx, ...options }),
    decide: (id, decision, content) => api('POST', `/api/approvals/${id}`, { decision, content })
  };
}

async function until(read) {
  const deadline = performance.now() + 4000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (performance.now() >= deadline) assert.fail('等待测试条件超时');
    await delay(10);
  }
}

for (const [transport, mode] of [['stdio', 'legacy'], ['stdio', 'modern'], ['http', 'modern']]) {
  test(`${transport} ${mode}：表单卡、校验 400、重提、网址、采样和根目录`, { timeout: 8000 }, async (t) => {
    const env = await setup(t, { transport, mode });
    const { call, decide, api, approvals, events, ctx, manager, server } = env;
    const ask = call('form');
    const card = await until(() => approvals.list()[0]);
    assert.equal(card.type, 'x_elicitation');
    assert.equal(card.server, 'fake');
    assert.equal(card.mode, 'form');
    assert.equal(card.message, '请填写表单');
    assert.equal(card.sensitiveWarning, true);
    assert.equal(card.schema.properties.ok.default, false);
    assert.equal(card.schema.properties.color.default, 'green');
    assert.deepEqual(card.schema.properties.color.oneOf[1], { const: 'green', title: '绿' });
    assert.deepEqual(card.schema.properties.titled.items.anyOf, [{ const: 'x', title: '选项一' }]);
    assert.equal((await api('GET', '/api/approvals')).json.approvals[0].id, card.id);
    for (const invalid of [{}, { ...VALID, count: 1.5 }, { ...VALID, color: 'blue' }, { ...VALID, tags: ['a', 'a'] },
      { ...VALID, nickname: '一' }, { ...VALID, address: 'bad' }, { ...VALID, ok: 'false' }, { ...VALID, extra: true }]) {
      await assert.rejects(decide(card.id, 'accept', invalid), { statusCode: 400 });
    }
    assert.deepEqual(await decide(card.id, 'accept', VALID), { status: 200, json: { id: card.id, decision: 'accept' } });
    assert.deepEqual((await ask).structuredContent, { action: 'accept', content: VALID });
    assert.deepEqual(events.at(-1), { type: 'x_elicitation_done', id: card.id, decision: 'accept' });
    await assert.rejects(decide(card.id, 'accept', VALID), { statusCode: 404 });

    const urlCall = call('url');
    const url = await until(() => approvals.list()[0]);
    assert.equal(url.mode, 'url');
    assert.equal(url.host, 'example.test:8443');
    assert.equal(url.url, 'https://example.test:8443/check?q=1');
    assert.equal(url.schema, undefined);
    await decide(url.id, 'accept');
    assert.deepEqual((await urlCall).structuredContent, { action: 'accept' });
    assert.deepEqual((await call('url', { url: 'http://example.test' })).structuredContent, { action: 'decline' });
    assert.equal(approvals.list().length, 0);
    assert.ok(manager.logs(server.id).some(({ text }) => text.includes('仅接受 HTTPS')));

    const samplingCalls = [];
    ctx.mcpComplete = async (params) => {
      samplingCalls.push(params);
      return { text: '测试回答', stopReason: 'maxTokens' };
    };
    const sampleCall = call('sampling');
    const sample = await until(() => approvals.list()[0]);
    assert.equal(sample.type, 'x_sampling');
    assert.equal(sample.route, '本地模型');
    assert.equal(sample.systemPrompt, '测试用系统提示');
    assert.deepEqual(sample.messages.map((item) => item.content), [' 测试正文\n第二行 ', '[图片]\n[音频]']);
    assert.equal(sample.maxTokens, 9000);
    await assert.rejects(decide(sample.id, 'always'), { statusCode: 400 });
    await decide(sample.id, 'once');
    assert.deepEqual((await sampleCall).structuredContent, {
      role: 'assistant', content: { type: 'text', text: '测试回答' }, model: 'workbench', stopReason: 'maxTokens'
    });
    assert.equal(samplingCalls[0].maxTokens, 4096);
    assert.doesNotMatch(JSON.stringify(manager.logs(server.id)), /测试回答|测试正文|测试用系统提示/);

    assert.deepEqual((await call('roots')).structuredContent, { roots: [ROOT] });
    await manager.setWorkspace('');
    assert.deepEqual((await call('roots')).structuredContent, { roots: [] });
    assert.equal((await call('state')).structuredContent.rootsChanges, mode === 'legacy' ? 1 : 0);
  });
}

test('追问拒绝、取消、超时、停止回复；限制单次等待范围', { timeout: 8000 }, async (t) => {
  const { call, decide, approvals, events } = await setup(t, { hubOptions: { elicitationTimeoutMs: 250 } });
  for (const decision of ['decline', 'cancel', 'timeout']) {
    const answer = call('form');
    const card = await until(() => approvals.list()[0]);
    if (decision !== 'timeout') await decide(card.id, decision);
    assert.deepEqual((await answer).structuredContent, { action: decision === 'timeout' ? 'cancel' : decision });
    assert.equal(approvals.list().length, 0);
  }
  const stop = new AbortController();
  const answer = call('form', {}, { signal: stop.signal });
  const failed = assert.rejects(answer, { kind: 'cancelled' });
  const card = await until(() => approvals.list()[0]);
  stop.abort();
  await failed;
  assert.deepEqual(events.at(-1), { type: 'x_elicitation_done', id: card.id, decision: 'cancel' });
  assert.equal(approvals.list().length, 0);
  const stats = (await call('state')).structuredContent;
  assert.equal(stats.toolCalls.filter((tool) => tool === 'form').length, 7);
});

for (const transport of ['stdio', 'http']) {
  test(`${transport} 旧版：收到服务取消时关卡并不回包，收到网址完成通知时结束卡片`, { timeout: 8000 }, async (t) => {
    const { call, approvals, events, ctx } = await setup(t, { transport, mode: 'legacy' });
    const operation = call('cancel');
    const card = await until(() => approvals.list()[0]);
    assert.deepEqual((await operation).structuredContent, { cancelled: true });
    assert.deepEqual(events.at(-1), { type: 'x_elicitation_done', id: card.id, decision: 'cancel' });
    ctx.mcpComplete = () => assert.fail('没有用户批准');
    const sampling = call('cancel', { sampling: true });
    const samplingCard = await until(() => approvals.list()[0]);
    assert.deepEqual((await sampling).structuredContent, { cancelled: true });
    assert.deepEqual(events.at(-1), { type: 'x_sampling_done', id: samplingCard.id, decision: 'cancel' });
    assert.equal((await call('state')).structuredContent.cancelledReplies, 0);
    const url = call('url_complete');
    const urlCard = await until(() => approvals.list()[0]);
    assert.deepEqual((await url).structuredContent, { action: 'accept' });
    assert.deepEqual(events.at(-1), { type: 'x_elicitation_done', id: urlCard.id, decision: 'accept' });
    assert.equal((await call('form', {}, { ctx: undefined })).structuredContent.error.code, -32600);
  });

  test(`${transport} 旧版并发：追问卡使用正确的对话流`, { timeout: 8000 }, async (t) => {
    const { call, approvals, events, ctx, decide, manager, server } = await setup(t, { transport, mode: 'legacy' });
    await manager.ensure(server.id);
    const first = call('delayed_form');
    const newerEvents = [];
    const second = call('progress', {}, { ctx: { ...ctx, mcpSend: (event) => newerEvents.push(event) } });
    const card = await until(() => approvals.list()[0]);
    assert.equal(events.includes(card), transport === 'http');
    assert.equal(newerEvents.includes(card), transport === 'stdio');
    await decide(card.id, 'decline');
    assert.deepEqual((await first).structuredContent, { action: 'decline' });
    await second;
  });
}

test('新版多轮按原样回传状态，每轮只带本轮答案，最多重试十次', { timeout: 8000 }, async (t) => {
  const { call, approvals, decide } = await setup(t);
  const rounds = call('rounds');
  const card = await until(() => approvals.list()[0]);
  await decide(card.id, 'accept', VALID);
  assert.deepEqual((await rounds).structuredContent, { rounds: 2, roots: [ROOT] });
  await assert.rejects(call('forever'), /追问超过 10 轮/);
  const stats = (await call('state')).structuredContent;
  assert.equal(stats.toolCalls.filter((tool) => tool === 'forever').length, 11);
});

test('采样只能单次批准，拒绝或超时停止本次工具调用，路由门禁应用最新设置', { timeout: 8000 }, async (t) => {
  const { call, ctx, approvals, decide, store, server, allowRemote, events } = await setup(t, {
    hubOptions: { samplingTimeoutMs: 250 }
  });
  ctx.mcpComplete = () => assert.fail('未获批准不能生成');
  const denied = assert.rejects(call('sampling'), { code: -1 });
  const card = await until(() => approvals.list()[0]);
  await decide(card.id, 'deny');
  await denied;
  await assert.rejects(call('sampling'), { code: -1 });
  assert.equal(events.at(-1).decision, 'deny');
  await assert.rejects(call('sampling', { withTools: true }), { code: -32602, message: '不支持带工具的采样' });
  const remoteCtx = { ...ctx, route: 'remote' };
  await assert.rejects(call('sampling', {}, { ctx: remoteCtx }), /默认关闭/);
  allowRemote();
  await assert.rejects(call('sampling', {}, { ctx: remoteCtx }), /没有允许/);
  store.updateServer(server.id, { onRemote: true });
  const pending = assert.rejects(call('sampling', {}, { ctx: remoteCtx }), /没有允许/);
  const remoteCard = await until(() => approvals.list()[0]);
  assert.equal(remoteCard.route, '外部接口');
  store.updateServer(server.id, { onRemote: false });
  await decide(remoteCard.id, 'once');
  await pending;
  assert.equal(approvals.list().length, 0);
});

for (const mode of ['legacy', 'modern']) {
  test(`${mode} 用户 API 读取资源或展开提示模板时收到追问返回 400`, async (t) => {
    const { api, server, approvals } = await setup(t, { mode });
    const base = `/api/mcp/servers/${server.id}`;
    const error = { statusCode: 400, message: '这个操作需要追问，只能在对话里由模型调用时使用' };
    await assert.rejects(api('GET', `${base}/resource?uri=test%3A%2F%2Fexample`), error);
    await assert.rejects(api('POST', `${base}/prompts/get`, { name: 'ask' }), error);
    assert.equal(approvals.list().length, 0);
  });
}

for (const [transport, mode] of [['stdio', 'legacy'], ['http', 'legacy'], ['stdio', 'modern'], ['http', 'modern']]) {
  test(`${transport} ${mode}：工具变更去抖，资源变更和服务日志进入状态`, { timeout: 8000 }, async (t) => {
    const { call, manager, store, server, api } = await setup(t, { transport, mode });
    await manager.refresh(server.id);
    store.updateTool(server.id, 'form', { state: 'enabled', approval: 'always' });
    if (mode === 'modern') assert.equal((await call('state')).structuredContent.subscriptions, 1);
    const synced = once(manager, 'toolsSynced', { signal: AbortSignal.timeout(4000) });
    await call('change');
    assert.equal(store.getTool(server.id, 'form').state, 'enabled');
    if (mode === 'modern') await call('drop_subscription');
    await synced;
    assert.equal(store.getTool(server.id, 'form').state, 'changed');
    assert.equal(store.getTool(server.id, 'form').approval, 'ask');
    const stats = (await call('state')).structuredContent;
    assert.equal(stats.listCalls, 2);
    if (mode === 'modern') {
      await onceSubscription(call, 2);
    }
    assert.equal((await api('GET', '/api/mcp')).json.servers[0].status.contentVersion, 3);
    assert.ok(manager.logs(server.id).some(({ stream, text }) => stream === 'server:warning' && text === '测试日志'));
    await manager.stop(server.id);
    assert.equal(manager.status(server.id).state, 'stopped');
  });
}

for (const transport of ['http', 'stdio']) {
  test(`${transport} 进度重置调用空闲计时，限速和总时限独立生效`, { timeout: 8000 }, async (t) => {
    const { call, manager, server } = await setup(t, { transport, timeouts: { call: 300, callMax: 2000 } });
    const updates = [];
    assert.deepEqual((await call('progress', {}, { onProgress: (event) => updates.push(event) })).structuredContent, { done: true });
    assert.deepEqual(updates, [
      { progress: 1, total: 3, message: '步骤 1' }, { progress: 3, total: 3, message: '步骤 3' }
    ]);
    const client = await manager.ensure(server.id);
    client.timeouts.callMax = 240;
    await assert.rejects(client.callTool('hard_limit', {}, { timeoutMs: 180 }), { kind: 'timeout', message: 'MCP 调用达到总时限' });
  });
}

test('对话工具循环：采样走当前模型路由，进度使用同一张工具卡的编号', { timeout: 8000 }, async (t) => {
  const { manager, store, server, sessions, approvals, decide } = await setup(t);
  await manager.refresh(server.id);
  for (const name of ['sampling', 'progress']) store.updateTool(server.id, name, { state: 'enabled', approval: 'always' });
  const profile = { id: 'local', capabilities: { tools: true, contextLength: 65536 },
    thinking: { toggle: 'chat_template_kwargs', output: 'think-tags' } };
  const toolset = buildToolset({ config: { tools: {} }, store: sessions, route: 'direct', profile, mcp: manager });
  const remote = { model: 'test-local', baseUrl: 'http://127.0.0.1:1' };
  const payloads = [];
  const complete = async (target, body) => {
    assert.equal(target, remote);
    payloads.push(body);
    return { message: { content: '<think>内部思考</think>测试结果' }, finish_reason: 'stop' };
  };
  let round = 0;
  const openStream = async () => {
    const calls = ['sampling', 'progress'].map((name, index) => ({
      index, id: `c${index}`, function: { name: 'call_tool', arguments: JSON.stringify({ name: `mcp_fake_${name}`, arguments: {} }) }
    }));
    const choice = round++ === 0 ? { delta: { tool_calls: calls }, finish_reason: 'tool_calls' }
      : { delta: { content: '完成' }, finish_reason: 'stop' };
    return { ok: true, chunks: [{ choices: [choice] }] };
  };
  const web = http.createServer((req, res) => {
    void runToolLoop({ messages: [{ role: 'user', content: '测试' }] }, req, res, {
      toolset, profile, remote, approvals, complete, openStream
    });
  });
  t.after(() => web.closeAllConnections());
  t.after(() => new Promise((resolve) => web.close(resolve)));
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  const response = await fetch(`http://127.0.0.1:${web.address().port}/`);
  const body = response.text();
  const card = await until(() => approvals.list()[0]);
  await decide(card.id, 'once');
  const sse = (await body).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].stream, false);
  assert.deepEqual(payloads[0].chat_template_kwargs, { enable_thinking: false });
  assert.equal(payloads[0].tools, undefined);
  assert.deepEqual(sse.filter((event) => event.type === 'x_tool_progress').map((event) => event.toolCallId), ['c1', 'c1']);
  const results = sse.map((event) => event.content_block).filter((block) => block?.type === 'tool_result');
  assert.equal(results[1].tool_use_id, 'c1');
  assert.match(results[0].content, /测试结果/);
  assert.doesNotMatch(results[0].content, /内部思考|<think>/);
  const logged = JSON.stringify(sessions.recentToolCalls());
  assert.match(logged, /MCP 采样工具结果/);
  assert.doesNotMatch(logged, /测试结果|内部思考|测试用系统提示/);
});

async function onceSubscription(call, count) {
  const deadline = performance.now() + 4000;
  while ((await call('state')).structuredContent.subscriptions < count) {
    if (performance.now() >= deadline) assert.fail('没有重新订阅');
    await delay(25);
  }
}

test('HTTP 新版订阅随闲置连接关闭', { timeout: 8000 }, async (t) => {
  const { fake, manager, server } = await setup(t, { transport: 'http', idleMs: 250 });
  await manager.ensure(server.id);
  await until(() => fake.openSubscriptions === 1);
  await until(() => manager.status(server.id).state === 'stopped' && fake.openSubscriptions === 0);
});
