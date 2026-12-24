import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, opendir, rename, rmdir, unlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { validId } from '../sessions/store.mjs';
import { ToolError } from './files.mjs';
import { fileDiff } from './exec-diff.mjs';
import { ExecGrants, fileGrantScope, OUTSIDE_SCOPE } from './exec-grants.mjs';
import { runsByItself } from './exec-danger.mjs';
import { ExecJournal } from './exec-journal.mjs';
import { DEFAULT_EXEC_LIMITS } from './exec-limits.mjs';
import {
  FILE_BYTES, NEW_DIRECTORY_DEPTH, NEW_DIRECTORY_COUNT, digest, directoryId, exactEntry, fileId, inspectDirectory,
  inspectPath, localStat, pathParts, privateExecPath, readVersion, same, stagingName, syncParent
} from './exec-paths.mjs';

const POLICY = 1;
const CHECK_MS = 5000;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** 停止时刻及之后动过。1 ms 是给文件时间精度留的余量 */
async function touchedSince(full, stoppedAt) {
  const { mtimeMs, ctimeMs, birthtimeMs } = await lstat(full);
  return Math.max(mtimeMs, ctimeMs, birthtimeMs) >= stoppedAt - 1;
}
const TURN_ID = /^exec_[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const toolNames = new Set(['write_file', 'edit_file']);

function safeError(error) {
  if (error instanceof ToolError) return error;
  if (error.code === 'ENOENT') return new ToolError('工作区或父目录不存在');
  if (error.code === 'ENOTDIR') return new ToolError('父路径不是目录');
  if (error.code === 'EEXIST') return new ToolError('冲突：目标已存在');
  return new ToolError('文件操作未能完成。请检查工作区、文件系统权限和本轮撤销状态。');
}

function checkWithin(guard = () => {}) {
  const deadline = performance.now() + CHECK_MS;
  return () => {
    guard();
    if (performance.now() >= deadline) throw new ToolError('文件操作检查超过 5 秒');
  };
}

function guardedPath(args) {
  const path = args?.path;
  return typeof path === 'string' && Buffer.byteLength(path) <= 1024 && path.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(path)
    ? { path } : {};
}

export function fileCallRecord(name, args) {
  if (toolNames.has(name)) return { tool: name, input: guardedPath(args) };
  if (name === 'call_tool' && toolNames.has(args?.name)) {
    return { tool: args.name, input: { name: args.name, arguments: guardedPath(args.arguments) } };
  }
  return null;
}

function textBytes(text) {
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) {
    throw new ToolError('只接受有效 UTF-8 文本，不允许 NUL 字符');
  }
  if (Buffer.byteLength(text) > FILE_BYTES) throw new ToolError('文本超过 1 MiB');
  return Buffer.from(text, 'utf8');
}

function replaceText(bytes, oldText, newText) {
  const needle = textBytes(oldText);
  let insert = textBytes(newText);
  if (!needle.length) throw new ToolError('old_text 不能为空');
  try {
    UTF8.decode(bytes);
    if (bytes.includes(0)) throw new Error();
  } catch {
    throw new ToolError('目标必须是有效的 UTF-8 文本文件');
  }
  const start = bytes.subarray(0, BOM.length).equals(BOM) ? BOM.length : 0;
  const includesBom = start > 0 && needle.subarray(0, BOM.length).equals(BOM);
  const index = bytes.indexOf(needle, includesBom ? 0 : start);
  if (index < 0) throw new ToolError('冲突：old_text 匹配 0 处');
  if (bytes.indexOf(needle, index + 1) !== -1) throw new ToolError('冲突：old_text 匹配多处');
  // read_file 保留文件开头的 BOM。匹配到它时也保留该文件的编码标记。
  if (includesBom && index === 0 && !insert.subarray(0, BOM.length).equals(BOM)) insert = Buffer.concat([BOM, insert]);
  const size = bytes.length - needle.length + insert.length;
  if (size > FILE_BYTES) throw new ToolError('编辑后的文件超过 1 MiB');
  return Buffer.concat([bytes.subarray(0, index), insert, bytes.subarray(index + needle.length)], size);
}

/** 放手模式自动批准时，回复下方列出的一行：工具名加文件路径或命令 */
/** 工作区里的文件写成相对路径（用 / 分隔），工作区外或没给工作区时保持原样 */
function shortPath(path, workspace) {
  if (!workspace || typeof path !== 'string') return path;
  const rel = relative(workspace, path);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split('\\').join('/') : path;
}

