import { opendir } from 'node:fs/promises';
import defaults from '../config.default.json' with { type: 'json' };
import { ToolError } from './files.mjs';
import {
  FILE_BYTES, NEW_DIRECTORY_COUNT, NEW_DIRECTORY_DEPTH, directoryCountError, directoryDepthError,
  execLocation, fileId, fold, inspectDirectory, localStat, pathParts, readVersion, same
} from './exec-paths.mjs';
import { EXPORT_BYTES, EXPORT_FILES, IMPORT_LIMITS, OUTPUT_BYTES, WslBackendError, visibleText } from './exec-wsl.mjs';
import { cleanWorkbenchLabel } from './untrusted.mjs';
import { fileGrantScope } from './exec-grants.mjs';
import { DEFAULT_COMMAND_MS, DEFAULT_EXEC_LIMITS } from './exec-limits.mjs';
import { HOST_SHELL, HOST_SYSTEM, nativeEnv, nativeLaunch, resolveNativeProgram, runNative } from './exec-native.mjs';
import { classifyNativeCommand } from './exec-danger.mjs';
import { inspectCommand } from './script-check.mjs';

const PROGRAM = /^[A-Za-z0-9._+-]{1,64}$/;
const BLOCKED = new Set(('sudo su doas pkexec systemd-run systemctl mount umount nsenter unshare chroot ' +
  'wsl.exe wslhost.exe wslpath runuser setpriv capsh newuidmap newgidmap machinectl ' +
  'systemd-nspawn busctl dbus-send loginctl').split(' '));
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const EXPORT_REASONS = {
  deleted: '删除暂不导回', binary: '二进制、非 UTF-8 或原文件超出文本快照限额', large: '文件超过 1 MiB',
  link: '链接或重解析路径', non_regular: '非普通文件', path: '路径超限或无效', limit: '超出 64 个文件或 4 MiB 的导回限额'
};
const STATUS = {
  exited: '已退出', signalled: '被信号终止', timeout: '运行超时', cancelled: '已取消',
  oom: '内存超限', startup_failed: '启动失败'
};
const IMPORT_REASONS = new Set([
  ...Object.values(EXPORT_REASONS).map((reason) => `跳过：${reason}`),
  '已导回新增', '已导回修改', '导回审批超时', '用户拒绝导回', '导回已取消',
  '已新增', '已删除', '已修改', '已新建目录', '已删除目录（撤销不恢复目录）',
  '导回路径无效', '导回路径检查超时', '原文件不是可导回的 UTF-8 文本',
  directoryCountError, directoryDepthError, '已导回新建目录', '导回目录未列在隔离副本的新建清单中',
  '导回目录位于排除范围', '冲突：批准前的目录已变化，请重新预览',
  '导回内容含有当前外部资料编号',
  '无法核对导回目标', '导回提交失败，请检查本轮撤销状态', '冲突：文件或父目录在导入后已变化',
  '冲突：批准前的路径或文件已变化，请重新预览', '拒绝链接或重解析路径',
  '冲突：文件与本轮最后写入的版本不一致', '冲突：提交前文件或路径已变化', '目标位于保护路径',
  '路径含绝对路径、..、设备名、数据流名或不安全的路径片段', '拒绝链接、重解析路径或无法确认身份的文件'
]);

const LINGERING = '命令留下的后台进程没能确认结束，可能还在运行。';

export function commandHistoryStatus(content) {
  if (content.length > 128 * 4200) return undefined;
  const lingering = content.endsWith(`\n${LINGERING}`);
  const [status, summary, ...changes] = (lingering ? content.slice(0, -LINGERING.length - 1) : content).split('\n');
  if (!/^(?:已退出（退出码 \d{1,10}）|被信号终止（信号 \d{1,2}）|运行超时|已取消|内存超限|启动失败)，\d{1,7} ms$/u.test(status)) {
    return undefined;
  }
  if (!/^改动 \d{1,5} 项$/u.test(summary)) return status;
  const lines = changes.slice(0, 128).flatMap((line) => {
    const separator = line.lastIndexOf(' · ');
    if (separator < 1 || separator > 4096) return [];
    const path = cleanWorkbenchLabel(line.slice(0, separator), 1024);
    const reason = line.slice(separator + 3);
    const known = IMPORT_REASONS.has(reason) || (reason.startsWith('跳过：') && IMPORT_REASONS.has(reason.slice(3)));
    // 信任模式的改动清单：保留改动类型，括号里的细节不进历史。
    const native = /^(已新增|已删除|已修改|已新建目录|已删除目录)/u.exec(reason)?.[1];
    return path ? [`${path} · ${known ? reason : native ? `${native}${reason === native ? '' : '（详情已省略）'}` : '未导回（详情已省略）'}`] : [];
  });
  const omitted = changes.at(-1);
  if (/^其余 \d{1,5} 项未在回执展开$/u.test(omitted)) lines.push(omitted);
  if (lingering) lines.push(LINGERING);
  return [status, summary, ...lines].join('\n');
}

