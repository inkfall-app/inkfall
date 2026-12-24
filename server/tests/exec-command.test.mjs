import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { rejectForeignRequest } from '../guard.mjs';
import { ApprovalHub } from '../mcp/approvals.mjs';
import { toChatCompletions } from '../remote.mjs';
import { ChatModeGate } from '../tools/chat-mode.mjs';
import { importWorkspace, validateCommand } from '../tools/exec-command.mjs';
import { describeApproval, ExecFiles } from '../tools/exec-files.mjs';
import { ExecGrants, execGrantPolicy, handleExecReleaseApi } from '../tools/exec-grants.mjs';
import { digest } from '../tools/exec-paths.mjs';
import { handleExecEnvApi, workspaceEnvKey } from '../tools/exec-packages.mjs';
import { DEFAULT_IMPORT_EXCLUDE, ExecWsl, OUTPUT_BYTES } from '../tools/exec-wsl.mjs';
import { filterToolHistory } from '../tools/history.mjs';
import { runToolLoop } from '../tools/loop.mjs';
import { buildToolset, executeTool, recallTool } from '../tools/registry.mjs';
import { createUntrustedBoundary } from '../tools/untrusted.mjs';

const PROFILE = {
  capabilities: { tools: true, contextLength: 8192 }, thinking: { toggle: 'none', output: 'native' },
  request: { maxTokensDefault: 256 }, systemPreamble: '', sampling: {}
};
const SESSION = 'exec-command-test';
const REMOTE = { baseUrl: 'https://example.test/v1', host: 'example.test', model: 'remote-model', configured: true };
const WSL = { distro: 'Ubuntu-24.04', wslExe: 'C:\\Windows\\System32\\wsl.exe' };
const ARGS = { program: 'printf', args: ['%h', '$HOME', ';', 'two words', '"', '*', '\\', '中文', ''] };
const output = (extras = {}) => ({ status: 'exited', exitCode: 0, elapsedMs: 10, stdout: '', stderr: '', ...extras });
const b64 = (value) => Buffer.from(value).toString('base64');
const change = (path, content) => ({ path, data: b64(content) });

function fakeWsl(memory, wslStderr) {
  const requests = [];
  const events = new EventEmitter();
  const killed = [];
  let respond = (header) => output({ elapsedMs: Math.min(10, header.command.timeoutMs) });
  let checks = 'ok';
  let packageProblem;
  const startProcess = (exe, argv, options) => {
    assert.equal(exe, WSL.wslExe);
    assert.deepEqual(argv.slice(0, 7), ['-d', WSL.distro, '-u', 'root', '--exec', '/usr/bin/python3', '-I']);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.ok(Object.keys(options.env).every((key) => /^(systemroot|windir|systemdrive|userprofile|localappdata|temp|tmp)$/i.test(key)));
    const child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    let input = Buffer.alloc(0);
    let header;
    let offset;
    const send = (result) => {
      child.stdout.end(JSON.stringify(result));
      child.stderr.end(wslStderr);
      setImmediate(() => child.emit('close', 0));
    };
    child.kill = () => {
      killed.push(header?.id);
      child.stdout.destroy();
      child.stderr.destroy();
      setImmediate(() => child.emit('close', null));
    };
    child.stdin.on('data', (chunk) => {
      input = Buffer.concat([input, chunk]);
      if (header || input.length < 4) return;
      const endSource = 4 + input.readUInt32BE();
      if (input.length < endSource + 4) return;
      offset = endSource + 4 + input.readUInt32BE(endSource);
      if (input.length < offset) return;
      header = JSON.parse(input.subarray(endSource + 4, offset));
      if (header.files) {
        child.stdout.write('RE');
        child.stdout.write('ADY\n');
      }
    });
    child.stdin.on('finish', () => {
      requests.push(header);
      if (header.action === 'cleanup') return send({ cleaned: true });
      if (header.action === 'resolve') return send({ program: '/usr/bin/' + header.program });
      if (header.action === 'env') return send({ exists: true, sizeBytes: 8192, overLimit: false });
      if (header.action === 'clear-env') return send({ exists: false, sizeBytes: 0, overLimit: false });
      const files = new Map();
      assert.equal(input[offset++], 1);
      for (const { path, size, hash } of header.files) {
        const bytes = input.subarray(offset, offset += size);
        assert.equal(digest(bytes), hash);
        files.set(path, bytes);
      }
      assert.equal(offset, input.length);
      if (header.action === 'probe') return send(output({ checks, packageProblem, packageTools: { venv: true, pip: true, npm: false } }));
      events.emit('run', header);
      Promise.resolve(respond(header, files)).then((result) => { if (result) send(result); });
    });
    return child;
  };
  return { requests, killed, events, wsl: new ExecWsl({ ...WSL, ...memory }, { startProcess }),
    reply: (fn) => { respond = fn; }, probeResult: (value, problem) => { checks = value; packageProblem = problem; },
    runs: () => requests.filter(({ action }) => action === 'run') };
}

async function fixture(t, { timeoutMs = 1000, detect = true, memory, cloud = false, autoOffline = false } = {}) {
  const worktree = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
  const temporary = mkdtempSync(join(worktree, 'wb-command-test-'));
  const root = join(temporary, 'workspace');
  const dataDir = join(root, 'internal-data');
  mkdirSync(dataDir, { recursive: true });
  const files = new ExecFiles({ dataDir });
  assert.ok(files.journal);
  const fake = fakeWsl(memory);
  const config = { route: 'direct', tools: { workspace: root, execCommand: true, execLocal: true, web: true,
    ...(autoOffline ? { execAutoOffline: true } : {}) } };
  if (cloud) {
    Object.assign(config, { route: 'remote', remote: REMOTE });
    Object.assign(config.tools, { execOnRemote: true, filesOnRemote: true });
  }
  const hub = new ApprovalHub({ timeoutMs });
  const mode = new ChatModeGate(hub);
  const logs = [];
  t.after(async () => {
    files.revoke();
    await fake.wsl.dispose();
    files.journal.close();
    rmSync(temporary, { recursive: true, force: true });
  });
  if (detect) assert.equal((await fake.wsl.probe()).available, true);

  function turn(options = {}) {
    const modeTurn = mode.begin();
    modeTurn.bind(SESSION, options.readOnly, options.execRemote ?? config.route === 'remote');
    const controller = new AbortController();
    const events = new EventEmitter();
    const tools = buildToolset({
      profile: PROFILE, config, sessionId: SESSION, route: config.route, getRoute: () => config.route,
      modeSignal: modeTurn.signal, remoteExecSignal: modeTurn.remoteExecSignal, execFiles: files, execWsl: fake.wsl,
      store: { logToolCall: (item) => logs.push(item) }, ...options
    });
    const { route, outbound } = tools.ctx;
    const scope = outbound ? AbortSignal.any([files.scope.signal, modeTurn.remoteExecSignal]) : files.scope.signal;
    const binding = files.beginTurn(SESSION, root, route, scope, outbound, tools.ctx.execLimits);
    Object.assign(tools.ctx, {
      execTurn: binding, signal: controller.signal,
      mcpSend: (event) => { if (event.type === 'x_approval') events.emit('card', event); },
      approve: (info, signal) => hub.request(info, {
        signal, sessionId: SESSION, send: (event) => { if (event?.type === 'x_approval') events.emit('card', event); }
      })
    });
    const finish = () => { binding?.dispose(); modeTurn.dispose(); };
    t.after(finish);
    const call = (args = ARGS, name = 'run_command') => executeTool(tools, name, JSON.stringify(args));
    const card = () => once(events, 'card').then(([event]) => event);
    return {
      tools, binding, controller, finish, call, card,
      async prepare(args = ARGS) {
        const pending = card();
        const result = call(args);
        const event = await Promise.race([pending, result]);
        assert.equal(event.type, 'x_approval', JSON.stringify(event));
        return { event, result };
      },
      async allow(args = ARGS) {
        const { event, result } = await this.prepare(args);
        assert.equal(hub.decide(event.id, 'once'), true);
        return result;
      }
    };
  }
  return {
    ...fake, root, files, config, hub, mode, logs, turn,
    put: (path, bytes) => writeFileSync(join(root, path), bytes),
    read: (path) => readFileSync(join(root, path), 'utf8'),
    exists: (path) => existsSync(join(root, path))
  };
}