export function describeApproval(info, workspace) {
  if (info.fileChange?.path) return `${info.tool} ${shortPath(info.fileChange.path, workspace)}`;
  if (info.fileChanges?.length) {
    const paths = info.fileChanges.map(({ path }) => shortPath(path, workspace));
    return `导回 ${paths.slice(0, 3).join('、')}${paths.length > 3 ? ` 等 ${paths.length} 个文件` : ''}`;
  }
  if (info.command) {
    const text = [info.command.program, ...(info.command.args ?? [])].join(' ');
    return `${info.tool} ${text.length > 120 ? `${text.slice(0, 120)}…` : text}`;
  }
  return String(info.tool ?? '');
}

export class ExecFiles {
  constructor({ dataDir, protectedPaths = [], limits } = {}) {
    this.dataDir = realpathSync(dataDir);
    this.protectedPaths = [dataDir, ...protectedPaths].filter(Boolean).flatMap((path) => {
      const full = resolve(path);
      try { return [full, realpathSync(full)]; } catch { return [full]; }
    });
    try {
      this.journal = new ExecJournal(this.dataDir, limits);
    } catch {
      this.journal = null;
    }
    this.scope = new AbortController();
    this.grants = new ExecGrants();
    this.active = new Set();
    this.finishing = new Map(); // 进行中的轮次 → 收尾时兑现的 Promise
    this.queue = Promise.resolve();
  }

  async locked(work) {
    const previous = this.queue;
    let release;
    this.queue = new Promise((resolveQueue) => { release = resolveQueue; });
    try {
      await previous;
      return await work();
    } finally {
      release();
    }
  }

  isPrivate(full) {
    return privateExecPath(full, this.dataDir);
  }

  revoke() {
    this.grants.clear();
    this.scope.abort();
    this.scope = new AbortController();
  }

  beginTurn(session, workspace, route, scope, outbound, limits = DEFAULT_EXEC_LIMITS) {
    if (!this.journal || !validId(session) || !scope || scope.aborted ||
        !(route === 'direct' || (route === 'remote' && outbound))) return null;
    const turn = `exec_${randomUUID()}`;
    this.active.add(turn);
    this.finishing.set(turn, Promise.withResolvers());
    return { turn, session, workspace, route, scope, outbound, policy: POLICY, calls: 0, commands: 0, commandMs: 0,
      limits: Object.freeze({ ...limits }), toolQueue: Promise.resolve(), repeatError: null, toolsDisabled: false,
      dispose: () => {
        this.active.delete(turn);
        this.finishing.get(turn)?.resolve();
        this.finishing.delete(turn);
      } };
  }