export function commandCallRecord(name, args) {
  const nested = name === 'call_tool' && args?.name === 'run_command';
  if (name !== 'run_command' && !nested) return null;
  const requested = nested ? args.arguments : args;
  const program = requested?.program;
  const input = {
    ...(typeof program === 'string' && PROGRAM.test(program.split(/[\\/]/).at(-1))
      ? { program: program.split(/[\\/]/).at(-1) } : {}),
    ...(requested?.args === undefined && requested ? { argCount: 0 }
      : Array.isArray(requested?.args) ? { argCount: requested.args.length } : {})
  };
  return { tool: 'run_command', input: nested ? { name: 'run_command', arguments: input } : input };
}

export function validateCommand(input, { memoryDefaultMb, memoryMaxMb, limits = DEFAULT_EXEC_LIMITS } = defaults.exec) {
  const maxMs = limits.commandMaxSeconds * 1000;
  const { program, args = [], cwd = '.', timeout_ms: timeoutMs = Math.min(DEFAULT_COMMAND_MS, maxMs),
    memory_mb: memoryMb = memoryDefaultMb, packages = false } = input;
  if (typeof packages !== 'boolean') throw new ToolError('packages 必须是布尔值');
  if (typeof program !== 'string' || !program.length || program === '.' || program === '..') {
    throw new ToolError('需要提供沙箱程序名或工作副本中的相对路径');
  }
  const bare = PROGRAM.test(program);
  const rel = bare ? program : pathParts(program.replace(/^\.\//, '')).join('/');
  if (!bare && !program.includes('/')) throw new ToolError('程序需要裸名或以 / 分隔的相对路径');
  if (BLOCKED.has(rel.split('/').at(-1).toLowerCase())) {
    throw new ToolError('隔离环境禁止直接调用提权、挂载、系统管理或 WSL 互操作程序');
  }
  if (!Array.isArray(args) || args.length > 64 || args.some((value) =>
    typeof value !== 'string' || !value.isWellFormed() || /[\0\r\n\u0085\u2028\u2029]/u.test(value))) {
    throw new ToolError('args 须为最多 64 个有效字符串，不允许 NUL 或换行');
  }
  if (args.reduce((size, arg) => size + Buffer.byteLength(arg), 0) > 16 * 1024) throw new ToolError('args 超过 16 KiB');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxMs) {
    throw new ToolError(`timeout_ms 必须是 1 到 ${maxMs} 毫秒之间的整数`);
  }
  if (!Number.isInteger(memoryMb) || memoryMb < 256 || memoryMb > memoryMaxMb) {
    throw new ToolError(`memory_mb 必须为 256 到 ${memoryMaxMb} 之间的整数，当前上限 ${memoryMaxMb} MB`);
  }
  return { program: rel, bare, args, cwd: cwd === '.' ? '.' : pathParts(cwd).join('/'), timeoutMs, memoryMb, packages };
}

/**
 * 信任模式「撤销本轮」用的工作区快照上限。和 WSL 导入不同，超限时不整体失败：
 * 大文件只记大小和修改时间（不读内容）；某个顶层目录大到装不下就整个跳过，其余照常。
 * 16 MiB / 128 MiB 和撤销日志的单轮、单工作区上限一致，再大也存不进去。
 */
export const NATIVE_SNAPSHOT_LIMITS = {
  files: 10_000, bytes: 128 * 1024 * 1024, depth: 16, entries: 20_000, directories: 4000, largeFile: 16 * 1024 * 1024
};

/** 信任模式快照里，顶层目录超限时抛出，由外层把这个目录整个跳过。 */
class SubtreeTooLarge extends Error {}

const mib = (value) => `${Math.round(value / 1024 / 1024)} MiB`;

/** 确认过装不下的顶层目录，一段时间内直接跳过，免得每条命令前后都把它数一遍。键是工作区根目录。 */
const SKIP_REMEMBER_MS = 10 * 60 * 1000;
const rememberedSkips = new Map();
function rememberedSkip(root, name) {
  const item = rememberedSkips.get(root)?.get(fold(name));
  return item && performance.now() - item.at < SKIP_REMEMBER_MS ? item.reason : null;
}
function rememberSkip(root, name, reason) {
  if (!rememberedSkips.has(root)) rememberedSkips.set(root, new Map());
  rememberedSkips.get(root).set(fold(name), { reason, at: performance.now() });
}

export async function importWorkspace(workspace, protectedPaths, excludes, check, limits = IMPORT_LIMITS) {
  const root = await inspectDirectory(workspace, [], protectedPaths, check);
  const files = new Map();
  const directories = new Map([['.', root.dirs]]);
  const large = new Map();
  const skippedDirs = [];
  const excluded = { protected: 0, configured: 0, link: 0, nonRegular: 0, unsafe: 0 };
  const names = new Set(excludes.map(fold));
  const snapshot = Boolean(limits.largeFile);
  const entryLimit = limits.entries ?? 12_000;
  const directoryLimit = limits.directories ?? 4000;
  // 快照模式下记下加入顺序，跳过顶层目录时能把它已经加进来的条目退回去
  const added = [];
  let bytes = 0;
  let visited = 0;
  const tooLarge = (message) => snapshot ? new SubtreeTooLarge(message.replace(/，请缩小工作区$/, '')) : new ToolError(message);

  async function walk(parent, parts, dirs, parentId) {
    const entries = new Map();
    const directory = await opendir(parent);
    for await (const entry of directory) {
      check();
      if (++visited > entryLimit) throw tooLarge(`扫描条目超过 ${entryLimit} 个，请缩小工作区`);
      const key = process.platform === 'linux' ? entry.name : fold(entry.name);
      entries.set(key, entries.has(key) ? null : entry);
    }
    for (const entry of entries.values()) {
      check();
      if (!entry) { excluded.unsafe++; continue; }
      if (entry.isSymbolicLink()) { excluded.link++; continue; }
      const rel = [...parts, entry.name].join('/');
      let location;
      try {
        location = execLocation(root.root, pathParts(rel), protectedPaths);
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        excluded[error.message.includes('保护路径') ? 'protected' : 'unsafe']++;
        continue;
      }
      if (entry.isDirectory() && names.has(fold(entry.name))) { excluded.configured++; continue; }
      if (!entry.isFile() && !entry.isDirectory()) { excluded.nonRegular++; continue; }
      if (parts.length >= limits.depth) throw tooLarge(`工作区导入深度超过 ${limits.depth} 层`);
      let stat;
      try { stat = await localStat(location.full); } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        excluded.link++;
        continue;
      }
      if (stat.dev !== root.stat.dev || (stat.isFile() && stat.nlink !== 1n)) { excluded.link++; continue; }
      if (stat.isDirectory() !== entry.isDirectory() || stat.isFile() !== entry.isFile()) {
        throw new ToolError('工作区在导入期间发生变化');
      }
      if (stat.isDirectory()) {
        if (directories.size > directoryLimit) throw tooLarge(`工作区导入目录数超过 ${directoryLimit} 个`);
        const childDirs = [...dirs, fileId(stat)];
        if (!snapshot || parts.length) {
          directories.set(rel, childDirs);
          added.push([directories, rel]);
          await walk(location.full, [...parts, entry.name], childDirs, fileId(stat));
          continue;
        }
        const remembered = rememberedSkip(root.full, entry.name);
        if (remembered) {
          skippedDirs.push({ path: rel, reason: remembered });
          continue;
        }
        const mark = { added: added.length, bytes, visited };
        try {
          directories.set(rel, childDirs);
          added.push([directories, rel]);
          await walk(location.full, [...parts, entry.name], childDirs, fileId(stat));
        } catch (error) {
          if (!(error instanceof SubtreeTooLarge)) throw error;
          for (const [map, key] of added.splice(mark.added)) map.delete(key);
          ({ bytes, visited } = mark);
          skippedDirs.push({ path: rel, reason: error.message });
          rememberSkip(root.full, entry.name, error.message);
        }
        continue;
      }
      if (snapshot && (stat.size > BigInt(limits.largeFile) || stat.size > BigInt(limits.bytes - bytes))) {
        large.set(rel, { size: String(stat.size), modified: String(stat.mtimeNs), id: fileId(stat) });
        added.push([large, rel]);
        continue;
      }
      if (files.size >= limits.files) throw tooLarge(`工作区导入文件数超过 ${limits.files} 个`);
      if (stat.size > BigInt(limits.bytes - bytes)) throw new ToolError(`工作区导入总大小超过 ${mib(limits.bytes)}`);
      const current = await readVersion({ full: location.full, stat }, check, limits.bytes);
      files.set(rel, { path: rel, ...current, dirs, hash: current.state.hash });
      added.push([files, rel]);
      bytes += current.bytes.length;
    }
    if (fileId(await localStat(parent)) !== parentId) throw new ToolError('工作区目录在导入期间发生变化');
  }

  try {
    await walk(root.full, [], root.dirs, fileId(root.stat));
  } catch (error) {
    // 工作区根目录本身超限（不在任何顶层子目录里），只能整体放弃
    if (error instanceof SubtreeTooLarge) throw new ToolError(error.message);
    throw error;
  }
  return { files, directories, large, skippedDirs, summary: { files: files.size, bytes, excluded } };
}