test('命令导回拒绝含当前会话编号的文件，不发起导回审批', async (t) => {
  const f = await fixture(t);
  const boundary = createUntrustedBoundary(SESSION);
  const id = /#([a-f0-9]{12})/u.exec(boundary.instruction)[1];
  f.reply(() => output({ changes: [change('nonce.txt', id)] }));
  const turn = f.turn({ extraCtx: { boundary } });
  const result = await turn.allow();
  assert.match(result.notes.join('\n'), /导回内容含有当前外部资料编号/u);
  assert.equal(f.exists('nonce.txt'), false);
});

test('command session grants match the exact resolved program, keep memory and blacklist gates, and journal imports separately', async (t) => {
  const f = await fixture(t, { cloud: true });
  mkdirSync(join(f.root, 'notes', 'sub'), { recursive: true });
  mkdirSync(join(f.root, 'notes2'));
  let turn = f.turn();
  const command = await turn.prepare({ program: 'python3', args: ['--version'] });
  assert.deepEqual(command.event.sessionGrant, { kind: 'program', values: ['/usr/bin/python3'], packages: false });
  assert.equal(f.hub.decide(command.event.id, 'allow_session'), true);
  assert.equal((await command.result).isError, false);

  turn = f.turn();
  const auto = turn.card();
  const next = turn.call({ program: 'python3', cwd: 'notes/sub', args: ['-V'] });
  const automatic = await auto;
  assert.equal(automatic.autoApproved, true);
  assert.deepEqual(automatic.command.args, ['-V']);
  assert.equal((await next).isError, false);
  const increased = await turn.prepare({ program: 'python3', memory_mb: f.wsl.memoryDefaultMb + 1 });
  assert.equal(increased.event.autoApproved, undefined);
  assert.equal(f.hub.decide(increased.event.id, 'deny'), true);
  assert.match((await increased.result).content, /用户拒绝/);

  turn = f.turn();
  const similar = await turn.prepare({ program: 'python3.11' });
  assert.equal(similar.event.autoApproved, undefined);
  assert.equal(f.hub.decide(similar.event.id, 'deny'), true);
  await similar.result;
  assert.match((await turn.call({ program: 'sudo' })).content, /禁止直接调用/);
  assert.equal(f.hub.list().length, 0);

  turn = f.turn();
  f.reply(() => output({ changes: [change('notes/a.txt', 'a'), change('notes/b.txt', 'b')] }));
  const firstCard = turn.card();
  const importing = turn.call({ program: 'python3' });
  assert.equal((await firstCard).autoApproved, true);
  const firstImport = await turn.card();
  assert.equal(firstImport.autoApproved, undefined);
  assert.deepEqual(firstImport.sessionGrant, { kind: 'directory', values: ['notes'] });
  assert.equal(f.hub.decide(firstImport.id, 'allow_session'), true);
  assert.equal((await importing).isError, false);
  assert.equal(f.read('notes/a.txt'), 'a');

  turn = f.turn();
  const collect = async (changes, directories) => {
    f.reply(() => output({ changes, directories }));
    const card = turn.card();
    const result = turn.call({ program: 'python3' });
    assert.equal((await card).autoApproved, true);
    return { result, approval: await turn.card() };
  };
  const covered = await collect([change('notes/new/sub/c.txt', 'c'), change('notes/a.txt', 'updated')], ['notes/new', 'notes/new/sub']);
  assert.equal(covered.approval.autoApproved, true);
  assert.deepEqual(covered.approval.directories, ['notes/new', 'notes/new/sub']);
  assert.equal((await covered.result).isError, false);
  assert.equal(f.read('notes/a.txt'), 'updated');
  assert.equal(f.read('notes/new/sub/c.txt'), 'c');
  const mixed = await collect([change('notes/sub/d.txt', 'd'), change('notes2/e.txt', 'e')]);
  assert.equal(mixed.approval.autoApproved, undefined);
  assert.deepEqual(mixed.approval.sessionGrant.values, ['notes/sub', 'notes2']);
  assert.equal(f.hub.decide(mixed.approval.id, 'deny'), true);
  assert.match((await mixed.result).execStatus, /用户拒绝导回/);
  assert.equal(f.exists('notes/sub/d.txt'), false);
  assert.equal(f.exists('notes2/e.txt'), false);
  turn.finish();
  const preview = await f.files.undo(turn.binding.turn, SESSION, f.root);
  await f.files.undo(turn.binding.turn, SESSION, f.root, preview.confirm);
  assert.equal(f.read('notes/a.txt'), 'a');
  assert.equal(f.exists('notes/new'), false);
  assert.ok(f.logs.some(({ kind, name, args, result }) =>
    kind === 'auto-approved' && name === 'run_command' && args === undefined && result === 'auto-approved'));
});

test('direct runs of the same program each ask, ignoring an injected legacy grant', async (t) => {
  const f = await fixture(t);
  const legacy = f.files.grants.bind(SESSION, 'legacy', false, false);
  assert.ok(f.files.grants.add(legacy, { kind: 'program', values: ['/usr/bin/printf'], packages: false }));
  const turn = f.turn({ extraCtx: { execGrantBinding: legacy, getExecGrantPolicy: () => 'legacy' } });
  for (const decision of ['once', 'deny']) {
    const { event, result } = await turn.prepare({ program: 'printf' });
    assert.equal(event.sessionGrant, undefined);
    assert.equal(event.autoApproved, undefined);
    assert.throws(() => f.hub.decide(event.id, 'allow_session'), /decision/);
    assert.equal(f.hub.decide(event.id, decision), true);
    assert.equal((await result).isError, decision === 'deny');
  }
  assert.equal(f.runs().length, 1);
});

test('command output shown to the fake model adds the workspace note without suspending file grants', async (t) => {
  const f = await fixture(t, { cloud: true });
  f.config.tools.execFiles = true;
  f.reply(() => output({ stdout: b64('fixture stdout') }));
  const tools = buildToolset({
    profile: PROFILE, config: f.config, sessionId: SESSION, route: 'remote', execFiles: f.files, execWsl: f.wsl
  });
  const res = new PassThrough();
  Object.assign(res, { writeHead() { this.headersSent = true; }, flushHeaders() {} });
  const events = [];
  res.on('data', (chunk) => {
    for (const line of String(chunk).split('\n').filter((row) => row.startsWith('data: '))) {
      const event = JSON.parse(line.slice(6));
      events.push(event);
      if (event.type === 'x_approval' && !event.autoApproved) {
        f.hub.decide(event.id, event.command ? 'once' : 'allow_session');
      }
    }
  });
  const steps = [['write_file', { path: 'before.txt', content: 'before' }],
    ['run_command', { program: 'printf' }], ['write_file', { path: 'after.txt', content: 'after' }]];
  let round = 0;
  await runToolLoop({ messages: [{ role: 'user', content: 'workspace note' }] }, new EventEmitter(), res, {
    remote: f.config.remote, profile: PROFILE, toolset: tools, approvals: f.hub,
    openStream: async (_target, payload) => {
      if (round === 2) assert.match(JSON.stringify(payload.messages), /fixture stdout/);
      const step = steps[round++];
      const delta = step ? { tool_calls: [{ id: `step-${round}`, function: {
        name: step[0], arguments: JSON.stringify(step[1])
      } }] } : { content: 'done' };
      return { ok: true, chunks: [{ choices: [{ delta, finish_reason: step ? 'tool_calls' : 'stop' }] }] };
    }
  });
  const cards = events.filter(({ type }) => type === 'x_approval');
  assert.equal(cards.length, 3);
  assert.equal(cards[2].autoApproved, true);
  assert.equal(cards[2].readWorkspace, true);
  assert.equal(cards[2].outsideSources, undefined);
  assert.equal(f.read('after.txt'), 'after');
});