  /** 等这一轮收尾。用户点停止后页面立刻来问能不能撤销，而结束进程、登记改动还要一两秒。 */
  async turnSettled(turn, timeoutMs = 20_000) {
    const pending = this.finishing.get(turn);
    if (!pending) return;
    let timer;
    await Promise.race([pending.promise, new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
  }

  async inspect(root, path, check, allowMissing) {
    const target = await inspectPath(root, path, this.protectedPaths, check, allowMissing);
    return { target, current: await readVersion(target, check) };
  }

  inspectDirectory(root, path, check) {
    return inspectDirectory(root, pathParts(path), this.protectedPaths, check, true);
  }

  authorize(ctx) {
    const binding = ctx.execTurn;
    if (!ctx.approve || !binding || !this.active.has(binding.turn) || binding.session !== ctx.sessionId ||
        binding.route !== ctx.route || binding.workspace !== ctx.workspace || binding.policy !== POLICY ||
        binding.outbound !== ctx.outbound) {
      throw new ToolError('执行操作需要当前会话的审批通道');
    }
    if (++binding.calls > binding.limits.callsPerTurn) throw new ToolError(`每轮最多 ${binding.limits.callsPerTurn} 次执行调用`);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, binding.scope]) : binding.scope;
    const guard = () => {
      ctx.checkCapability();
      if (signal.aborted || !this.active.has(binding.turn)) throw new ToolError('执行操作已取消');
    };
    // sandboxSafe：断网、默认内存的隔离命令。碰不到真实文件也连不了网，按设置直接放行（写回另有确认）
    const approve = async (info, approvalSignal, scope, autoEligible = true, { sandboxSafe = false, writePaths = [] } = {}) => {
      guard();
      // 本机命令没有隔离，所以正文已归档的外部资料也算；改文件能撤销，隔离命令碰不到真实文件，只看当前还在的。
      const outside = [...new Set([...(ctx.execReading?.outside ?? []),
        ...(info.command?.backend === 'native' ? ctx.execReading?.archived ?? [] : [])])];
      const grant = ctx.execGrantBinding;
      const valid = Boolean(grant && ctx.getExecGrantPolicy?.() === grant.policy);
      const grantable = Boolean(scope && valid &&
        (binding.route === 'remote' || (binding.route === 'direct' && ctx.execLocalGrants === true)));
      // 用户在这个对话里点过「继续放行」，就不再因为读过外部资料而问（2026-12-24 用户定）。
      const cleared = !outside.length || (valid && this.grants.outsideTrusted(grant));
      const matched = grantable && autoEligible && this.grants.matches(grant, scope);
      const release = grant && scope && autoEligible && ctx.getExecGrantPolicy?.() === grant.policy
        ? this.grants.release(grant.session, grant.policy) : null;
      // 命令卡上可以选继续放行。resume：本来就会自动放行，只是因为外部资料停下；new：连同这个程序一起授权。
      const outsideGrant = cleared || !info.command || !grant ? null
        : release || matched ? 'resume' : grantable ? 'new' : null;
      const available = Boolean((grantable && cleared) || outsideGrant);
      // 读过外部资料后，改文件可以「这一轮都允许」（2026-12-22 用户定）。
      // 命令、会被自动执行的文件不算；本机模型没开会话授权时照旧每次都问。
      const canGrant = grant && ctx.getExecGrantPolicy?.() === grant.policy &&
        (binding.route === 'remote' || ctx.execLocalGrants === true || release);
      const turnGrant = Boolean(!cleared && canGrant && writePaths.length && !writePaths.some(runsByItself));
      const card = {
        ...info,
        ...(binding.outbound ? { outbound: binding.outbound } : {}),
        ...(available ? { sessionGrant: scope } : {}),
        ...(outsideGrant ? { outsideGrant } : {}),
        ...(turnGrant ? { turnGrant: true } : {}),
        ...(outside.length
          ? { outsideSources: outside.slice(0, 5), outsideRemaining: Math.max(0, outside.length - 5) }
          : ctx.execReading?.workspace ? { readWorkspace: true } : {})
      };
      const auto = (result, extra = {}) => {
        if (approvalSignal.aborted) return 'cancelled';
        const { sessionGrant: _, turnGrant: __, outsideGrant: ___, ...preview } = card;
        ctx.mcpSend?.({ ...preview, type: 'x_approval', id: `apr_${randomUUID()}`, autoApproved: true, ...extra });
        try {
          ctx.store?.logToolCall?.({ kind: 'auto-approved', name: info.tool, result, sessionId: binding.session });
        } catch {
          console.error('自动审批日志写入失败');
        }
        return 'once';
      };
      if (sandboxSafe && ctx.execAutoOffline === true && cleared) return auto('sandbox-offline', { sandboxAuto: true });
      // 放手模式：可授权的操作当作已授权；对话里有外部资料且用户没选「本对话信任」时暂停，照常询问
      if (release && (cleared || release.trustOutside)) {
        const result = auto('release', { release: true });
        if (result === 'once') {
          this.grants.notePaused(grant.session, []);
          ctx.releaseLog?.push(describeApproval(info, ctx.workspace));
        }
        return result;
      }
      if (release) this.grants.notePaused(grant.session, outside);
      if (turnGrant && binding.turnWrites === grant.policy) return auto('turn-grant');
      if (matched && cleared) return auto('auto-approved');
      const decision = await ctx.approve(card, approvalSignal);
      if (decision === 'allow_turn') {
        if (!turnGrant || approvalSignal.aborted || ctx.getExecGrantPolicy() !== grant.policy) return 'cancelled';
        guard();
        binding.turnWrites = grant.policy;
        return 'once';
      }
      if (decision !== 'allow_session') return decision;
      if (!available || approvalSignal.aborted || ctx.getExecGrantPolicy() !== grant.policy) return 'cancelled';
      guard();
      if (outsideGrant) {
        if (!this.grants.add(grant, OUTSIDE_SCOPE)) return 'cancelled';
        this.grants.notePaused(grant.session, []);
        if (outsideGrant === 'resume') return 'once';
      }
      return this.grants.add(grant, scope) ? 'once' : 'cancelled';
    };
    return { binding, signal, guard, approve };
  }

  proposal(binding, target, current, next) {
    return { binding, target, current, next, hash: digest(next), preview: fileDiff(target.rel, current.bytes, next) };
  }

  async createDirectory(binding, path, parents, check, created) {
    const target = await this.inspectDirectory(binding.workspace, path, check);
    if (!same(target.dirs, parents) || !same(target.missing, [path])) {
      throw new ToolError('冲突：批准前的目录已变化，请重新预览');
    }
    if (this.journal.pendingDirectories().some((row) => row.root === target.root && row.path === path)) {
      throw new ToolError('有尚未核对的目录记录，请先检查本轮撤销状态');
    }
    check();
    this.journal.beginDirectory(binding, target);
    let stat;
    try {
      await mkdir(target.full);
      const after = await this.inspectDirectory(binding.workspace, path, checkWithin());
      if (!after.stat || !same(after.dirs.slice(0, -1), parents)) throw new ToolError('无法确认新目录身份');
      stat = after.stat;
      await syncParent(target.full);
    } catch (error) {
      await this.reconcileDirectory({ root: target.root, turn: binding.turn, policy: binding.policy, path,
        parents: JSON.stringify(parents), identity: null, state: 'creating' });
      throw error;
    }
    this.journal.finishDirectory(binding.turn, path, 'created', directoryId(stat));
    created.set(path, { id: fileId(stat), identity: directoryId(stat), parents: [...parents] });
  }