function boundedOutput(encoded, truncated) {
  if (typeof encoded !== 'string' || encoded.length > Math.ceil(OUTPUT_BYTES / 3) * 4 + 4) {
    throw new WslBackendError('WSL2 返回了无效的命令输出');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) throw new WslBackendError('WSL2 返回了无效的命令输出编码');
  const shown = Buffer.from(visibleText(bytes.subarray(0, OUTPUT_BYTES).toString('utf8')));
  let end = Math.min(shown.length, OUTPUT_BYTES);
  while (end < shown.length && (shown[end] & 0xc0) === 0x80) end--;
  return { text: shown.subarray(0, end).toString('utf8'), truncated: Boolean(truncated || bytes.length > OUTPUT_BYTES || shown.length > end) };
}

function checkedResult(raw, timeoutMs) {
  const { status, exitCode, signal, elapsedMs = 0 } = raw;
  if (!Object.hasOwn(STATUS, status) || !Number.isSafeInteger(elapsedMs) || elapsedMs < 0 || elapsedMs > timeoutMs ||
      (status === 'exited' && (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255)) ||
      (status === 'signalled' && (!Number.isInteger(signal) || signal < 1 || signal > 64))) {
    throw new WslBackendError('WSL2 返回了无效的命令状态');
  }
  return { status, exitCode, signal, elapsedMs,
    stdout: boundedOutput(raw.stdout ?? '', raw.stdoutTruncated), stderr: boundedOutput(raw.stderr ?? '', raw.stderrTruncated) };
}