test('run_command disclosure and direct or nested hard calls share the gates', async (t) => {
  const f = await fixture(t);
  const valid = f.turn();
  assert.ok(valid.tools.tools.some(({ name }) => name === 'run_command'));
  assert.equal(valid.tools.blockReason('fetch_url'), null);
  assert.match(valid.tools.blockReason('web_search'), /这个工具暂停使用/);
  async function blocked(turn, reason) {
    assert.ok(!turn.tools.tools.some(({ name }) => name === 'run_command'));
    assert.match((await turn.call()).content, reason);
    assert.match((await turn.call({ name: 'run_command', arguments: ARGS }, 'call_tool')).content, reason);
  }
  f.config.tools.execCommand = false;
  await blocked(f.turn(), /未启用/);
  f.config.tools.execCommand = true;
  await blocked(f.turn({ readOnly: true }), /只读/);
  await blocked(f.turn({ route: 'remote' }), /外部路由/);
  await blocked(f.turn({ route: 'harness' }), /外部路由/);
  f.config.tools.workspace = '';
  await blocked(f.turn(), /工作区/);
  f.config.tools.workspace = f.root;
  f.probeResult('AF_VSOCK');
  assert.match((await f.wsl.probe()).reason, /AF_VSOCK/);
  await blocked(f.turn(), /AF_VSOCK/);
  assert.equal(f.runs().length, 0);
});

test('command validation rejects oversized, malformed, privileged or escaping inputs', () => {
  for (const args of [
    { program: 'sudo' }, { program: './systemctl' }, { program: 'bin/../x' }, { program: 'C:\\x.exe' },
    { program: '/usr/bin/printf' }, { program: '..' }, { program: 'printf', cwd: '../x' },
    { program: 'printf', args: [1] }, { program: 'printf', args: ['a\0b'] },
    { program: 'printf', args: ['a\nb'] }, { program: 'printf', args: ['a\r'] },
    { program: 'printf', args: ['a\u2028b'] }, { program: 'printf', args: Array(65).fill('') },
    { program: 'printf', args: ['界'.repeat(6000)] }, { program: 'printf', timeout_ms: 600_001 }
  ]) assert.throws(() => validateCommand(args), undefined, JSON.stringify(args));
  assert.deepEqual(validateCommand(ARGS).args, ARGS.args);
  assert.equal(validateCommand(ARGS).timeoutMs, 120_000);
  assert.equal(validateCommand({ ...ARGS, timeout_ms: 600_000 }).timeoutMs, 600_000);
  assert.equal(validateCommand({ program: './script.sh' }).program, 'script.sh');
});

test('config loads default and overridden memory limits and rejects invalid limits', async (t) => {
  const f = await fixture(t, { detect: false });
  const localPath = join(f.root, 'config.json');
  const readExec = () => loadConfig({}, { localPath }).exec;
  const defaults = readExec();
  assert.equal(defaults.memoryDefaultMb, 4096);
  assert.equal(defaults.memoryMaxMb, 12288);
  const override = { memoryDefaultMb: 6144, memoryMaxMb: 8192 };
  f.put('config.json', JSON.stringify({ exec: override }));
  assert.deepEqual(readExec(), { ...defaults, ...override });
  for (const exec of [
    { memoryDefaultMb: 255 }, { memoryDefaultMb: 4096.5 }, { memoryDefaultMb: null }, { memoryMaxMb: 4095 },
    { memoryMaxMb: 65537 }, { memoryMaxMb: '12288' }
  ]) {
    f.put('config.json', JSON.stringify({ exec }));
    assert.throws(readExec, /exec\.memory(Default|Max)Mb/);
  }
});

test('软件源设置校验主机、索引与持久环境大小', async (t) => {
  const f = await fixture(t, { detect: false });
  const localPath = join(f.root, 'config.json');
  const readExec = (exec = {}) => {
    f.put('config.json', JSON.stringify({ exec }));
    return loadConfig({}, { localPath }).exec;
  };
  const defaults = readExec();
  assert.deepEqual(defaults.packageHosts, [
    'pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org', 'pypi.tuna.tsinghua.edu.cn', 'registry.npmmirror.com'
  ]);
  assert.equal(defaults.packageFakeIp, true);
  assert.deepEqual([defaults.packageIndex, defaults.npmRegistry, defaults.envMaxMb], ['official', 'official', 4096]);
  const local = readExec({ packageHosts: ['PyPI.ORG', 'pypi.org', 'packages.example'], packageIndex: 'tuna',
    npmRegistry: 'npmmirror', envMaxMb: 32, packageFakeIp: false });
  assert.deepEqual(local.packageHosts, ['pypi.org', 'packages.example']);
  assert.equal(local.packageFakeIp, false);
  assert.deepEqual([local.packageIndex, local.npmRegistry, local.envMaxMb], ['tuna', 'npmmirror', 32]);
  assert.deepEqual(readExec({ packageHosts: [] }).packageHosts, []);
  for (const item of [null, 'pypi.org', Array.from({ length: 33 }, (_, i) => `p${i}.example`),
    ...['*.pypi.org', '127.0.0.1', '::1', '0x7f000001', 'pypi.org:443', 'https://pypi.org', 'pypi.org\n',
      'pypi.org/', 'pypi..org', '-pypi.org', `${'a'.repeat(64)}.org`].map((host) => [host])]) {
    assert.throws(() => readExec({ packageHosts: item }), /exec\.packageHosts/);
  }
  assert.throws(() => readExec({ packageIndex: 'https://pypi.org' }), /exec\.packageIndex/);
  assert.throws(() => readExec({ npmRegistry: 'tuna' }), /exec\.npmRegistry/);
  for (const packageFakeIp of [null, 0, 'true']) assert.throws(() => readExec({ packageFakeIp }), /exec\.packageFakeIp/);
  for (const envMaxMb of [null, 0, 1.5, '4096', 65537]) assert.throws(() => readExec({ envMaxMb }), /exec\.envMaxMb/);
  assert.equal(validateCommand(ARGS).packages, false);
  assert.equal(validateCommand({ ...ARGS, packages: true }).packages, true);
  for (const packages of [1, 'true', null]) assert.throws(() => validateCommand({ ...ARGS, packages }), /布尔值/u);
});

test('WSL 启动警告不影响协议，软件源探测提示不妨碍离线运行', async (t) => {
  const banner = Buffer.from('wsl: 检测到 localhost 代理配置，WSL NAT 模式不支持 localhost 代理。\r\n', 'utf16le');
  const f = fakeWsl({ packageFakeIp: false }, banner);
  t.after(() => f.wsl.dispose());
  const problem = '软件源 DNS 返回 198.18.0.0/15，exec.packageFakeIp 已关闭';
  f.probeResult('ok', problem);
  const status = await f.wsl.probe();
  assert.equal(status.available, true);
  assert.equal(status.packageProblem, problem);
  const probe = f.requests.find(({ action }) => action === 'probe');
  assert.equal(probe.packageFakeIp, false);
  assert.deepEqual(probe.packageHosts, f.wsl.packageHosts);

  f.reply(() => output({ stdout: b64('正常输出'), stderr: b64('程序诊断') }));
  const result = await f.wsl.run({ packages: false, timeoutMs: 1000 }, []);
  assert.equal(result.stdout, b64('正常输出'));
  assert.equal(result.stderr, b64('程序诊断'));
});