  directoryPlan(target, actual, created) {
    const parents = [...target.dirs];
    const missing = [];
    for (const path of target.missing) {
      const known = created.get(path);
      if (known && !missing.length && same(known.parents, parents)) parents.push(known.id);
      else missing.push(path);
    }
    if (!same(actual.dirs, parents) || !same(actual.missing, missing)) {
      throw new ToolError('冲突：批准前的路径或文件已变化，请重新预览');
    }
    return missing;
  }

  async createMissing(binding, actual, missing, check, created) {
    const parents = [...actual.dirs];
    for (const path of missing) {
      await this.createDirectory(binding, path, parents, check, created);
      parents.push(created.get(path).id);
    }
    return parents;
  }

  writeDirectory(binding, target, guard, created) {
    return this.locked(async () => {
      const check = checkWithin(guard);
      check();
      this.journal.sweep();
      const actual = await this.inspectDirectory(binding.workspace, target.rel, check);
      const missing = this.directoryPlan(target, actual, created);
      await this.createMissing(binding, actual, missing, check, created);
    });
  }

  /**
   * 信任模式：本机命令运行前后各扫一次工作区，把改动记进本轮日志，「撤销本轮」照常可用。
   * 返回给模型和卡片看的改动清单 [{ path, reason }]。
   */
  /** stoppedAt：命令被停止或超时的时刻。此后动过的文件可能是用户自己改的，只报告，不登记撤销。 */
  recordNativeChanges(binding, before, after, check, stoppedAt = null) {
    return this.locked(async () => {
      const reports = [];
      // 任一次扫描跳过的目录，两边都不比，免得把没扫到的文件当成新增或删除
      const skipped = [...(before.skippedDirs ?? []), ...(after.skippedDirs ?? [])].map(({ path }) => path);
      const inSkipped = (path) => skipped.some((dir) => path === dir || path.startsWith(`${dir}/`));
      const beforeLarge = before.large ?? new Map();
      const afterLarge = after.large ?? new Map();
      const paths = [...new Set([...before.files.keys(), ...after.files.keys(), ...beforeLarge.keys(), ...afterLarge.keys()])]
        .filter((path) => !inSkipped(path)).sort();
      for (const path of paths) {
        const old = before.files.get(path);
        const now = after.files.get(path);
        const oldLarge = beforeLarge.get(path);
        const nowLarge = afterLarge.get(path);
        if (oldLarge || nowLarge) {
          // 大文件只记了大小和修改时间：没变就跳过，变了只报告，撤销不覆盖
          if (oldLarge && nowLarge && same(oldLarge, nowLarge)) continue;
          const kind = !(old || oldLarge) ? '已新增' : !(now || nowLarge) ? '已删除' : '已修改';
          reports.push({ path, reason: `${kind}（大文件，撤销不覆盖）` });
          continue;
        }
        if (old && now && same(old.state, now.state)) continue;
        const kind = !old ? '已新增' : !now ? '已删除' : '已修改';
        try {
          check();
          const { target, current } = await this.inspect(binding.workspace, path, check, true);
          // 扫描之后又变了：是别的窗口或用户改的，不能算到命令头上，不然撤销会盖掉
          if (!target.missing.length && !same(current.state ?? null, now?.state ?? null)) {
            reports.push({ path, reason: `${kind}（命令结束后又被改动，撤销不覆盖）` });
            continue;
          }
          if (target.missing.length) {
            reports.push({ path, reason: `${kind}（父目录也被删除，撤销不覆盖）` });
            continue;
          }
          // 放在读取之后查：读取以后再被改动的，撤销时的冲突检查会拦下
          // 文件已经没了就看上级目录的时间：删除会更新它。目录里别的改动也会，这时宁可少撤
          if (stoppedAt !== null) {
            if (await touchedSince(current.state ? target.full : dirname(target.full), stoppedAt)) {
              reports.push({ path, reason: `${kind}（停止后还有改动，撤销不覆盖）` });
              continue;
            }
          }
          const original = old ? { bytes: old.bytes, state: old.state, mode: old.mode } : null;
          const result = this.journal.recordExternal(binding, target, original, current.state);
          reports.push({ path, reason: result === 'conflict' ? `${kind}（与本轮之前的写入冲突）` : kind });
        } catch (error) {
          reports.push({ path, reason: `${kind}（撤销不覆盖：${safeError(error).message}）` });
        }
      }
      const added = [...after.directories.keys()].filter((path) => path !== '.' && !before.directories.has(path) && !inSkipped(path))
        .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
      for (const path of added) {
        try {
          check();
          const target = await this.inspectDirectory(binding.workspace, path, check);
          if (!target.stat) throw new ToolError('目录已不存在');
          if (stoppedAt !== null && await touchedSince(join(binding.workspace, ...path.split('/')), stoppedAt)) {
            reports.push({ path: `${path}/`, reason: '已新建目录（停止后还有改动，撤销不覆盖）' });
            continue;
          }
          this.journal.recordExternalDirectory(binding, target, target.dirs.slice(0, -1), directoryId(target.stat));
          reports.push({ path: `${path}/`, reason: '已新建目录' });
        } catch (error) {
          reports.push({ path: `${path}/`, reason: `已新建目录（撤销不覆盖：${safeError(error).message}）` });
        }
      }
      for (const path of [...before.directories.keys()].filter((path) => path !== '.' && !after.directories.has(path) && !inSkipped(path))) {
        reports.push({ path: `${path}/`, reason: '已删除目录（撤销不恢复目录）' });
      }
      return reports;
    });
  }