function decodeChanges(raw) {
  const changes = raw.changes ?? [];
  const skipped = raw.skipped ?? [];
  const directories = raw.directories ?? [];
  if (!Array.isArray(changes) || changes.length > EXPORT_FILES || !Array.isArray(skipped) || skipped.length > 10_200) {
    throw new WslBackendError('WSL2 返回了超限的改动清单');
  }
  if (!Array.isArray(directories) || directories.length > NEW_DIRECTORY_COUNT + 1 ||
      directories.some((path) => typeof path !== 'string' || path.length > 1024) ||
      new Set(directories).size !== directories.length) {
    throw new WslBackendError('WSL2 返回了无效的新建目录清单');
  }
  const names = new Set();
  let total = 0;
  return {
    directories,
    changes: changes.map((entry) => {
      const { path, data } = entry ?? {};
      if (typeof path !== 'string' || path.length > 1024 || typeof data !== 'string' || data.length > Math.ceil(FILE_BYTES / 3) * 4) {
        throw new WslBackendError('WSL2 返回了无效的改动文件');
      }
      const bytes = Buffer.from(data, 'base64');
      total += bytes.length;
      if (bytes.length > FILE_BYTES || total > EXPORT_BYTES || bytes.toString('base64') !== data || bytes.includes(0) || names.has(path)) {
        throw new WslBackendError('WSL2 返回了超限或重复的改动文件');
      }
      try { UTF8.decode(bytes); } catch { throw new WslBackendError('WSL2 返回了无效的 UTF-8 改动'); }
      names.add(path);
      return { path, bytes };
    }),
    skipped: skipped.map((entry) => {
      const { path, reason } = entry ?? {};
      if (typeof path !== 'string' || path.length > 4096 || !Object.hasOwn(EXPORT_REASONS, reason)) {
        throw new WslBackendError('WSL2 返回了无效的跳过条目');
      }
      return { path: visibleText(path).replace(/\n/g, '\\n').replace(/\t/g, '\\t'), reason: EXPORT_REASONS[reason] };
    })
  };
}

function describeResult(result, reports, skipped, memoryMb, memoryMaxMb) {
  const { status, exitCode, signal, elapsedMs, stdout, stderr } = result;
  const code = status === 'exited' ? `（退出码 ${exitCode}）` : status === 'signalled' ? `（信号 ${signal}）` : '';
  const changes = [...reports, ...skipped.map(({ path, reason }) => ({ path, reason: `跳过：${reason}` }))];
  const notes = [`${STATUS[status]}${code}，${elapsedMs} ms`];
  if (stdout.truncated) notes.push('stdout 已截断');
  if (stderr.truncated) notes.push('stderr 已截断');
  if (status === 'oom') notes.push(
    `当前内存上限 ${memoryMb} MB，如确需更多可用 memory_mb 申请（最多 ${memoryMaxMb} MB），需用户批准。`);
  const imported = [`改动 ${changes.length} 项`];
  for (const { path, reason } of changes.slice(0, 128)) imported.push(`${path} · ${reason}`);
  if (changes.length > 128) imported.push(`其余 ${changes.length - 128} 项未在回执展开`);
  notes.push(imported.join('\n'));
  const execStatus = commandHistoryStatus([notes[0], ...imported].join('\n'));
  return { content: `stdout\n${stdout.text}\n\nstderr\n${stderr.text}`, untrusted: true, notes, execStatus };
}