test('软件源审批显示实际主机，联网与离线授权分别匹配并继续遵守外部资料降权', async (t) => {
  const f = await fixture(t, { cloud: true, memory: { packageHosts: ['pypi.org', 'files.pythonhosted.org'], packageIndex: 'tuna' } });
  const offline = await f.turn().prepare(ARGS);
  assert.equal(offline.event.command.network, 'offline');
  assert.equal(offline.event.command.packageHosts, undefined);
  assert.equal(f.hub.decide(offline.event.id, 'allow_session'), true);
  assert.equal((await offline.result).isError, false);
  assert.equal(f.runs().at(-1).command.packages, false);
  assert.equal(f.runs().at(-1).command.packageHosts, undefined);
  assert.equal(f.runs().at(-1).command.packageFakeIp, undefined);

  const online = await f.turn().prepare({ ...ARGS, packages: true });
  assert.equal(online.event.autoApproved, undefined);
  assert.equal(online.event.command.network, 'packages');
  assert.deepEqual(online.event.command.packageHosts, ['pypi.org', 'files.pythonhosted.org']);
  assert.deepEqual(online.event.sessionGrant, { kind: 'program', values: ['/usr/bin/printf'], packages: true });
  assert.equal(f.hub.decide(online.event.id, 'allow_session'), true);
  assert.equal((await online.result).isError, false);
  const { command } = f.runs().at(-1);
  assert.equal(command.workspaceKey, workspaceEnvKey(f.root));
  assert.equal(command.packages, true);
  assert.deepEqual(command.packageHosts, online.event.command.packageHosts);
  assert.equal(command.packageFakeIp, true);
  assert.deepEqual([command.packageIndex, command.npmRegistry, command.envMaxMb, command.createVenv],
    ['tuna', 'official', 4096, true]);
  assert.deepEqual(f.files.grants.list(SESSION).map(({ packages }) => packages), [false, true]);
  const granted = f.turn();
  const card = granted.card();
  const answer = granted.call({ ...ARGS, packages: true });
  assert.equal((await card).autoApproved, true);
  assert.equal((await answer).isError, false);

  const reduced = await f.turn({ extraCtx: { execReading: { outside: ['网页搜索'] } } }).prepare({ ...ARGS, packages: true });
  assert.equal(reduced.event.autoApproved, undefined);
  assert.equal(reduced.event.outsideGrant, 'resume');
  assert.deepEqual(reduced.event.sessionGrant, { kind: 'program', values: ['/usr/bin/printf'], packages: true });
  assert.deepEqual(reduced.event.outsideSources, ['网页搜索']);
  assert.equal(f.hub.decide(reduced.event.id, 'deny'), true);
  assert.equal((await reduced.result).isError, true);
});

test('超过依赖环境上限时向模型反馈，并保留离线执行能力', async (t) => {
  const f = await fixture(t, { memory: { envMaxMb: 16 } });
  f.reply(() => output({ envExceededBytes: 17 * 1024 * 1024 }));
  const exceeded = await f.turn().allow({ ...ARGS, packages: true });
  assert.equal(exceeded.isError, true);
  assert.match(exceeded.notes.join('\n'), /17\.0 MiB，超过 16 MiB/u);
  f.reply(() => ({ envBlocked: true }));
  assert.match((await f.turn().allow({ ...ARGS, packages: true })).content, /清空依赖环境/u);
  assert.equal(f.wsl.status().available, true);
  f.reply(() => output());
  assert.equal((await f.turn().allow(ARGS)).isError, false);
});

test('依赖环境 API 读取和清空锁定当前工作区，并继承来源检查', async (t) => {
  const f = await fixture(t);
  const request = (method, workspace = f.root, expected = null) => handleExecEnvApi(method, workspace, expected, f.wsl);
  const size = await request('GET');
  assert.equal(size.status, 200);
  assert.equal(size.headers['cache-control'], 'no-store');
  assert.deepEqual(size.json, { workspace: f.root, exists: true, sizeBytes: 8192, overLimit: false, maxMb: 4096,
    tools: { venv: true, pip: true, npm: false }, packageProblem: null });
  assert.equal((await request('DELETE', f.root, f.root + '-old')).status, 409);
  const release = f.wsl.reserve();
  assert.ok(release);
  assert.equal((await request('DELETE')).status, 409);
  release();
  const cleared = await request('DELETE', f.root, f.root);
  assert.equal(cleared.json.sizeBytes, 0);
  assert.equal(cleared.json.exists, false);
  assert.equal((await request('GET', '')).status, 400);
  assert.equal((await request('POST')).headers.allow, 'GET, DELETE');
  assert.deepEqual(f.requests.filter(({ action }) => action === 'env' || action === 'clear-env')
    .map(({ action, workspaceKey, envMaxMb }) => [action, workspaceKey, envMaxMb]), [
    ['env', workspaceEnvKey(f.root), 4096], ['clear-env', workspaceEnvKey(f.root), 4096]
  ]);
  assert.notEqual(workspaceEnvKey(f.root), workspaceEnvKey(join(f.root, 'sub')));
  assert.equal(workspaceEnvKey(f.root), workspaceEnvKey(join(f.root, '.')));
  assert.ok(rejectForeignRequest({ host: '127.0.0.1:3000', origin: 'https://example.test' },
    { method: 'DELETE', path: '/api/exec/env' }));
  assert.equal(rejectForeignRequest({ host: '127.0.0.1:3000', 'sec-fetch-site': 'same-origin' },
    { method: 'DELETE', path: '/api/exec/env' }), null);
});

test('the default and requested memory limits are bound to the command approval and runner request', async (t) => {
  const f = await fixture(t);
  assert.equal(f.requests.find(({ action }) => action === 'probe').memoryMb, 4096);
  for (const memoryMb of [undefined, 8192]) {
    const runCount = f.runs().length;
    const { event, result } = await f.turn().prepare({ ...ARGS, memory_mb: memoryMb });
    assert.equal(event.command.memoryMb, memoryMb ?? 4096);
    assert.equal(event.command.memoryDefaultMb, 4096);
    assert.equal(f.hub.list()[0].command.memoryMb, event.command.memoryMb);
    assert.equal(f.runs().length, runCount);
    assert.equal(f.hub.decide(event.id, 'once'), true);
    assert.equal((await result).isError, false);
    assert.equal(f.runs().at(-1).command.memoryMb, event.command.memoryMb);
  }
});

test('invalid memory requests fail before approval and use the configured ceiling', async (t) => {
  const f = await fixture(t, { memory: { memoryDefaultMb: 3072, memoryMaxMb: 6144 } });
  assert.equal(f.requests.find(({ action }) => action === 'probe').memoryMb, 3072);
  const requestCount = f.requests.length;
  for (const memory_mb of [6145, 4096.5, 255, '4096', null]) {
    const turn = f.turn();
    const result = await Promise.race([turn.card(), turn.call({ ...ARGS, memory_mb })]);
    assert.equal(result.isError, true);
    assert.match(result.content, /memory_mb.*256.*6144/);
  }
  const nested = f.turn({ extraTools: [{ name: 'test_read', group: 'test', capability: 'read' }] });
  const nestedResult = await Promise.race([nested.card(), nested.call({
    name: 'run_command', arguments: { ...ARGS, memory_mb: 65537 }
  }, 'call_tool')]);
  assert.equal(nestedResult.isError, true);
  assert.match(nestedResult.content, /memory_mb.*256.*6144/);
  assert.equal(f.requests.length, requestCount);
  const { event, result } = await f.turn().prepare();
  assert.equal(event.command.memoryMb, 3072);
  assert.equal(event.command.memoryDefaultMb, 3072);
  assert.equal(f.hub.decide(event.id, 'once'), true);
  assert.equal((await result).isError, false);
  assert.equal(f.runs().at(-1).command.memoryMb, 3072);
});

test('an OOM result tells the model the current limit, maximum and approval requirement', async (t) => {
  const f = await fixture(t);
  f.reply(() => output({ status: 'oom' }));
  const result = await f.turn().allow({ ...ARGS, memory_mb: 512 });
  assert.equal(result.isError, true);
  assert.match(result.notes.join('\n'), /内存超限/);
  assert.match(result.notes.join('\n'), /当前内存上限 512 MB.*memory_mb.*最多 12288 MB.*需用户批准/);
});