  async writeProposal({ binding, target, current, next, hash }, guard, created = new Map()) {
    await this.locked(async () => {
      const recheck = checkWithin(guard);
      recheck();
      this.journal.sweep();
      let verified;
      try {
        verified = await this.inspect(binding.workspace, target.rel, recheck, target.missing.length > 0);
      } catch (error) {
        guard();
        throw new ToolError(`冲突：批准后的路径或文件无法复验。 ${safeError(error).message}`);
      }
      const entry = this.journal.entry(binding.turn, target.rel);
      if (entry && (entry.pending || entry.state !== 'written' ||
          !same(JSON.parse(entry.dirs), target.dirs) || !same(JSON.parse(entry.last), verified.current.state))) {
        throw new ToolError('冲突：文件与本轮最后写入的版本不一致');
      }
      const missing = this.directoryPlan(target, verified.target, created);
      if (verified.current.stamp !== current.stamp ||
          !same(verified.current.state, current.state)) {
        throw new ToolError('冲突：批准前的路径或文件已变化，请重新预览');
      }
      const createdHere = new Map();
      try {
        if (missing.length) {
          const parents = await this.createMissing(binding, verified.target, missing, recheck, createdHere);
          verified = await this.inspect(binding.workspace, target.rel, recheck);
          if (!same(verified.target.dirs, parents) || verified.current.state) {
            throw new ToolError('冲突：提交前文件或路径已变化');
          }
        }
        await this.commit(binding, verified.target, verified.current, next, current.mode, 'write', hash, recheck);
        for (const [path, directory] of createdHere) created.set(path, directory);
      } catch (error) {
        // 待核对的文件记录还需要原父目录。
        if (createdHere.size && !this.journal.entry(binding.turn, target.rel)?.pending) {
          for (const [path, { identity, parents }] of [...createdHere].reverse()) {
            try {
              await this.removeDirectory(binding.turn, binding.workspace, { path, identity, parents: JSON.stringify(parents) }, checkWithin());
            } catch { /* 目录留在日志中，供用户撤销或核对冲突。 */ }
          }
        }
        throw error;
      }
    });
  }

  async run(action, args, ctx) {
    const text = action === 'write_file' ? [args.content] : [args.old_text, args.new_text];
    if (text.some((value) => ctx.boundary?.containsMarker(value))) {
      throw new ToolError('参数里含有工作台的包裹标记或当前外部资料编号，只用文件原文');
    }
    const { binding, signal, guard, approve } = this.authorize(ctx);
    try {
      const check = checkWithin(guard);
      check();
      const { target, current } = await this.inspect(binding.workspace, args.path, check, action === 'write_file');
      if (action === 'write_file' && current.state) throw new ToolError('目标已存在，不能新建');
      if (action === 'edit_file' && !current.state) throw new ToolError('目标文件不存在');
      const next = action === 'write_file' ? textBytes(args.content) : replaceText(current.bytes, args.old_text, args.new_text);
      if (current.bytes?.equals(next)) return { content: `内容未变化 ${target.rel}` };
      if (ctx.boundary?.containsMarker(next.toString('utf8'))) {
        throw new ToolError('写入结果含有当前外部资料编号');
      }
      const proposal = this.proposal(binding, target, current, next);
      const { diff, added, removed } = proposal.preview;
      check();
      const decision = await approve({
        server: '工作区文件', tool: action, allowAlways: false, toolCallId: ctx.toolCallId, session: binding.session,
        fileChange: { path: target.full, diff, added, removed },
        ...(target.missing.length ? { directories: target.missing } : {})
      }, signal, fileGrantScope([target.rel], target.missing), true, { writePaths: [target.rel] });
      if (decision !== 'once') {
        const status = decision === 'timeout' ? '审批超时' : decision === 'deny' ? '用户拒绝' : '操作已取消';
        return { content: status, isError: true, denied: decision };
      }

      await this.writeProposal(proposal, guard);
      const status = action === 'write_file' ? '已新建' : '已修改';
      return {
        content: `${status} ${target.rel}（+${added} −${removed}）`,
        fileLog: { added, removed }
      };
    } catch (error) {
      throw safeError(error);
    }
  }