export function validateNativeCommand(input, limits = DEFAULT_EXEC_LIMITS) {
  const maxMs = limits.commandMaxSeconds * 1000;
  const { program, args = [], cwd = '.', timeout_ms: timeoutMs = Math.min(DEFAULT_COMMAND_MS, maxMs) } = input;
  if (input.packages !== undefined && input.packages !== false) {
    throw new ToolError('信任模式下命令直接在本机联网运行，不用 packages；要装依赖直接运行 pip 或 npm');
  }
  if (input.memory_mb !== undefined) throw new ToolError('信任模式下命令直接在本机运行，不限制内存，不用 memory_mb');
  if (typeof program !== 'string' || !program.trim() || program.length > 1024 || /[\0\r\n"<>|*?]/.test(program)) {
    throw new ToolError('需要提供程序名（PATH 里的名字）、绝对路径或相对 cwd 的路径');
  }
  if (!Array.isArray(args) || args.length > 64 || args.some((value) =>
    typeof value !== 'string' || !value.isWellFormed() || /[\0\r\n\u0085\u2028\u2029]/u.test(value))) {
    throw new ToolError('args 须为最多 64 个有效字符串，不允许 NUL 或换行');
  }
  if (args.reduce((size, arg) => size + Buffer.byteLength(arg), 0) > 16 * 1024) throw new ToolError('args 超过 16 KiB');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxMs) {
    throw new ToolError(`timeout_ms 必须是 1 到 ${maxMs} 毫秒之间的整数`);
  }
  return { program: program.trim(), args, cwd: cwd === '.' ? '.' : pathParts(cwd).join('/'), timeoutMs };
}

async function scanWorkspace(ctx, binding, guard) {
  const deadline = performance.now() + 15_000;
  const check = () => {
    guard();
    if (performance.now() >= deadline) throw new ToolError('工作区快照检查超过 15 秒');
  };
  try {
    return { snapshot: await importWorkspace(binding.workspace, ctx.execFiles.protectedPaths, ctx.execImportExclude, check,
      NATIVE_SNAPSHOT_LIMITS) };
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    guard();
    return { problem: error.message };
  }
}

/** 信任模式（设计 15 乙）：在本机、真实工作区里运行，前后扫描工作区记进撤销日志。 */
async function runNativeCommand(input, ctx, binding, turnSignal, guard, approve) {
  const { execFiles } = ctx;
  const { limits } = binding;
  const command = validateNativeCommand(input, limits);
  const timeoutMs = Math.min(command.timeoutMs, limits.turnCommandSeconds * 1000 - binding.commandMs);
  if (timeoutMs <= 0) throw new ToolError(`本轮命令累计运行已达 ${limits.turnCommandSeconds} 秒`);
  const check = () => guard();
  const cwdTarget = command.cwd === '.'
    ? await inspectDirectory(binding.workspace, [], execFiles.protectedPaths, check)
    : await execFiles.inspectDirectory(binding.workspace, command.cwd, check);
  if (cwdTarget.missing.length || !cwdTarget.stat) throw new ToolError('工作目录不存在');
  const cwdFull = cwdTarget.full;
  const env = nativeEnv();
  const file = resolveNativeProgram(command.program, cwdFull, env);
  if (!file) throw new ToolError(`找不到程序「${cleanWorkbenchLabel(command.program, 200)}」（不在 PATH 里，也不是存在的文件）`);
  const danger = classifyNativeCommand(file, command.args, binding.workspace);
  if (danger.block) throw new ToolError(`信任模式拒绝这条命令：${danger.block}`);
  // 读过外部资料的对话，放行前看一眼脚本；没读过的不查，也不多问。
  if (ctx.execReading?.outside?.length || ctx.execReading?.archived?.length) {
    const reasons = await inspectCommand(file, command.args, cwdFull);
    if (reasons.length) danger.ask = [...(danger.ask ?? []), ...reasons];
    guard();
  }
  const launch = nativeLaunch(file, command.args, env);
  const approval = await approve({
    server: HOST_SYSTEM, tool: 'run_command', allowAlways: false, toolCallId: ctx.toolCallId, session: binding.session,
    command: { program: file, args: command.args, cwd: cwdFull, timeoutMs, backend: 'native', network: 'online',
      ...(launch.viaCmd ? { viaCmd: true } : {}), ...(danger.ask ? { danger: danger.ask } : {}) }
  }, turnSignal, danger.ask ? null : { kind: 'program', values: [file], packages: false, native: true }, !danger.ask);
  if (approval !== 'once') {
    const status = approval === 'timeout' ? '审批超时' : approval === 'deny' ? '用户拒绝' : '已取消';
    return { content: status, isError: true, denied: approval, commandLog: { status, elapsedMs: 0, changes: 0 } };
  }
  guard();
  // 批准后再拍快照，等待审批期间用户自己的改动不会算到命令头上。
  const before = await scanWorkspace(ctx, binding, guard);
  let raw;
  try {
    raw = await runNative({ ...launch, cwd: cwdFull, env, timeoutMs, signal: turnSignal });
  } finally {
    binding.commandMs += raw?.elapsedMs ?? timeoutMs;
  }
  if (raw.status === 'exited' && raw.exitCode === null) Object.assign(raw, { status: 'signalled', signal: raw.signal ?? 9 });
  // 中途停止也照常登记：命令停下前改过的真实文件要能撤销。
  const notes = [];
  if (raw.lingering) notes.push(LINGERING);
  let reports = [];
  if (before.snapshot) {
    const after = await scanWorkspace(ctx, binding, () => {});
    if (after.snapshot) {
      reports = await execFiles.recordNativeChanges(binding, before.snapshot, after.snapshot, () => {}, raw.stoppedAt);
      const skipped = new Map([...before.snapshot.skippedDirs, ...after.snapshot.skippedDirs].map((dir) => [dir.path, dir]));
      if (skipped.size) {
        notes.push(`这些目录太大，没拍快照，里面的改动撤销不了：${[...skipped.values()]
          .map(({ path, reason }) => `${cleanWorkbenchLabel(path, 200)}/（${reason}）`).join('、')}。`);
      }
    } else notes.push(`运行后未能扫描工作区（${after.problem}），本次改动不在撤销范围内。`);
  } else {
    notes.push(`运行前未能给工作区拍快照（${before.problem}），本次改动不在撤销范围内。`);
  }
  const described = describeResult(raw, reports, [], 0, 0);
  described.notes.push(...notes);
  if (raw.lingering) described.execStatus += `\n${LINGERING}`;
  return {
    ...described, isError: raw.status !== 'exited' || raw.exitCode !== 0,
    commandLog: { status: raw.status, elapsedMs: raw.elapsedMs, changes: reports.length }
  };
}

