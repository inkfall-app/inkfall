import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { matchProfile } from './profiles.mjs';
import { rules } from './supervisor-policy.mjs';

export class RunError extends Error {}
export function check(ok, reason) {
  if (!ok) throw new RunError(reason);
}

const snapshots = new WeakMap();
const scores = new WeakMap();
const digest = (fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const empty = () => ({ runs: 0, delivered: 0, accepted: 0, reworked: 0, failed: 0, unknown: 0 });
function history(config, member, docs) {
  if (!scores.has(config)) scores.set(config, new Map());
  const book = scores.get(config);
  const key = digest([member.path, docs]);
  if (!book.has(key)) book.set(key, empty());
  return book.get(key);
}

// Instance-only counters. No tasks, outputs, paths or conversation IDs are stored in the scorecard.
export function record(config, member, docs, outcome, reworked, delivered) {
  const score = history(config, member, docs);
  score.runs++;
  if (delivered) score.delivered++;
  score[outcome]++;
  if (reworked) score.reworked++;
}

function identity({ config, manager }) {
  const current = manager.status();
  return digest([config.route, config.remote.baseUrl, config.remote.model, config.llama.host,
    config.llama.port, config.llama.exe, config.modelsDir, current.state, current.ownedByUs,
    current.pid, current.startedAt, current.params?.model]);
}

export async function discover(deps) {
  const { config, manager, inventory, profiles } = deps;
  const before = identity(deps);
  const status = manager.status();
  const running = status.state === 'running' && status.ownedByUs && !!status.params?.model;
  const idle = ['stopped', 'error'].includes(status.state) && !status.ownedByUs;
  const remote = config.remote;
  const host = remote.host || '';
  const cloud = remote.model || '';
  let reason = deps.closing() ? '工作台正在退出'
    : config.route !== 'direct' ? '请先把普通对话切回本地直连'
    : !remote.configured || !host || !cloud ? '请在外部接口设置中保存地址和主管模型'
    : config.llama.host !== '127.0.0.1' || (!idle && !running) ? '本地服务已占用或正在切换，不接管其他实例' : '';
  let files = [];
  if (running) files = [{ path: status.params.model }];
  else if (idle) {
    try {
      // Reuse the workbench's model catalog. The caller never provides a file path.
      files = (await inventory()).filter(file => !manager.startConfigError({ model: file.path }));
    } catch { reason = '读取模型列表失败，请检查本地设置'; }
  }
  if (!files.length && !reason) reason = '请先在工作台设置本地引擎和模型目录';
  if (before !== identity(deps)) reason = '模型状态已变化，请刷新';
  const members = files.map(({ path }, i) => {
    const caps = matchProfile(profiles, path).capabilities;
    return {
      id: `M${i + 1}`, path, name: basename(path), tools: caps.tools,
      context: Math.min(caps.contextLength, running ? status.params.ctx || config.llama.ctx : config.llama.ctx),
      text: { ...history(config, { path }, false) }, docs: { ...history(config, { path }, true) }
    };
  });
  const target = digest([before, members.map(m => m.path)]);
  snapshots.set(config, { target, members, before, running, reason, remote, engine: config.llama });
  return {
    target, host, cloud, ready: !reason, reason, running, rules,
    local: running ? members[0].name : '',
    members: members.map(({ path, ...properties }) => properties)
  };
}

export function getTeam(deps, input) {
  const snapshot = snapshots.get(deps.config);
  check(snapshot && snapshot.target === input.target && !snapshot.reason && !deps.closing()
    && snapshot.remote === deps.config.remote && snapshot.engine === deps.config.llama
    && snapshot.before === identity(deps), '模型或接口已变更，请刷新并重新确认');
  check(snapshot.running || input.launch === true, '尚未允许本次启动模型');
  const docs = input.materials.length > 0;
  const members = snapshot.members.filter(m => (input.worker === 'auto' || input.worker === m.id) && (!docs || m.tools));
  check(members.length, '没有匹配的执行者，资料任务需要支持工具的模型');
  return {
    ...snapshot, members,
    // Projection used for planning. Never send an actual model name, persistent ID, filename or path.
    candidates: members.map(m => ({ id: m.id, tools: m.tools, context: m.context, history: docs ? m.docs : m.text }))
  };
}

// One manager-owned worker per run. Never replace an existing model, or stop another run's child.
export function workerLease(deps, team, signal, emit) {
  const { manager, config } = deps;
  let expected = team.before;
  let started;
  let token;
  function verify() {
    signal.throwIfAborted();
    check(!deps.closing() && expected === identity(deps) && config.remote === team.remote && config.llama === team.engine,
      '模型、接口或服务已变化，已停止派发');
  }
  async function acquire(member) {
    verify();
    if (team.running) return;
    emit({ type: 'phase', text: `正在启动 ${member.name}` });
    await manager.refreshExternal();
    verify();
    check(!manager.startConfigError({ model: member.path }), '本地引擎配置已失效');
    let cancel;
    try {
      const pending = manager.start({ model: member.path });
      token = manager.runToken;
      const initial = manager.status();
      cancel = () => {
        const current = manager.status();
        // Managers without a token must retain the exact same owned status object.
        const same = token !== undefined ? manager.runToken === token : current === initial && current.ownedByUs;
        if (same && current.state === 'starting' && current.params?.model === member.path) {
          void manager.stop().catch(() => {});
        }
      };
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
      started = await pending;
    } catch {
      throw new RunError('本地模型启动失败，请查看工作台的模型日志');
    } finally {
      if (cancel) signal.removeEventListener('abort', cancel);
    }
    expected = identity(deps);
    verify();
    check(started?.state === 'running' && started.ownedByUs && started.params?.model === member.path
      && (token === undefined || manager.runToken === token)
      && started.pid && started.pid === manager.status().pid && config.route === 'direct', '启动的模型与选择不符');
  }
  async function release() {
    if (!started?.pid || !started.ownedByUs || (token !== undefined && manager.runToken !== token)) return;
    const current = manager.status();
    if (current.state !== 'running' || !current.ownedByUs || current.pid !== started.pid ||
        current.startedAt !== started.startedAt || current.params?.model !== started.params.model) return;
    try { await manager.stop(); }
    catch { throw new RunError('任务启动的模型未能释放，请在模型菜单检查'); }
  }
  return { verify, acquire, release };
}