  async commit(binding, target, current, next, mode, action, hash, check) {
    const id = randomUUID();
    const pending = {
      id, action, before: current.state, after: next === null ? null : { id: null, hash, modified: null },
      temp: next === null ? null : stagingName(id)
    };
    const record = { turn: binding.turn, root: target.root, policy: binding.policy, path: target.rel, dirs: JSON.stringify(target.dirs) };
    check();
    const unresolved = this.journal.pending().some((row) => row.root === target.root && row.path === target.rel);
    if (unresolved) throw new ToolError('有尚未核对的写入记录，请先检查本轮撤销状态');
    this.journal.begin(binding, target, current, pending);
    let failure;
    try {
      if (pending.temp) {
        const temp = join(target.parent, pending.temp);
        const file = await open(temp, 'wx', mode ?? 0o666);
        try {
          const stat = await file.stat({ bigint: true });
          if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) throw new ToolError('无法确认暂存文件身份');
          pending.after.id = fileId(stat);
          this.journal.seal(binding.turn, target.rel, pending);
          if (mode !== null && process.platform !== 'win32') await file.chmod(mode);
          await file.writeFile(next);
          await file.sync();
        } finally {
          await file.close();
        }
        const stat = await localStat(temp);
        if (fileId(stat) !== pending.after.id) throw new ToolError('暂存文件身份已变化');
        pending.after.modified = String(stat.mtimeNs);
        this.journal.seal(binding.turn, target.rel, pending);
      }
      const latest = await this.inspect(target.root, target.rel, check);
      if (!same(latest.target.dirs, target.dirs) || latest.current.stamp !== current.stamp ||
          !same(latest.current.state, current.state)) throw new ToolError('冲突：提交前文件或路径已变化');
      check();
      if (!pending.temp) await unlink(target.full);
      else if (current.state) await rename(join(target.parent, pending.temp), target.full);
      else await link(join(target.parent, pending.temp), target.full);
    } catch (error) {
      failure = error;
    }
    const outcome = await this.reconcile({ ...record, pending: JSON.stringify(pending) });
    if (outcome === 'committed') return;
    if (outcome === 'conflict') throw new ToolError('冲突：文件或暂存路径已变化，请检查本轮撤销状态');
    if (failure) throw failure;
    throw new ToolError('无法确认文件是否已提交，请检查本轮撤销状态');
  }

  async reconcile(row) {
    const pending = JSON.parse(row.pending);
    const check = checkWithin();
    let outcome;
    try {
      if (row.policy !== POLICY) throw new ToolError('写入策略已变化');
      let target = await inspectPath(row.root, row.path, this.protectedPaths, check);
      if (!same(JSON.parse(row.dirs), target.dirs)) throw new ToolError('路径身份已变化');
      if (pending.temp) {
        const temp = join(target.parent, pending.temp);
        const stat = await exactEntry(target.parent, pending.temp, check) ? await localStat(temp) : null;
        if (stat) {
          const expectedLinks = target.stat && fileId(target.stat) === pending.after.id ? 2n : 1n;
          if (!stat.isFile() || fileId(stat) !== pending.after.id || stat.nlink !== expectedLinks) {
            throw new ToolError('无法确认暂存文件身份');
          }
          await unlink(temp);
          target = await inspectPath(row.root, row.path, this.protectedPaths, check);
          if (!same(JSON.parse(row.dirs), target.dirs)) throw new ToolError('路径身份已变化');
        }
      }
      const current = await readVersion(target, check);
      await syncParent(target.full);
      if (same(current.state, pending.after)) outcome = 'committed';
      else if (same(current.state, pending.before)) outcome = 'not_committed';
      else outcome = 'conflict';
    } catch (error) {
      if (!(error instanceof ToolError) && !['ENOENT', 'ENOTDIR'].includes(error.code)) return 'pending';
      outcome = 'conflict';
    }
    this.journal.finish(row.turn, row.path, pending, outcome);
    return outcome;
  }

  async reconcileDirectory(row) {
    let state;
    try {
      if (row.policy !== POLICY) throw new ToolError('写入策略已变化');
      const target = await this.inspectDirectory(row.root, row.path, checkWithin());
      const parents = JSON.parse(row.parents);
      if (same(target.missing, [row.path]) && same(target.dirs, parents)) {
        await syncParent(target.full);
        state = row.state === 'creating' ? 'untouched' : 'undone';
      } else if (row.state === 'removing' && target.stat && same(target.dirs.slice(0, -1), parents) &&
          directoryId(target.stat) === row.identity) {
        state = 'created';
      } else {
        state = 'conflict';
      }
    } catch (error) {
      if (!(error instanceof ToolError) && !['ENOENT', 'ENOTDIR'].includes(error.code)) return;
      state = 'conflict';
    }
    this.journal.finishDirectory(row.turn, row.path, state, row.identity);
    return state;
  }

  async undoDirectoryTarget(workspace, entry, check) {
    const target = await this.inspectDirectory(workspace, entry.path, check);
    if (!target.stat || directoryId(target.stat) !== entry.identity ||
        !same(target.dirs.slice(0, -1), JSON.parse(entry.parents))) {
      throw new ToolError('当前目录已变化');
    }
    return target;
  }

  async removeDirectory(turn, workspace, entry, check) {
    const target = await this.undoDirectoryTarget(workspace, entry, check);
    check();
    this.journal.finishDirectory(turn, entry.path, 'removing', entry.identity);
    try {
      await rmdir(target.full);
      await syncParent(target.full);
    } catch (error) {
      const state = await this.reconcileDirectory({ root: target.root, turn, policy: POLICY, ...entry, state: 'removing' });
      if (state === 'undone') return;
      if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') throw new ToolError('目录不为空，已保留');
      throw error;
    }
    this.journal.finishDirectory(turn, entry.path, 'undone', entry.identity);
  }

  recover() {
    return this.locked(async () => {
      for (const row of this.journal.pending()) await this.reconcile(row);
      for (const row of this.journal.pendingDirectories()) await this.reconcileDirectory(row);
      this.journal.sweep();
    });
  }

  /** 会话删除：它的撤销记录和文件备份一起删。正在撤销或登记的先做完，免得只做一半。 */
  async forgetSession(...sessions) {
    if (!this.journal) return;
    const gone = sessions.filter(validId);
    for (const session of gone) this.journal.deleted.add(session);
    // 现在就记下是哪几轮：排队时同编号的会话可能又存进来，旧的照删，新的不动
    const old = gone.flatMap((session) => this.journal.turns(session));
    if (!gone.length) return;
    await this.locked(() => {
      const late = gone.filter((session) => this.journal.deleted.has(session)).flatMap((session) => this.journal.turns(session));
      this.journal.forgetTurns([...new Set([...old, ...late])]);
    });
  }

  /** 同一编号的会话又存进来了（恢复、导入） */
  rememberSession(session) {
    this.journal?.deleted.delete(session);
  }

  /** 清掉会话已经不在的备份：导入替换了历史，或上次删到一半程序就退出了。exists(会话) 说还在不在。 */
  async forgetMissing(exists, among = this.journal?.sessions() ?? []) {
    await this.forgetSession(...among.filter((session) => !exists(session)));
  }

  /** 退出前等进行中的回合收尾，登记好已经做的改动 */
  async settled(timeoutMs) {
    let timer;
    await Promise.race([
      Promise.all([...this.finishing.values()].map(({ promise }) => promise)).then(() => this.queue),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })
    ]);
    clearTimeout(timer);
  }

  hasChanges(turn, session) {
    if (!this.journal || !TURN_ID.test(turn) || !validId(session) || this.journal.deleted.has(session)) return false;
    const round = this.journal.round(turn);
    return Boolean(round && round.session === session && round.expires > Date.now() &&
      (this.journal.entries(turn).some(({ state, pending }) => state === 'written' || state === 'conflict' || pending) ||
        this.journal.directories(turn).some(({ state }) => state !== 'undone')));
  }

  async undo(turn, session, workspace, confirmation, scope = this.scope.signal) {
    if (!TURN_ID.test(turn) || !validId(session)) throw new ToolError('会话或轮次编号无效');
    if (!this.journal) throw new ToolError('文件快照存储不可用');
    return this.locked(async () => {
      this.journal.sweep();
      const round = this.journal.round(turn);
      if (!round || round.session !== session) return { entries: [] };
      if (this.active.has(turn)) throw new ToolError('请等待本轮回复结束后再撤销');
      for (const row of this.journal.pending()) if (row.turn === turn) await this.reconcile(row);
      for (const row of this.journal.pendingDirectories()) if (row.turn === turn) await this.reconcileDirectory(row);
      const records = this.journal.entries(turn).filter(({ state, pending }) => state !== 'untouched' || pending);
      const directories = this.journal.directories(turn);
      const token = digest(JSON.stringify([records, directories]));
      // The confirmation acknowledges the displayed candidates. It authenticates no paths.
      const entries = await this.undoEntries(round, records, workspace);
      const directoryEntries = await this.undoDirectoryEntries(round, directories, workspace, entries);
      entries.push(...directoryEntries);
      const eligible = entries.filter(({ action }) => ['restore', 'delete', 'deleteDirectory'].includes(action));
      const confirm = digest(JSON.stringify({ token, paths: eligible.map(({ path }) => path) }));
      if (confirmation === undefined) return { entries, confirm };
      if (!/^[a-f0-9]{64}$/.test(confirmation)) throw new ToolError('需要有效的撤销预览编号');
      // Reconstruct which subset the user saw. A changed preview requires new confirmation.
      if (confirmation !== confirm) return { entries, confirm, changed: true };
      for (const item of eligible) {
        const { path, action } = item;
        try {
          const check = checkWithin(() => {
            if (scope.aborted) throw new ToolError('工作区或路由已变化');
          });
          if (action === 'deleteDirectory') {
            const entry = directories.find((row) => row.path === path.slice(0, -1));
            await this.removeDirectory(turn, round.root, entry, check);
            item.action = 'deleted';
            continue;
          }
          const entry = records.find((row) => row.path === path);
          const { target, current } = await this.inspect(round.root, path, check);
          if (!same(target.dirs, JSON.parse(entry.dirs)) || !same(current.state, JSON.parse(entry.last))) {
            throw new ToolError('当前文件已变化');
          }
          const original = this.journal.original(turn, path);
          if (original !== null && digest(original) !== entry.originalHash) throw new ToolError('快照摘要不一致');
          await this.commit({ turn, session, policy: POLICY }, target, current, original, entry.originalMode,
            'undo', entry.originalHash, check);
          item.action = action === 'restore' ? 'restored' : 'deleted';
        } catch (error) {
          item.action = 'conflict';
          item.reason = safeError(error).message;
        }
      }
      return { entries };
    });
  }

  async undoEntries(round, records, workspace) {
    const entries = [];
    for (const entry of records) {
      const { path, state, pending, originalHash } = entry;
      const item = { path, action: state === 'undone' ? 'undone' : 'conflict' };
      entries.push(item);
      if (state === 'undone') continue;
      try {
        if (round.policy !== POLICY || !workspace) throw new ToolError('工作区或执行策略已变化');
        if (pending || state === 'conflict') throw new ToolError('写入记录有未解决的冲突');
        const { target, current } = await this.inspect(workspace, path, checkWithin());
        if (target.root !== round.root) throw new ToolError('请先选回本轮的工作区');
        if (!same(target.dirs, JSON.parse(entry.dirs)) || !same(current.state, JSON.parse(entry.last))) {
          throw new ToolError('当前文件已变化');
        }
        item.action = originalHash === null ? 'delete' : 'restore';
      } catch (error) {
        item.reason = safeError(error).message;
      }
    }
    return entries;
  }

  async undoDirectoryEntries(round, directories, workspace, files) {
    const removing = new Set(files.filter(({ action }) => action === 'delete').map(({ path }) => path));
    const entries = [];
    for (const entry of directories) {
      const { path, state } = entry;
      const item = { path: `${path}/`, action: state === 'undone' ? 'undone' : 'conflict' };
      entries.push(item);
      if (state === 'undone') continue;
      try {
        if (round.policy !== POLICY || !workspace) throw new ToolError('工作区或执行策略已变化');
        if (state !== 'created') throw new ToolError('目录记录有未解决的冲突');
        const check = checkWithin();
        const target = await this.undoDirectoryTarget(workspace, entry, check);
        if (target.root !== round.root) throw new ToolError('请先选回本轮的工作区');
        const children = await opendir(target.full);
        for await (const child of children) {
          check();
          if (!removing.has(`${path}/${child.name}`)) throw new ToolError('撤销文件后目录仍不为空，保留该目录');
        }
        removing.add(path);
        item.action = 'deleteDirectory';
      } catch (error) {
        item.reason = safeError(error).message;
      }
    }
    return entries;
  }
}

export const execTools = [...toolNames].map((name) => {
  const edit = name === 'edit_file';
  const properties = edit
    ? { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }
    : { path: { type: 'string' }, content: { type: 'string' } };
  return {
    name, group: 'files', core: true, capability: 'write', readOnly: false, privateFileCall: true,
    description: edit
      ? '在工作区编辑 UTF-8 文本，old_text 必须按原字节恰好匹配一处。保留原 BOM 和未修改部分。每次需用户审批。'
      : `在工作区用相对路径新建 UTF-8 文本（最多 1 MiB），不能覆盖。可同时新建缺少的父目录，每次最多 ${NEW_DIRECTORY_DEPTH} 层、${NEW_DIRECTORY_COUNT} 个，审批卡会列出。`,
    parameters: { type: 'object', properties, required: Object.keys(properties) },
    async run(args, ctx) { return ctx.execFiles.run(name, args, ctx); }
  };
});