test('imports only bounded ordinary workspace files, with category counts and no partial run', async (t) => {
  const f = await fixture(t);
  mkdirSync(join(f.root, '.git'));
  mkdirSync(join(f.root, 'node_modules'));
  mkdirSync(join(f.root, 'empty'));
  f.put('.git/config', 'protected');
  f.put('.env', 'protected');
  f.put('node_modules/cache', 'excluded');
  f.put('internal-data/state', 'protected');
  f.put('keep.txt', '普通文件');
  f.put('multiply-linked.txt', 'linked');
  linkSync(join(f.root, 'multiply-linked.txt'), join(f.root, 'hard-link.txt'));
  symlinkSync(join(f.root, 'empty'), join(f.root, 'directory-link'), 'junction');
  f.reply((header, imported) => {
    assert.deepEqual([...imported.keys()], ['keep.txt']);
    assert.equal(imported.get('keep.txt').toString(), '普通文件');
    assert.deepEqual(header.directories, ['empty']);
    assert.deepEqual(header.command.args, ARGS.args);
    return output();
  });
  const { event, result } = await f.turn().prepare({ ...ARGS, cwd: 'empty' });
  assert.equal(event.command.cwd, '/work/empty');
  assert.deepEqual(event.command.imported, { files: 1, bytes: Buffer.byteLength('普通文件'), excluded: {
    protected: 3, configured: 1, link: 3, nonRegular: 0, unsafe: 0
  } });
  assert.equal(f.hub.decide(event.id, 'once'), true);
  assert.equal((await result).isError, false);
  for (const limits of [{ files: 0, bytes: 64, depth: 2 }, { files: 2, bytes: 1, depth: 2 }, { files: 2, bytes: 64, depth: 0 }]) {
    await assert.rejects(importWorkspace(f.root, f.files.protectedPaths, DEFAULT_IMPORT_EXCLUDE, () => {}, limits), /超过/);
  }
  assert.match((await f.turn().call({ ...ARGS, cwd: 'node_modules' })).content, /工作目录未导入/);
  assert.equal(f.runs().length, 1);
});

test('denial, deadline, stopping, read-only and revocation prevent sandbox launch', async (t) => {
  const f = await fixture(t, { timeoutMs: 70 });
  for (const action of ['deny', 'timeout', 'stop', 'readonly', 'revoke']) {
    const turn = f.turn();
    const { event, result } = await turn.prepare();
    assert.equal(event.allowAlways, false);
    assert.throws(() => f.hub.decide(event.id, 'always'));
    if (action === 'deny') assert.equal(f.hub.decide(event.id, 'deny'), true);
    if (action === 'stop') turn.controller.abort();
    if (action === 'readonly') f.mode.setReadOnly(SESSION, true);
    if (action === 'revoke') f.files.revoke();
    assert.equal((await result).isError, true);
    assert.equal(f.hub.decide(event.id, 'once'), false);
    f.mode.setReadOnly(SESSION, false);
  }
  assert.equal(f.runs().length, 0);
});

test('执行总次数、命令次数和累计时间按轮固定，设置修改从下一轮生效', async (t) => {
  const f = await fixture(t);
  f.config.exec = { limits: { callsPerTurn: 3, commandsPerTurn: 2, commandMaxSeconds: 150, turnCommandSeconds: 160 } };
  f.reply(({ command }) => output({ elapsedMs: command.timeoutMs }));
  const first = f.turn();
  const timeoutSchema = (turn) => turn.tools.tools.find(({ name }) => name === 'run_command').parameters.properties.timeout_ms;
  assert.equal(timeoutSchema(first).maximum, 150_000);
  const run = await first.prepare();
  assert.equal(run.event.command.timeoutMs, 120_000);
  f.config.exec.limits = { callsPerTurn: 2, commandsPerTurn: 5, commandMaxSeconds: 2, turnCommandSeconds: 3 };
  assert.equal(f.hub.decide(run.event.id, 'once'), true);
  assert.equal(f.hub.decide(run.event.id, 'once'), false);
  await run.result;
  const next = await first.prepare({ ...ARGS, timeout_ms: 140_000 });
  assert.equal(next.event.command.timeoutMs, 40_000);
  f.hub.decide(next.event.id, 'once');
  await next.result;
  assert.equal(first.binding.commandMs, 160_000);
  assert.match((await first.call()).content, /最多 2 次/);
  assert.equal(timeoutSchema(first).maximum, 150_000);
  const exhausted = f.turn();
  assert.equal(timeoutSchema(exhausted).maximum, 2_000);
  assert.match(timeoutSchema(exhausted).description, /2000/);
  assert.match((await exhausted.call({ ...ARGS, timeout_ms: 2001 })).content, /1 到 2000 毫秒/);
  exhausted.binding.commandMs = 3000;
  assert.match((await exhausted.call()).content, /累计运行已达 3 秒/);
  f.config.tools.execFiles = true;
  const shared = f.turn();
  assert.match((await shared.call({ path: 'text.txt', old_text: 'a', new_text: 'b' }, 'edit_file')).content, /不存在/);
  const approved = await shared.prepare();
  assert.equal(approved.event.command.timeoutMs, 2000);
  f.hub.decide(approved.event.id, 'once');
  await approved.result;
  assert.match((await shared.call()).content, /2 次执行调用/);
  assert.equal(f.runs().length, 3);
});

test('only one command can hold the sandbox, and abort kills wsl.exe and calls cleanup with that id', async (t) => {
  const f = await fixture(t);
  f.reply(() => null);
  const active = f.turn();
  const { event, result } = await active.prepare();
  assert.match((await f.turn().call()).content, /已有命令任务/);
  const started = once(f.events, 'run');
  f.hub.decide(event.id, 'once');
  const [header] = await started;
  active.controller.abort();
  assert.match((await result).content, /已取消/);
  assert.deepEqual(f.killed, [header.id]);
  assert.ok(f.requests.some(({ action, id }) => action === 'cleanup' && id === header.id));
  assert.equal(f.wsl.status().busy, false);
});