export async function runCommand(input, ctx) {
  const { execFiles, execWsl, execImportExclude } = ctx;
  const { binding, signal: turnSignal, guard, approve } = execFiles.authorize(ctx);
  const { limits } = binding;
  if (++binding.commands > limits.commandsPerTurn) throw new ToolError(`每轮最多 ${limits.commandsPerTurn} 次命令调用`);
  if (ctx.execTrusted) {
    try {
      return await runNativeCommand(input, ctx, binding, turnSignal, guard, approve);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw new ToolError('本机命令运行失败或无法核对工作区');
    }
  }
  const { memoryDefaultMb, memoryMaxMb } = execWsl;
  const command = validateCommand(input, { memoryDefaultMb, memoryMaxMb, limits });
  const { memoryMb, packages } = command;
  if (packages) {
    const problem = execWsl.packageProblem();
    if (problem) throw new ToolError(problem);
  }
  const timeoutMs = Math.min(command.timeoutMs, limits.turnCommandSeconds * 1000 - binding.commandMs);
  if (timeoutMs <= 0) throw new ToolError(`本轮命令累计运行已达 ${limits.turnCommandSeconds} 秒`);
  const release = execWsl.reserve();
  if (!release) throw new ToolError('已有命令任务或后端检测在进行');
  const signal = AbortSignal.any([turnSignal, execWsl.controller.signal]);
  try {
    const deadline = performance.now() + 15_000;
    const check = () => {
      guard();
      if (performance.now() >= deadline) throw new ToolError('工作区导入检查超过 15 秒');
    };
    const copy = await importWorkspace(binding.workspace, execFiles.protectedPaths, execImportExclude, check);
    if (!copy.directories.has(command.cwd)) throw new ToolError('工作目录未导入隔离副本');
    let program;
    if (command.bare) program = await execWsl.resolve(command.program, signal, binding.workspace, packages);
    else {
      const path = command.cwd === '.' ? command.program : `${command.cwd}/${command.program}`;
      if (copy.files.has(path)) program = `/work/${path}`;
    }
    guard();
    if (!program) throw new ToolError('隔离副本或沙箱 PATH 中没有该可执行程序');
    if (BLOCKED.has(program.split('/').at(-1).toLowerCase())) {
      throw new ToolError('隔离环境禁止直接调用提权、挂载、系统管理或 WSL 互操作程序');
    }
    const approval = await approve({
      server: 'WSL2', tool: 'run_command', allowAlways: false, toolCallId: ctx.toolCallId, session: binding.session,
      command: { program, args: command.args, cwd: command.cwd === '.' ? '/work' : `/work/${command.cwd}`, timeoutMs,
        memoryMb, memoryDefaultMb, distro: execWsl.distro, network: packages ? 'packages' : 'offline',
        ...(packages && { packageHosts: execWsl.packageHosts }), imported: copy.summary }
    }, signal, { kind: 'program', values: [program], packages }, memoryMb <= memoryDefaultMb,
      { sandboxSafe: !packages && memoryMb <= memoryDefaultMb });
    if (approval !== 'once') {
      const status = approval === 'timeout' ? '审批超时' : approval === 'deny' ? '用户拒绝' : '已取消';
      return { content: status, isError: true, denied: approval, commandLog: { status, elapsedMs: 0, changes: 0 } };
    }

    guard();
    let raw;
    let result;
    const started = performance.now();
    try {
      raw = await execWsl.run({ program, args: command.args, cwd: command.cwd, timeoutMs, memoryMb, packages },
        [...copy.files.values()], signal, [...copy.directories.keys()].filter((name) => name !== '.'), binding.workspace);
      if (packages && raw.envBlocked === true) throw new ToolError(
        `工作区依赖环境超过 ${execWsl.envMaxMb} MiB 上限，请在工具设置中清空依赖环境后重试`);
      result = checkedResult(raw, timeoutMs);
      if (result.status === 'startup_failed' && raw.backendError) throw new WslBackendError('systemd 隔离服务启动失败');
    } finally {
      binding.commandMs += result?.elapsedMs ?? Math.min(timeoutMs, Math.ceil(performance.now() - started));
    }
    if (result.status === 'cancelled') return {
      content: STATUS.cancelled, isError: true, commandLog: { status: result.status, elapsedMs: result.elapsedMs, changes: 0 }
    };
    guard();
    const { changes, directories, skipped } = decodeChanges(raw);
    const reports = await importChanges(ctx, binding, copy, changes, directories, skipped, guard, signal, approve);
    const described = describeResult(result, reports, skipped, memoryMb, memoryMaxMb);
    const overLimit = packages && Number.isSafeInteger(raw.envExceededBytes) && raw.envExceededBytes >= 0;
    if (overLimit) described.notes.push(
      `工作区依赖环境占用 ${(raw.envExceededBytes / 1048576).toFixed(1)} MiB，超过 ${execWsl.envMaxMb} MiB 上限。请在工具设置中清空后再安装。`);
    return {
      ...described, isError: overLimit || result.status !== 'exited' || result.exitCode !== 0,
      commandLog: { status: result.status, elapsedMs: result.elapsedMs,
        changes: changes.length + directories.length + (raw.skipped?.length ?? 0) }
    };
  } catch (error) {
    if (error instanceof WslBackendError) {
      if (!signal.aborted || error.cleanupFailed) execWsl.failed(error);
      throw new ToolError(error.message);
    }
    if (error instanceof ToolError) throw error;
    throw new ToolError('无法准备或核对工作区隔离副本');
  } finally {
    release();
  }
}

