// Only ephemeral 127.0.0.1 endpoints and a simulated model manager. No GPU, user settings or model files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { loadProfiles } from '../profiles.mjs';
import { serveSupervisor } from '../supervisor.mjs';

const profiles = loadProfiles(resolve(import.meta.dirname, '../profiles'));
const plan = (n = 1, worker = 'M1') => ({
  worker, why: '按当前任务类型与工具声明选择，尚无充分样本',
  steps: Array.from({ length: n }, (_, i) => ({ task: '任务 ' + (i + 1), check: '列出推导和结论' }))
});
const accept = { decision: 'accept', message: 'fake content verified' };
const revise = { decision: 'revise', step: 1, instruction: '重新计算并检查', message: '前提有误' };
const verify = (quote = '42', step = 1) => ({ verdict: 'pass', step, quote, reason: '独立计算的结果相同' });
const answer = (content, reason = 'stop') => ({
  choices: [{ finish_reason: reason, message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) } }],
  usage: { prompt_tokens: 21, completion_tokens: 7 }
});
function readCall(id = 1, name = 'read_material', args = { id }) {
  const call = { id: 'req' + id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
  return { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }] };
}
function json(res, code, value, headers = {}) {
  res.writeHead(code, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
}

async function fixture(t, { idle = false } = {}) {
  const primary = resolve('mock', 'Qwen4-PRIVATE-local-name.gguf');
  const secondary = resolve('mock', 'other-model.gguf');
  const stopped = () => ({ state: 'stopped', ownedByUs: false, params: null, pid: null });
  const running = (model, pid = 117) => ({ state: 'running', ownedByUs: true, params: { model, ctx: 8192 }, pid, startedAt: 'test' });
  const f = {
    calls: [], queue: [], status: idle ? stopped() : running(primary), start: [], stop: [], active: 0, primary, secondary,
    manager: {
      status: () => f.status, startConfigError: () => null, refreshExternal: async () => {},
      start: async ({ model }) => { f.start.push(model); f.status = running(model); return f.status; },
      stop: async () => { f.stop.push(f.status.pid); f.status = stopped(); return f.status; }
    }
  };
  const server = createServer(async (req, res) => {
    try {
      const bytes = [];
      for await (const part of req) bytes.push(part);
      const body = bytes.length ? JSON.parse(Buffer.concat(bytes).toString()) : {};
      if (req.url === '/api/supervisor') {
        return await serveSupervisor(req, res, body, {
          config: f.config, manager: f.manager, closing: () => false, profiles, sendJson: json,
          inventory: async () => [{ path: primary }, { path: secondary }],
          activity: () => { f.active++; return () => { f.active--; }; }
        });
      }
      const role = req.url === '/cloud/v1/chat/completions' ? 'cloud'
        : req.url === '/v1/chat/completions' ? 'local' : 'unexpected';
      f.calls.push({ role, body, auth: req.headers.authorization });
      const value = f.queue.shift();
      if (typeof value === 'function') return await value(req, res);
      if (!value) return json(res, 500, { error: 'unplanned call' });
      return json(res, 200, value.choices ? value : answer(value));
    } catch (err) {
      if (!res.destroyed) json(res, 500, { error: String(err) });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  f.config = {
    route: 'direct', llama: { host: '127.0.0.1', port, ctx: 16384 }, llamaApiKey: 'fixture-local',
    remote: { configured: true, host: '127.0.0.1', baseUrl: origin + '/cloud/v1', model: 'mock-planner', apiKey: 'fixture-cloud' }
  };
  f.path = origin + '/api/supervisor';
  f.info = async () => (await fetch(f.path)).json();
  f.target = await f.info();
  f.job = { confirmed: true, goal: '请做一个公开的算术题', target: f.target.target, share: false, materials: [],
    calls: 2, cap: 1024, worker: 'auto', launch: idle, rule: 'auto', expected: '' };
  f.post = (patch = {}, signal, header = '1') => fetch(f.path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-inkfall-supervisor': header },
    body: JSON.stringify({ ...f.job, ...patch }), signal
  });
  f.run = async (patch = {}) => {
    const response = await f.post(patch);
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    return raw.trim().split('\n').map(s => JSON.parse(s));
  };
  f.cloud = () => f.calls.filter(c => c.role === 'cloud').map(c => c.body);
  return f;
}

test('主管规划、自动选人、临时启停、另开上下文复核，普通对话配置不变', async t => {
  const f = await fixture(t, { idle: true });
  assert.equal(f.target.ready, true);
  assert.equal(f.target.rules.length, 5);
  assert.equal(f.target.members.length, 2);
  assert.doesNotMatch(JSON.stringify(f.target), /fixture-cloud|fixture-local|mock[/\\]/);
  f.queue.push(plan(1, 'M2'), '42', verify(), accept);
  const events = await f.run();
  assert.equal(events.at(-1).type, 'done');
  assert.deepEqual(f.start, [f.secondary]);
  assert.deepEqual(f.stop, [117]);
  assert.deepEqual(f.calls.map(c => c.role), ['cloud', 'local', 'local', 'cloud']);
  for (const { role, body, auth } of f.calls) {
    assert.equal(auth, 'Bearer fixture-' + role);
    assert.equal(body.stream, false);
    assert.equal(body.messages[0].content.includes('你是 Inkfall 云端主管'), role === 'cloud');
  }
  assert.match(f.calls[2].body.messages[0].content, /复核员/);
  assert.equal(f.calls[2].body.tools, undefined);
  assert.doesNotMatch(JSON.stringify(f.cloud()), /PRIVATE|other-model|fixture-|\.gguf|42/);
  assert.doesNotMatch(JSON.stringify(events), /fake content verified/);
  assert.equal(f.config.route, 'direct');
  assert.equal(f.active, 0);
  assert.equal((await f.info()).members[1].text.accepted, 1);
  assert.deepEqual(events.filter(e => e.type === 'usage').at(-1).usage.cloud,
    { calls: 2, reported: 2, input: 42, output: 14 });
});

test('公开摘录需逐字证据，返工时重跑依赖步骤，保留用户已启动的模型', async t => {
  const f = await fixture(t);
  const initial = '错'.repeat(481) + 'HIDDEN-END';
  f.queue.push(plan(2), initial, 'wrong', { verdict: 'fail', step: 1, reason: '初步计算不符' }, revise,
    'corrected', '42', verify('42', 2), { ...accept, evidence: '42' });
  const events = await f.run({ share: true, calls: 3 });
  assert.equal(events.at(-1).type, 'done');
  assert.deepEqual(events.filter(e => e.type === 'result').map(e => e.step), [1, 2, 1, 2]);
  assert.match(JSON.stringify(f.calls[5].body), /重新计算并检查/);
  assert.doesNotMatch(JSON.stringify(f.calls[6].body), /wrong/);
  assert.equal(f.cloud().length, 3);
  const first = JSON.parse(f.cloud()[1].messages[1].content);
  assert.equal(first.statuses[0].excerpt.length, 480);
  assert.equal(first.statuses[0].truncated, true);
  assert.doesNotMatch(JSON.stringify(f.cloud()), /HIDDEN-END|初步计算不符/);
  assert.deepEqual(f.stop, []);
  assert.equal((await f.info()).members[0].text.reworked, 1);
});

test('资料只在本机读取，文件内容、思考与本地复核均不出站', async t => {
  const f = await fixture(t);
  f.queue.push(plan(), readCall(), '<think>LOCAL_THOUGHT</think>LOCAL_ANSWER', verify('LOCAL_ANSWER'), accept);
  const events = await f.run({ materials: ['PRIVATE_DOCUMENT_12345'] });
  assert.equal(events.at(-1).type, 'done');
  assert.equal(f.calls[1].body.tools[0].function.name, 'read_material');
  assert.equal(f.calls[1].body.tools.length, 1);
  assert.match(JSON.stringify(f.calls[2].body), /PRIVATE_DOCUMENT/);
  assert.doesNotMatch(JSON.stringify(f.cloud()), /PRIVATE|LOCAL_|gguf|fixture-local|read_material/);
  assert.doesNotMatch(JSON.stringify(events), /LOCAL_THOUGHT/);
  const info = await f.info();
  assert.equal(info.members[0].docs.accepted, 1);
  assert.equal(info.members[0].text.runs, 0);
});

test('不确认、混入会话、越权指定路径、外发材料、预算越界均在调用前拒绝', async t => {
  const f = await fixture(t, { idle: true });
  for (const patch of [
    { confirmed: false }, { materials: ['private'], share: true }, { history: ['private'] }, { target: 'stale' },
    { worker: 'D:/other.gguf' }, { worker: 'M2', materials: ['text'] }, { goal: 'password = abc' },
    { goal: 'read D:\\work\\docs' }, { launch: false }, { calls: 4 }, { cap: 999999 },
    { expected: 'private' }, { rule: 'exec' }, { materials: ['大'.repeat(7000)] }
  ]) {
    const denied = await f.post(patch);
    assert.equal(denied.status, 400);
    await denied.text();
  }
  assert.equal((await f.post({}, undefined, '')).status, 403);
  assert.equal(f.calls.length, 0);
  assert.equal(f.start.length, 0);
});

test('手动指定限制云端名单，主管越权选模型时不得启动', async t => {
  const f = await fixture(t, { idle: true });
  f.queue.push(plan(1, 'M2'));
  const events = await f.run({ worker: 'M1' });
  assert.equal(events.at(-1).type, 'error');
  assert.match(events.at(-1).text, /未授权/);
  assert.deepEqual(JSON.parse(f.cloud()[0].messages[1].content).workers.map(m => m.id), ['M1']);
  assert.deepEqual(f.start, []);
  assert.equal(f.calls.length, 1);
});

test('硬性验收失败阻止主管误判，标准答案不放入提示词', async t => {
  const f = await fixture(t);
  for (const rule of ['exact', 'contains', 'json']) {
    f.queue.push(plan(), 'wrong answer', accept);
    const e = await f.run({ rule, expected: rule === 'json' ? '' : 'LOCAL_ANSWER_KEY' });
    assert.equal(e.at(-1).type, 'error');
    assert.match(e.at(-1).text, /核验未通过/);
  }
  assert.doesNotMatch(JSON.stringify(f.calls), /LOCAL_ANSWER_KEY/);
  assert.equal((await f.info()).members[0].text.failed, 3);
});

test('本地无证据或云端捏造引文均不能通过，未测正确性不能计作成绩', async t => {
  const f = await fixture(t);
  f.queue.push(plan(), '42', verify('not in result'), accept);
  const bad = await f.run();
  assert.equal(bad.find(e => e.type === 'verification').verdict, 'unknown');
  assert.equal(bad.at(-1).type, 'error');
  f.queue.push(plan(), '42', verify(), { ...accept, evidence: 'wrong' });
  const other = await f.run({ share: true });
  assert.match(other.at(-1).text, /证据/);
  assert.equal((await f.info()).members[0].text.accepted, 0);
});

test('本地命令、额外参数、重复读取、未阅读、截断和过早放弃均被拒绝', async t => {
  const f = await fixture(t);
  for (const item of [
    [readCall(1, 'run_command')], [readCall(1, 'read_material', { id: 1, path: 'unknown' })],
    [readCall(), readCall()], [readCall(2)], ['unverified'], [answer('42', 'length')], ['BLOCKED: no evidence']
  ]) {
    f.queue.push(plan(), ...item, accept);
    const e = await f.run({ materials: ['local only'] });
    assert.equal(e.at(-1).type, 'error');
    assert.equal(e.find(row => row.type === 'result').ok, false);
    assert.equal(f.queue.length, 0);
  }
  assert.doesNotMatch(JSON.stringify(f.cloud()), /local only|no evidence|run_command/);
});

test('两次调用不能要求返工，三次预算也不能循环返工', async t => {
  const f = await fixture(t);
  f.queue.push(plan(), '42', verify(), revise);
  assert.equal((await f.run()).at(-1).type, 'error');
  assert.equal(f.cloud().length, 2);
  f.queue.push(plan(), '42', verify(), revise, '42', verify(), revise);
  assert.equal((await f.run({ calls: 3 })).at(-1).type, 'error');
  assert.equal(f.cloud().length, 5);
  assert.equal(f.active, 0);
});

test('本地路径拦截、HTTP 重定向、模型切换与错误详情不出站', async t => {
  const f = await fixture(t);
  f.queue.push(plan(), 'D:\\PRIVATE\\42', verify());
  assert.match((await f.run({ share: true })).at(-1).text, /阻止发送/);
  assert.equal(f.cloud().length, 1);
  f.queue.push((_req, res) => json(res, 307, {}, { location: '/untrusted' }));
  assert.equal((await f.run()).at(-1).type, 'error');
  assert.equal(f.calls.some(c => c.role === 'unexpected'), false);
  f.queue.push((_req, res) => json(res, 502, { error: 'token-secret' }));
  assert.doesNotMatch(JSON.stringify(await f.run()), /token-secret/);
  f.queue.push((_req, res) => { f.status = { ...f.status, pid: 223 }; json(res, 200, answer(plan())); });
  assert.equal((await f.run()).at(-1).type, 'error');
  assert.equal((await f.post()).status, 400);
  assert.equal(f.stop.length, 0);
});

test('冲突、取消和进程更换均不影响其他模型', { timeout: 6000 }, async t => {
  const f = await fixture(t, { idle: true });
  const entered = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  f.queue.push(plan(), (_req, res) => { res.once('close', aborted.resolve); entered.resolve(); });
  const controller = new AbortController();
  const response = await f.post({}, controller.signal);
  const consume = response.text().catch(() => '');
  await entered.promise;
  assert.equal((await f.post()).status, 409);
  f.status = { ...f.status, pid: 224 };
  controller.abort();
  await consume;
  await aborted.promise;
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.stop, []);
  assert.equal((await f.info()).busy, false);
});

test('模型未就绪、外部服务和主管配置漂移不允许抢占', async t => {
  const f = await fixture(t, { idle: true });
  f.config.remote = { ...f.config.remote, model: 'another' };
  assert.equal((await f.post()).status, 400);
  f.status = { state: 'external', ownedByUs: false };
  assert.equal((await f.info()).ready, false);
  f.status = { state: 'starting', ownedByUs: true, params: { model: f.primary } };
  assert.equal((await f.info()).ready, false);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.start, []);
});

test('完整公开成果需单次同意，超过 6000 字后不外发，不准从资料模式绕过', async t => {
  const f = await fixture(t);
  for (const patch of [{ full: true }, { share: true, full: true, materials: ['local'] }]) {
    assert.equal((await f.post(patch)).status, 400);
  }
  const complete = '计'.repeat(800) + '公开结论 42';
  f.queue.push(plan(), complete, verify(), { ...accept, evidence: '公开结论 42' });
  const ok = await f.run({ share: true, full: true });
  assert.match(ok.at(-1).text, /全文/);
  const review = JSON.parse(f.cloud()[1].messages[1].content);
  assert.equal(review.scope, 'full');
  assert.equal(review.statuses[0].excerpt, complete);
  assert.equal(review.statuses[0].truncated, false);
  f.queue.push(plan(), '42' + '超'.repeat(6000), verify());
  const blocked = await f.run({ share: true, full: true });
  assert.match(blocked.at(-1).text, /6000/);
  assert.equal(f.cloud().length, 3);
  const scores = (await f.info()).members[0].text;
  assert.equal(scores.delivered, 2);
  assert.equal(scores.accepted, 1);
  assert.equal(scores.unknown, 1);
});

test('执行前发现外部服务占用、启动报错、坏计划都不误发本地请求', async t => {
  const f = await fixture(t, { idle: true });
  f.queue.push('invalid planner response');
  assert.equal((await f.run()).at(-1).type, 'error');
  f.manager.start = async () => { throw new Error('SECRET_ENGINE_LOG'); };
  f.queue.push(plan());
  const broken = await f.run();
  assert.match(broken.at(-1).text, /启动失败/);
  assert.doesNotMatch(JSON.stringify(broken), /SECRET_ENGINE_LOG/);
  f.manager.refreshExternal = async () => { f.status = { state: 'external', ownedByUs: false }; };
  f.queue.push(plan());
  assert.equal((await f.run()).at(-1).type, 'error');
  assert.ok(f.calls.every(c => c.role === 'cloud'));
  assert.equal(f.active, 0);
});

test('启动阶段取消任务时，及时停止本次启动，不产生后续推理', { timeout: 6000 }, async t => {
  const f = await fixture(t, { idle: true });
  const starting = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  f.manager.start = async ({ model }) => {
    f.status = { state: 'starting', ownedByUs: true, params: { model } };
    starting.resolve();
    return pending.promise;
  };
  f.manager.stop = async () => {
    f.status = { state: 'stopped', ownedByUs: false };
    pending.reject(new Error('cancel'));
    cancelled.resolve();
  };
  f.queue.push(plan());
  const controller = new AbortController();
  const response = await f.post({}, controller.signal);
  const consume = response.text().catch(() => '');
  await starting.promise;
  controller.abort();
  await consume;
  await cancelled.promise;
  assert.equal(f.calls.length, 1);
  assert.equal((await f.info()).busy, false);
});

test('真实面板客户端接通本机 HTTP 服务，自动选派、修正、比对、回收并向下次规划提供成绩', async t => {
  const { getSupervisor, startSupervisor, initialRun, updateRun } = await import('../../web/src/services/supervisor.ts');
  const f = await fixture(t, { idle: true });
  const direct = globalThis.fetch.bind(globalThis);
  // Node has no page origin; only resolve the panel's relative URL. All requests use real local HTTP.
  t.mock.method(globalThis, 'fetch', (url, init) => {
    const absolute = url === '/api/supervisor' ? f.path : String(url);
    assert.equal(new URL(absolute).origin, new URL(f.path).origin);
    return direct(absolute, init);
  });
  const signal = new AbortController().signal;
  const info = await getSupervisor(signal);
  let state = initialRun();
  f.queue.push(plan(), '41', revise, '42', verify(), { ...accept, evidence: '42' });
  await startSupervisor({
    ...f.job, target: info.target, share: true, full: true, calls: 3, rule: 'exact', expected: '42'
  }, signal, event => { state = updateRun(state, event); });
  assert.equal(state.state, 'done');
  assert.equal(state.results[0].text, '42');
  assert.equal(state.usage.cloud.calls, 3);
  assert.equal(state.usage.local.calls, 3);
  assert.equal(state.notes.some(s => s.includes('返工') || s.includes('重新执行')), true);
  assert.deepEqual(f.stop, [117]);
  const next = await getSupervisor(signal);
  assert.equal(next.members[0].text.reworked, 1);
  f.queue.push({ stop: 'example' });
  await f.run({ target: next.target });
  const workers = JSON.parse(f.cloud().at(-1).messages[1].content).workers;
  assert.equal(workers[0].history.accepted, 1);
  assert.equal(workers[1].history.runs, 0);
  assert.doesNotMatch(JSON.stringify(workers), /PRIVATE|gguf|42|41|example/);
});

// Exercises only synthetic loopback calls through the same HTTP handler as the side branch.
test('合并验收 01 · 早期步骤的引文不能替代最终成果', async t => {
  const f = await fixture(t);
  f.queue.push(plan(2), '42', '41', verify('42', 1), accept);
  const e = await f.run();
  assert.equal(e.at(-1).type, 'error');
  assert.equal(e.find(x => x.type === 'verification')?.verdict, 'unknown');
  assert.equal((await f.info()).members[0].text.accepted, 0);
});
test('合并验收 02 · 路径跨越摘要末尾时不发送部分片段', async t => {
  const f = await fixture(t);
  const line = '42' + '行'.repeat(476) + 'D:\\mock\\only';
  f.queue.push(plan(), line, verify(), { ...accept, evidence: '42' });
  const e = await f.run({ share: true });
  assert.equal(f.cloud().length, 1);
  assert.equal(e.at(-1).type, 'error');
  assert.match(e.at(-1).text, /阻止发送/);
});
for (const [no, localStep, remoteStep] of [['03', 1, 2], ['04', 2, 1]]) {
  test('合并验收 ' + no + ' · 返工只向指定步骤传递各自的反馈和旧答案', async t => {
    const f = await fixture(t);
    f.queue.push(plan(2), 'old-one', 'old-two', { verdict: 'fail', step: localStep, reason: 'LOCAL_NOTE' },
      { ...revise, step: remoteStep, instruction: 'CLOUD_NOTE' }, 'new-one', '42', verify('42', 2), accept);
    const e = await f.run({ calls: 3 });
    assert.equal(e.at(-1).type, 'done');
    const retry = f.calls.filter(x => x.role === 'local')
      .map(x => JSON.parse(x.body.messages.at(-1).content)).filter(x => x.currentStep).slice(-2);
    assert.deepEqual(retry.map(x => x.currentStep), [1, 2]);
    for (const a of retry) {
      assert.equal(a.instruction.includes('LOCAL_NOTE'), a.currentStep === localStep);
      assert.equal(a.instruction.includes('CLOUD_NOTE'), a.currentStep === remoteStep);
      assert.equal(a.previousAttempt, a.currentStep === 1 ? 'old-one' : 'old-two');
    }
    assert.deepEqual(retry[1].previous, ['new-one']);
    assert.doesNotMatch(JSON.stringify(f.cloud()), /LOCAL_NOTE|old-one|old-two|new-one/);
    assert.equal(f.cloud().length, 3);
  });
}
test('合并验收 05 · 未释放模型不得记为验收成功', async t => {
  const f = await fixture(t, { idle: true });
  f.manager.stop = async () => { throw Error('local release rejected'); };
  f.queue.push(plan(), '42', verify(), accept);
  const e = await f.run();
  assert.equal(e.at(-1).type, 'error');
  assert.match(e.at(-1).text, /未能释放/);
  const stats = (await f.info()).members[0].text;
  assert.deepEqual([stats.runs, stats.delivered, stats.accepted, stats.unknown], [1, 1, 0, 1]);
});
test('合并验收 06 · 启动期同一路径的替代实例不归本轮管理', {timeout: 5000}, async t => {
  const { workerLease } = await import('../supervisor-team.mjs');
  const f = await fixture(t, { idle: true });
  const { discover, getTeam } = await import('../supervisor-team.mjs');
  const deps = { config: f.config, manager: f.manager, inventory: async () => [{path: f.primary}], closing: () => false, profiles };
  const info = await discover(deps);
  const team = getTeam(deps, { ...f.job, target: info.target });
  const ctl = new AbortController();
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  f.manager.start = async ({ model }) => {
    f.status = {state: 'starting', ownedByUs: true, params: {model}, pid: 117, startedAt: 'one'};
    entered.resolve();
    return pending.promise;
  };
  const lease = workerLease(deps, team, ctl.signal, () => {});
  const starting = lease.acquire(team.members[0]);
  await entered.promise;
  f.status = {...f.status, pid: 887, startedAt: 'replacement'};
  ctl.abort();
  pending.reject(Error('original instance closed'));
  await assert.rejects(starting);
  await lease.release();
  assert.deepEqual(f.stop, []);
  assert.equal(f.status.pid, 887);
});
test('合并验收 07 · 返工中途受阻不保留旧的末步结果', async t => {
  const f = await fixture(t);
  f.queue.push(plan(2), 'scratch', 'STALE_FINAL', {verdict: 'fail', step: 1, reason: 'first step'}, revise,
    'BLOCKED: no data', accept);
  const e = await f.run({calls: 3, share: true, full: true});
  assert.equal(e.at(-1).type, 'error');
  const last = JSON.parse(f.cloud().at(-1).messages[1].content);
  assert.deepEqual(last.statuses, [{step: 1, ok: false}]);
  assert.doesNotMatch(JSON.stringify(last), /STALE_FINAL/);
});
test('合并验收 08 · 状态模式可保留本机路径且不外发', async t => {
  const f = await fixture(t);
  f.queue.push(plan(), '42 D:\\mock\\note', verify(), accept);
  const e = await f.run();
  assert.equal(e.at(-1).type, 'done');
  assert.doesNotMatch(JSON.stringify(f.cloud()), /D:|note/);
  assert.equal(f.cloud().length, 2);
});