test('unexpected backend errors invalidate cached availability and run a fresh probe', async (t) => {
  const f = await fixture(t);
  f.reply(() => ({ error: 'systemd 无法启动沙箱' }));
  f.probeResult('MemoryMax');
  const result = await f.turn().allow();
  assert.equal(result.isError, true);
  assert.match(result.notes?.join('\n') ?? result.content, /systemd 无法启动/);
  assert.equal(f.wsl.status().available, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match((await f.wsl.probe()).reason, /MemoryMax/);
  assert.equal(f.requests.filter(({ action }) => action === 'probe').length, 2);
});

test('export previews, rejects protected and conflicting paths, and journals each approved file for undo', async (t) => {
  const f = await fixture(t);
  f.put('edit.txt', 'old');
  f.put('conflict.txt', 'old');
  f.put('later.txt', 'old');
  f.put('deleted.txt', 'old');
  f.reply(() => {
    f.put('conflict.txt', 'user edit while command ran');
    return output({
      changes: [change('edit.txt', 'updated\n'), change('new.txt', 'new\r\n'), change('later.txt', 'model'),
        change('conflict.txt', 'model'), change('.env', 'protected')],
      skipped: ['deleted', 'binary', 'link', 'large', 'non_regular', 'limit'].map((reason, i) => ({
        path: ['deleted.txt', 'binary.bin', 'link.txt', 'large.txt', 'fifo', 'limit.txt'][i], reason
      }))
    });
  });
  const turn = f.turn();
  const { event, result } = await turn.prepare();
  const pending = turn.card();
  f.hub.decide(event.id, 'once');
  const approval = await pending;
  assert.equal(approval.allowAlways, false);
  assert.deepEqual(approval.fileChanges.map(({ path }) => path), ['edit.txt', 'new.txt', 'later.txt']);
  assert.match(approval.fileChanges[0].diff, /-old[\s\S]+\+updated/);
  assert.ok(approval.skipped.some(({ path, reason }) => path === '.env' && /保护路径/.test(reason)));
  assert.ok(approval.skipped.some(({ path, reason }) => path === 'conflict.txt' && /冲突/.test(reason)));
  assert.equal(approval.skipped.length, 8);
  assert.equal(f.read('edit.txt'), 'old');
  assert.equal(f.exists('new.txt'), false);
  f.put('later.txt', 'user edit after preview');
  f.hub.decide(approval.id, 'once');
  const actual = await result;
  assert.match(actual.notes.join('\n'), /later.txt · 冲突/);
  assert.equal(f.read('later.txt'), 'user edit after preview');
  assert.equal(f.read('edit.txt'), 'updated\n');
  assert.equal(f.read('new.txt'), 'new\r\n');
  assert.equal(f.read('deleted.txt'), 'old');
  assert.equal(f.exists('.env'), false);
  turn.finish();
  const id = turn.binding.turn;
  assert.equal(f.files.hasChanges(id, SESSION), true);
  const undo = await f.files.undo(id, SESSION, f.root);
  await f.files.undo(id, SESSION, f.root, undo.confirm);
  assert.equal(f.read('edit.txt'), 'old');
  assert.equal(f.exists('new.txt'), false);
});

test('refusing export leaves files and undo state untouched', async (t) => {
  const f = await fixture(t);
  f.put('edit.txt', 'old');
  f.reply(() => output({ directories: ['new', 'new/sub'],
    changes: [change('edit.txt', 'new'), change('new/sub/addition.txt', 'new')] }));
  const turn = f.turn();
  const { event, result } = await turn.prepare();
  const pending = turn.card();
  f.hub.decide(event.id, 'once');
  const approval = await pending;
  assert.deepEqual(approval.directories, ['new', 'new/sub']);
  assert.equal(f.exists('new'), false);
  f.hub.decide(approval.id, 'deny');
  assert.match((await result).notes.join('\n'), /用户拒绝导回/);
  assert.equal(f.read('edit.txt'), 'old');
  assert.equal(f.exists('new'), false);
  assert.equal(f.files.hasChanges(turn.binding.turn, SESSION), false);
});

test('导回共享新目录和空目录，经审批落盘，并随本轮文件撤销', async (t) => {
  const f = await fixture(t);
  f.reply(() => output({ directories: ['new/sub', 'new', 'empty'], changes: [
    change('new/sub/a.txt', 'a'), change('new/sub/b.txt', 'b'), change('new/c.txt', 'c')
  ] }));
  const turn = f.turn();
  const { event, result } = await turn.prepare();
  const pending = turn.card();
  f.hub.decide(event.id, 'once');
  const card = await pending;
  assert.deepEqual(card.directories, ['empty', 'new', 'new/sub']);
  assert.equal(f.exists('new'), false);
  assert.equal(f.exists('empty'), false);
  f.hub.decide(card.id, 'once');
  assert.match((await result).execStatus, /empty\/ · 已导回新建目录/u);
  assert.equal(f.read('new/sub/a.txt'), 'a');
  assert.equal(f.read('new/sub/b.txt'), 'b');
  assert.equal(f.read('new/c.txt'), 'c');
  assert.equal(f.exists('empty'), true);
  turn.finish();
  const preview = await f.files.undo(turn.binding.turn, SESSION, f.root);
  await f.files.undo(turn.binding.turn, SESSION, f.root, preview.confirm);
  assert.equal(f.exists('new'), false);
  assert.equal(f.exists('empty'), false);
});

test('导回检查目录总数、深度、保护路径、链接和宿主冲突', async (t) => {
  const f = await fixture(t);
  const branches = Array.from({ length: 17 }, (_, i) => `branch-${i}`);
  f.reply(() => output({ directories: branches, changes: [change('branch-0/a.txt', 'a')] }));
  const rejected = await f.turn().allow();
  assert.match(rejected.execStatus, /最多新建 16 个目录/);
  assert.equal(f.exists('branch-0'), false);
  f.reply(() => output({ directories: branches.slice(0, 16) }));
  const maximumTurn = f.turn();
  const maxRun = await maximumTurn.prepare();
  const maxImport = maximumTurn.card();
  f.hub.decide(maxRun.event.id, 'once');
  const maximum = await maxImport;
  assert.equal(maximum.directories.length, 16);
  assert.deepEqual(maximum.fileChanges, []);
  f.hub.decide(maximum.id, 'once');
  await maxRun.result;
  assert.equal(f.exists('branch-15'), true);
  assert.equal(f.exists('branch-16'), false);
  const levels = Array.from({ length: 9 }, (_, i) => Array(i + 1).fill('level').join('/'));
  mkdirSync(join(f.root, 'link-target'));
  symlinkSync(join(f.root, 'link-target'), join(f.root, 'link'), 'junction');
  f.reply(() => output({
    directories: [...levels, '.git', '.git/sub', 'link', 'link/sub', 'collision', 'node_modules', 'extra'],
    changes: [change(`${levels.at(-1)}/x.txt`, 'deep'), change('link/sub/x.txt', 'via link'),
      change('.git/sub/x.txt', 'protected'), change('collision/x.txt', 'race')]
  }));
  const turn = f.turn();
  const { event, result } = await turn.prepare();
  const pending = turn.card();
  f.hub.decide(event.id, 'once');
  const card = await pending;
  assert.deepEqual(card.directories, ['collision', 'extra', ...levels.slice(0, 8)]);
  for (const pattern of [/8 层/, /保护路径/, /链接|重解析/, /排除范围/]) {
    assert.ok(card.skipped.some(({ reason }) => pattern.test(reason)), JSON.stringify(card.skipped));
  }
  mkdirSync(join(f.root, 'collision'));
  f.put('collision/external.txt', '用户文件');
  f.hub.decide(card.id, 'once');
  const imported = await result;
  assert.match(imported.execStatus, /collision\/x.txt · 冲突/);
  assert.equal(f.exists('collision/x.txt'), false);
  assert.equal(f.read('collision/external.txt'), '用户文件');
  assert.equal(f.exists(levels[7]), true);
  assert.equal(f.exists(levels[8]), false);
  assert.equal(f.exists('link-target/sub'), false);
  assert.equal(f.exists('.git'), false);
  assert.equal(f.exists('node_modules'), false);
});
test('output is byte bounded and control characters, logs and history are handled privately', async (t) => {
  const f = await fixture(t);
  const secret = 'private argument';
  f.reply(() => output({
    stdout: b64('\x1b[31mstdout-only\u202e' + 'x'.repeat(OUTPUT_BYTES - 20)), stdoutTruncated: true,
    stderr: b64('https://example.invalid\r\n\0'), stderrTruncated: true
  }));
  const turn = f.turn();
  const result = await turn.allow({ program: 'printf', args: [secret] });
  assert.equal(result.isError, false);
  assert.match(result.content, /stdout\n\\u\{1b\}\[31mstdout-only\\u\{202e\}/);
  assert.ok(result.notes.includes('stdout 已截断'));
  assert.ok(result.notes.includes('stderr 已截断'));
  assert.ok(!/[\x1b\0\u202e]/u.test(result.content));
  assert.ok(Buffer.byteLength(result.content.split('stdout\n')[1].split('\n\nstderr')[0]) <= OUTPUT_BYTES);
  assert.deepEqual(f.logs.at(-1).args, { program: 'printf', argCount: 1, status: 'exited', elapsedMs: 10, changes: 0 });
  assert.equal(f.logs.at(-1).result, 'exited');
  assert.doesNotMatch(JSON.stringify(f.logs), /private argument|stdout-only|example.invalid/);
  assert.doesNotMatch(JSON.stringify(result.args), /private argument/);
  const history = { messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'direct', name: 'run_command', input: { args: [secret] } },
      { type: 'tool_use', id: 'nested', name: 'call_tool', input: { name: 'run_command', arguments: { args: [secret] } } }] },
    { role: 'user', content: ['direct', 'nested'].map((tool_use_id) => ({ type: 'tool_result', tool_use_id, content: result.content })) },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'recall', name: 'recall_tool_result', input: { id: 'direct' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'recall', content: result.content }] }
  ] };
  for (const route of ['direct', 'remote', 'harness']) {
    const filtered = filterToolHistory(history, f.turn({ route }).tools);
    assert.doesNotMatch(JSON.stringify(filtered.body), /private argument|stdout-only|example.invalid/);
    const archived = new Map();
    toChatCompletions(filtered.body, { model: 'test', archived });
    const recalled = await recallTool(archived, filtered.reasonForId).run({ id: 'direct' });
    assert.match(recalled.content, /未保留可识别的状态回执/);
  }
});