const parentPath = (path) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';

async function importChanges(ctx, binding, copy, changes, newDirectories, skipped, guard, signal, approve) {
  const proposals = [];
  const directoryPlans = [];
  const reports = [];
  const { execFiles } = ctx;
  const tooMany = newDirectories.length > NEW_DIRECTORY_COUNT;
  const declared = new Set(newDirectories);
  const excludes = new Set(ctx.execImportExclude.map(fold));
  const pathCheck = () => {
    const deadline = performance.now() + 5_000;
    return () => {
      guard();
      if (performance.now() >= deadline) throw new ToolError('导回路径检查超时');
    };
  };
  const skip = (path, reason) => {
    skipped.push({ path: visibleText(path).replace(/[\n\t]/g, ' '), reason });
  };
  const checkDirectories = (target, parent) => {
    const first = target.missing[0];
    if (first && tooMany) throw new ToolError(directoryCountError);
    if (!same(target.dirs, copy.directories.get(first ? parentPath(first) : parent)) ||
        target.missing.some((path) => copy.directories.has(path) || copy.files.has(path))) {
      throw new ToolError('冲突：文件或父目录在导入后已变化');
    }
    if (target.missing.some((path) => !declared.has(path))) {
      throw new ToolError('导回目录未列在隔离副本的新建清单中');
    }
    if (target.missing.some((path) => excludes.has(fold(path.split('/').at(-1))))) {
      throw new ToolError('导回目录位于排除范围');
    }
  };
  for (const path of newDirectories) {
    guard();
    try {
      if (tooMany) throw new ToolError(directoryCountError);
      if (pathParts(path).join('/') !== path) throw new ToolError('导回路径无效');
      const target = await execFiles.inspectDirectory(binding.workspace, path, pathCheck());
      if (!target.missing.length) throw new ToolError('冲突：文件或父目录在导入后已变化');
      checkDirectories(target, path);
      directoryPlans.push(target);
    } catch (error) {
      guard();
      skip(`${path}/`, error instanceof ToolError ? error.message : '无法核对导回目标');
    }
  }
  for (const { path, bytes } of changes) {
    guard();
    try {
      if (pathParts(path).join('/') !== path) throw new ToolError('导回路径无效');
      const { target, current } = await execFiles.inspect(binding.workspace, path, pathCheck(), true);
      const original = copy.files.get(path);
      checkDirectories(target, parentPath(path));
      if (!same(current.state, original?.state ?? null) ||
          current.stamp !== (original?.stamp ?? null)) throw new ToolError('冲突：文件或父目录在导入后已变化');
      if (current.bytes) {
        try {
          UTF8.decode(current.bytes);
          if (current.bytes.includes(0)) throw new Error();
        } catch {
          throw new ToolError('原文件不是可导回的 UTF-8 文本');
        }
      }
      if (current.bytes?.equals(bytes)) continue;
      if (ctx.boundary?.containsMarker(bytes.toString('utf8'))) throw new ToolError('导回内容含有当前外部资料编号');
      proposals.push(execFiles.proposal(binding, target, current, bytes));
    } catch (error) {
      guard();
      skip(path, error instanceof ToolError ? error.message : '无法核对导回目标');
    }
  }
  if (!proposals.length && !directoryPlans.length) return reports;
  const directories = [...new Set([
    ...directoryPlans.flatMap(({ missing }) => missing), ...proposals.flatMap(({ target }) => target.missing)
  ])].sort();
  guard();
  const approval = await approve({
    server: '工作区文件', tool: 'run_command', allowAlways: false, toolCallId: ctx.toolCallId, session: binding.session,
    fileChanges: proposals.map(({ target, preview }) => ({ path: target.rel, ...preview })), skipped,
    ...(directories.length ? { directories } : {})
  }, signal, fileGrantScope(proposals.map(({ target }) => target.rel), directories), true,
    { writePaths: [...proposals.map(({ target }) => target.rel), ...directories] });
  const created = new Map();
  const denied = approval === 'timeout' ? '导回审批超时' : approval === 'deny' ? '用户拒绝导回' : '导回已取消';
  for (const proposal of proposals) {
    const path = proposal.target.rel;
    if (approval !== 'once') {
      reports.push({ path, reason: denied });
      continue;
    }
    try {
      await execFiles.writeProposal(proposal, guard, created);
      reports.push({ path, reason: proposal.current.state ? '已导回修改' : '已导回新增' });
    } catch (error) {
      reports.push({ path, reason: error instanceof ToolError ? error.message : '导回提交失败，请检查本轮撤销状态' });
    }
  }
  const directoryErrors = new Map();
  for (const target of directoryPlans) {
    if (approval !== 'once' || created.has(target.rel)) continue;
    try {
      await execFiles.writeDirectory(binding, target, guard, created);
    } catch (error) {
      directoryErrors.set(target.rel, error instanceof ToolError ? error.message : '导回提交失败，请检查本轮撤销状态');
    }
  }
  for (const path of directories) {
    const reason = approval !== 'once' ? denied : created.has(path) ? '已导回新建目录'
      : directoryErrors.get(path) ?? '导回提交失败，请检查本轮撤销状态';
    reports.push({ path: `${path}/`, reason });
  }
  return reports;
}

const nativeCommandTool = (limits) => ({
  name: 'run_command', group: 'files', core: true, capability: 'execute', readOnly: false,
  description: `在这台 ${HOST_SYSTEM} 电脑上、真实工作区里运行程序（信任模式），能联网，每次需用户批准。` +
    'program 是 PATH 里的程序名（如 python、node、git、npm）、绝对路径或相对 cwd 的路径；args 逐个传入，不经 shell。' +
    `要用 ${HOST_SHELL.name} 就写 ${HOST_SHELL.example}。` +
    '运行前后会扫描工作区，改动的文件可在「撤销本轮」里恢复；工作区以外的改动撤不了。危险命令会被拒绝或要求逐次确认。',
  parameters: { type: 'object', required: ['program'], properties: {
    program: { type: 'string' }, args: { type: 'array', items: { type: 'string' } },
    cwd: { type: 'string', description: '工作区内的相对目录，默认工作区根目录。' },
    timeout_ms: { type: 'integer', minimum: 1, maximum: limits.commandMaxSeconds * 1000,
      description: `命令超时（毫秒）。省略时为 ${Math.min(DEFAULT_COMMAND_MS, limits.commandMaxSeconds * 1000)}，并受本轮剩余时间限制。` }
  } },
  run: runCommand
});

export const createCommandTool = (limits, trusted = false) => trusted ? nativeCommandTool(limits) : ({
  name: 'run_command', group: 'files', core: true, capability: 'execute', readOnly: false,
  description:'在 WSL2 隔离工作副本里运行程序，需用户批准。默认断网。后端支持时，packages: true 仅开放获准软件源的 HTTPS，安装保存在当前工作区的 /env，后续命令可离线使用。program 是沙箱 PATH 裸名或相对 cwd 的脚本路径；args 逐个传入。默认配置为 4 GB 内存，确实需要更多时才用 memory_mb 申请，审批卡会显示申请值，由用户决定。' +
    `新增或修改的文本和新建目录另行审批导回，每次最多新建 ${NEW_DIRECTORY_DEPTH} 层、${NEW_DIRECTORY_COUNT} 个目录。`,
  parameters: { type: 'object', required: ['program'], properties: {
    program: { type: 'string' }, args: { type: 'array', items: { type: 'string' } },
    cwd: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1, maximum: limits.commandMaxSeconds * 1000,
      description: `命令超时（毫秒）。省略时为 ${Math.min(DEFAULT_COMMAND_MS, limits.commandMaxSeconds * 1000)}，并受本轮剩余时间限制。` },
    memory_mb: { type: 'integer', minimum: 256, maximum: 65536 },
    packages: { type: 'boolean', default: false, description: '仅安装依赖时开启。允许经代理访问获准软件源的 HTTPS 443；默认断网。' }
  } },
  run: runCommand
});