test('closing remote execution removes pending command approvals and cancels a running WSL task', async (t) => {
  const f = await fixture(t);
  Object.assign(f.config, { route: 'remote', remote: REMOTE });
  const options = { execRemote: true };
  async function blocked(turn, reason) {
    assert.ok(!turn.tools.tools.some(({ name }) => name === 'run_command'));
    assert.match((await turn.call()).content, reason);
    assert.match((await turn.call({ name: 'run_command', arguments: ARGS }, 'call_tool')).content, reason);
  }
  await blocked(f.turn(options), /execOnRemote/);
  f.config.tools.execOnRemote = true;
  await blocked(f.turn(options), /filesOnRemote/);
  f.config.tools.filesOnRemote = true;
  await blocked(f.turn({ execRemote: false }), /会话未开启/);
  await blocked(f.turn({ ...options, readOnly: true }), /只读/);
  f.mode.setReadOnly(SESSION, false);
  f.config.tools.execCommand = false;
  await blocked(f.turn(options), /未启用/);
  f.config.tools.execCommand = true;

  const pending = await f.turn(options).prepare();
  assert.deepEqual(pending.event.outbound, { model: REMOTE.model, host: REMOTE.host });
  f.mode.setExecRemote(SESSION, false);
  assert.equal(f.hub.decide(pending.event.id, 'once'), false);
  assert.match((await pending.result).content, /撤销/);
  assert.equal(f.runs().length, 0);

  f.mode.setExecRemote(SESSION, true);
  f.reply(() => null);
  const running = await f.turn(options).prepare();
  const started = once(f.events, 'run');
  assert.equal(f.hub.decide(running.event.id, 'once'), true);
  const [header] = await started;
  f.mode.setExecRemote(SESSION, false);
  assert.match((await running.result).content, /撤销/);
  assert.deepEqual(f.killed, [header.id]);
  assert.ok(f.requests.some(({ action, id }) => action === 'cleanup' && id === header.id));
  assert.equal(f.wsl.status().busy, false);
});

test('the normal tool loop exposes the two host cards and sends numbered argv placeholders to the local model',
  (t) => commandLoop(t, 'direct'));
test('call_tool wraps command placeholders in the same argument object', (t) => commandLoop(t, 'direct', false, 'call_tool'));
test('the remote tool loop sends approved stdout to the bound target and keeps status-only history',
  (t) => commandLoop(t, 'remote'));
test('revoking remote execution at the import card discards the late command output',
  (t) => commandLoop(t, 'remote', true));

async function commandLoop(t, route, revokeAtImport = false, name = 'run_command') {
  const f = await fixture(t);
  if (route === 'remote') {
    Object.assign(f.config, { route, remote: REMOTE });
    Object.assign(f.config.tools, { execOnRemote: true, filesOnRemote: true });
  }
  f.reply(() => output({ stdout: b64('local stdout'), changes: [change('loop.txt', 'only in the diff')] }));
  const hub = new ApprovalHub();
  const requestApproval = hub.request.bind(hub);
  hub.request = (info, stream) => {
    const pending = requestApproval(info, stream);
    setImmediate(() => {
      if (revokeAtImport && info.fileChanges) f.mode.setExecRemote(SESSION, false);
      else hub.decide(hub.list()[0].id, 'once');
    });
    return pending;
  };
  const modeTurn = f.mode.begin();
  modeTurn.bind(SESSION, false, route === 'remote');
  t.after(modeTurn.dispose);
  const toolset = buildToolset({
    profile: PROFILE, config: f.config, sessionId: SESSION, route, execRemote: route === 'remote',
    modeSignal: modeTurn.signal, remoteExecSignal: modeTurn.remoteExecSignal, execFiles: f.files, execWsl: f.wsl,
    extraTools: name === 'call_tool' ? [{ name: 'deferred_read', capability: 'read', parameters: { type: 'object' } }] : []
  });
  const req = new EventEmitter();
  const res = new PassThrough();
  Object.assign(res, { writeHead() { this.headersSent = true; }, setHeader() {}, flushHeaders() {} });
  const sse = [];
  res.on('data', (data) => sse.push(data.toString()));
  const sent = [];
  const requested = { program: 'printf', args: ['only on the host approval', 'another private argument'], cwd: '.', timeout_ms: 15000, memory_mb: 1024 };
  const wrap = (args) => name === 'call_tool' ? { name: 'run_command', arguments: args } : args;
  const response = ({ delta, finish_reason }) => ({ id: 'fake', choices: [{ index: 0, delta, finish_reason }] });
  await runToolLoop({ messages: [{ role: 'user', content: 'test' }] }, req, res, {
    remote: route === 'remote' ? REMOTE : { model: 'fake' }, profile: PROFILE, toolset, approvals: hub,
    openStream: async (target, payload, _signal, { denyRedirects }) => {
      assert.equal(denyRedirects, route === 'remote');
      if (route === 'remote') assert.equal(target, REMOTE);
      sent.push(structuredClone(payload));
      const event = sent.length === 1
        ? response({ finish_reason: 'tool_calls', delta: { tool_calls: [{
          index: 0, id: 'tool1', type: 'function', function: { name, arguments: JSON.stringify(wrap(requested)) }
        }] } })
        : response({ finish_reason: 'stop', delta: { content: 'done' } });
      return { ok: true, chunks: (async function* () { yield event; })() };
    }
  });
  if (revokeAtImport) {
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sse.join(''), /local stdout/);
    assert.match(sse.join(''), /云端执行权限已撤销/);
    assert.equal(f.exists('loop.txt'), false);
    return;
  }
  assert.equal(sent.length, 2, sse.join(''));
  assert.ok(sent[0].tools.some(({ function: spec }) => spec.name === 'run_command'));
  assert.match(JSON.stringify(sent[1].messages), /local stdout/);
  const commandOutput = sent[1].messages.at(-1).content;
  assert.match(commandOutput, /【外部资料 #([a-f0-9]{12}) 开始｜来源：run_command printf】\nstdout\nlocal stdout[\s\S]*\n【外部资料 #\1 结束】\n【工作台提示 #\1】[\s\S]*已导回新增/u);
  assert.doesNotMatch(JSON.stringify(sent[1].messages), /only in the diff|回传时省略/);
  // 同轮续请求：命令参数原样回给同一个模型（占位会被照抄重发）；跨轮历史仍是占位，见下面的 x_exec_input。
  const assistant = sent[1].messages.find(({ role }) => role === 'assistant');
  assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), wrap(requested));
  const events = sse.join('');
  const blocks = events.split('\n').filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)).content_block).filter(Boolean);
  const use = blocks.find(({ type }) => type === 'tool_use');
  const result = blocks.find(({ type }) => type === 'tool_result');
  assert.deepEqual(use.input, wrap({ program: 'printf', argCount: 2 }));
  assert.deepEqual(use.x_exec_input, wrap({
    program: 'printf', args: ['[参数 1，回传时省略]', '[参数 2，回传时省略]'], cwd: '.', timeout_ms: 15000, memory_mb: 1024
  }));
  assert.equal(result.x_exec_status, '已退出（退出码 0），10 ms\n改动 1 项\nloop.txt · 已导回新增');
  assert.match(events, /"command":\{"program":"\/usr\/bin\/printf","args":\["only on the host approval","another private argument"\]/);
  assert.match(events, /"fileChanges":\[\{"path":"loop.txt"/);
  assert.match(events, /"x_exec_turn":"exec_/);
  assert.equal(f.read('loop.txt'), 'only in the diff');
  if (route === 'remote') {
    assert.equal(events.match(/"outbound":\{"model":"remote-model","host":"example\.test"\}/g)?.length, 2);
    const history = filterToolHistory({ messages: [{ role: 'assistant', content: [
      { type: use.type, id: use.id, name: use.name, input: use.x_exec_input },
      { type: result.type, tool_use_id: result.tool_use_id, content: '', is_error: result.is_error,
        x_untrusted: result.x_untrusted, x_exec_status: result.x_exec_status }
    ] }] }, toolset);
    const archived = new Map();
    const payload = toChatCompletions(history.body, { model: 'test', archived });
    assert.doesNotMatch(JSON.stringify(payload), /local stdout|only in the diff|private argument/);
    assert.deepEqual(JSON.parse(payload.messages[0].tool_calls[0].function.arguments), use.x_exec_input);
    assert.equal((await recallTool(archived, history.reasonForId).run({ id: 'tool1' })).content, result.x_exec_status);
  }
}

// ---------- 放手模式（设计 out/inkfall-frontend/2026-12-18-放手模式-design.md）----------

test('放手模式：本地路线没开会话授权也能放手，可授权的操作自动通过并记日志，不可授权的照旧问', async (t) => {
  const f = await fixture(t);
  const policy = execGrantPolicy(f.config, 'direct', undefined);
  // 没开放手：照旧询问
  let turn = f.turn();
  const asked = await turn.prepare({ program: 'python3', args: ['--version'] });
  assert.equal(asked.event.autoApproved, undefined);
  assert.equal(f.hub.decide(asked.event.id, 'deny'), true);
  await asked.result;
  turn.finish();

  f.files.grants.setRelease(SESSION, policy, Date.now() + 60_000);
  turn = f.turn();
  const card = turn.card();
  const result = turn.call({ program: 'python3', args: ['--version'] });
  const automatic = await card;
  assert.equal(automatic.autoApproved, true);
  assert.equal(automatic.release, true);
  assert.equal((await result).isError, false);
  assert.ok(f.logs.some(({ kind, result }) => kind === 'auto-approved' && result === 'release'));
  assert.ok(turn.tools.ctx.releaseLog === undefined || Array.isArray(turn.tools.ctx.releaseLog));
  // 超出默认内存不可授权：照旧询问
  const increased = await turn.prepare({ program: 'python3', memory_mb: f.wsl.memoryDefaultMb + 1 });
  assert.equal(increased.event.autoApproved, undefined);
  assert.equal(f.hub.decide(increased.event.id, 'deny'), true);
  await increased.result;
});

test('放手模式：对话里有外部资料时暂停，选本对话信任后继续', async (t) => {
  const f = await fixture(t);
  const policy = execGrantPolicy(f.config, 'direct', undefined);
  f.files.grants.setRelease(SESSION, policy, null);
  const turn = f.turn();
  turn.tools.ctx.execReading = { outside: ['fetch_url https://example.test/a'], workspace: false };
  const paused = await turn.prepare({ program: 'python3', args: ['--version'] });
  assert.equal(paused.event.autoApproved, undefined);
  assert.deepEqual(f.files.grants.release(SESSION, policy).paused, ['fetch_url https://example.test/a']);
  assert.equal(f.hub.decide(paused.event.id, 'deny'), true);
  await paused.result;

  assert.equal(f.files.grants.trustOutside(SESSION, policy), true);
  const card = turn.card();
  const result = turn.call({ program: 'python3', args: ['--version'] });
  assert.equal((await card).release, true);
  assert.equal((await result).isError, false);
  assert.equal(f.files.grants.release(SESSION, policy).paused, null);
});

test('放手模式：策略变化、到期、收回都立即失效，信任跟着失效', async (t) => {
  const f = await fixture(t);
  const { grants } = f.files;
  const policy = execGrantPolicy(f.config, 'direct', undefined);
  grants.setRelease(SESSION, policy, null);
  assert.equal(grants.release(SESSION, 'other-policy'), null);
  assert.equal(grants.release(SESSION, policy), null, '策略不符时已删除');

  grants.setRelease(SESSION, policy, Date.now() - 1);
  assert.equal(grants.release(SESSION, policy), null, '到期');

  grants.setRelease(SESSION, policy, null);
  assert.equal(grants.trustOutside(SESSION, policy), true);
  grants.clearRelease(SESSION);
  assert.equal(grants.release(SESSION, policy), null);
  grants.setRelease(SESSION, policy, null);
  assert.equal(grants.release(SESSION, policy).trustOutside, false, '重新开启后信任不保留');

  grants.clear(SESSION);
  assert.equal(grants.release(SESSION, policy), null, '清空会话时一并清掉');
  grants.setRelease(SESSION, policy, null);
  f.files.revoke();
  assert.equal(grants.release(SESSION, policy), null, '撤销执行权限时一并清掉');
  assert.equal(grants.trustOutside(SESSION, policy), false, '没开放手时不能信任');
});

test('放手模式列表里的文件写成工作区相对路径，工作区外的保持原样', () => {
  const ws = process.platform === 'win32' ? 'C:\\work\\ws' : '/work/ws';
  const inside = process.platform === 'win32' ? 'C:\\work\\ws\\notes\\a.md' : '/work/ws/notes/a.md';
  const outside = process.platform === 'win32' ? 'C:\\other\\b.md' : '/other/b.md';
  assert.equal(describeApproval({ tool: 'write_file', fileChange: { path: inside } }, ws), 'write_file notes/a.md');
  assert.equal(describeApproval({ tool: 'write_file', fileChange: { path: outside } }, ws), `write_file ${outside}`);
  assert.equal(describeApproval({ tool: 'write_file', fileChange: { path: inside } }), `write_file ${inside}`);
  assert.equal(describeApproval({ tool: 'import', fileChanges: [{ path: inside }, { path: outside }] }, ws),
    `导回 notes/a.md、${outside}`);
});

test('放手模式接口：开启、查询、信任、收回，参数校验', () => {
  const grants = new ExecGrants();
  const api = (method, body, query = '') => handleExecReleaseApi(method, `/api/exec/release${query.startsWith('/') ? query : ''}`,
    new URLSearchParams(query.startsWith('/') ? '' : query), body, grants, 'p1');
  assert.equal(api('POST', { session: SESSION, minutes: 3 }).status, 400);
  assert.equal(api('POST', { session: SESSION, minutes: 1441 }).status, 400);
  assert.equal(api('POST', { session: SESSION, minutes: 30.5 }).status, 400);
  assert.equal(api('POST', { session: '', minutes: 30 }).status, 400);
  assert.equal(api('POST', { session: SESSION }, '/trust').status, 409);
  assert.equal(api('GET', undefined, `session=${SESSION}`).json.active, false);
  const started = api('POST', { session: SESSION, minutes: 30 });
  assert.equal(started.status, 200);
  const state = api('GET', undefined, `session=${SESSION}`).json;
  assert.equal(state.active, true);
  assert.ok(state.until > Date.now() + 29 * 60_000);
  assert.equal(state.trustOutside, false);
  assert.equal(api('POST', { session: SESSION }, '/trust').status, 200);
  assert.equal(api('GET', undefined, `session=${SESSION}`).json.trustOutside, true);
  assert.equal(api('POST', { session: SESSION, minutes: null }).json.until, null);
  assert.equal(api('DELETE', undefined, `session=${SESSION}`).status, 204);
  assert.equal(api('GET', undefined, `session=${SESSION}`).json.active, false);
});

test('断网、默认内存的隔离命令不弹确认：留一行「已自动运行」；加内存、读过外部资料照旧问', async (t) => {
  const f = await fixture(t, { autoOffline: true });
  let turn = f.turn();
  const shown = turn.card();
  const result = turn.call({ program: 'python3', args: ['-V'] });
  const card = await shown;
  assert.equal(card.autoApproved, true);
  assert.equal(card.sandboxAuto, true);
  assert.equal(card.sessionGrant, undefined);
  assert.equal((await result).isError, false);
  assert.equal(f.hub.list().length, 0);
  assert.ok(f.logs.some((row) => row.kind === 'auto-approved' && row.result === 'sandbox-offline'));
  // 要更多内存：照旧问
  const bigger = await turn.prepare({ program: 'python3', memory_mb: f.wsl.memoryDefaultMb + 1 });
  assert.equal(bigger.event.autoApproved, undefined);
  assert.equal(f.hub.decide(bigger.event.id, 'deny'), true);
  await bigger.result;
  // 读过外部资料（读后降权）：照旧问
  turn = f.turn({ extraCtx: { execReading: { outside: ['web_search 天气'], workspace: false } } });
  const tainted = await turn.prepare({ program: 'python3', args: ['-V'] });
  assert.equal(tainted.event.autoApproved, undefined);
  assert.equal(f.hub.decide(tainted.event.id, 'deny'), true);
  await tainted.result;
});
