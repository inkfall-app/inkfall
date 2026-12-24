// 信任模式（设计 15 乙）：run_command 直接在本机运行，工作目录是真实工作区。
// Linux / macOS 上命令自成一个进程组，停止时整组结束。Windows 上用 taskkill。
// 不经 shell：程序按 PATH / PATHEXT 解析成文件，.cmd / .bat 经 cmd.exe 并逐个转义参数（与 MCP 启动同一套规则）。

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';
import { escapeCmdArgument, findOnPath } from '../mcp/launch.mjs';
import { killProcessTree } from '../process-tree.mjs';
import { ToolError } from './files.mjs';
import { OUTPUT_BYTES, visibleText } from './exec-wsl.mjs';

// 与 mcp/launch.mjs 的 cmd.exe 转义相同。
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
const SECRET_NAME =/KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;
const WINDOWS = process.platform === 'win32';
/** 给用户和模型看的系统名、自带的命令行。 */
export const HOST_SYSTEM = WINDOWS ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
export const HOST_SHELL = WINDOWS
  ? { name: 'PowerShell', example: 'program: "powershell"，args: ["-NoProfile", "-NonInteractive", "-Command", "…"]' }
  : { name: 'sh', example: 'program: "sh"，args: ["-c", "…"]' };
const CAPTURE_BYTES = OUTPUT_BYTES * 4;
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const GB = new TextDecoder('gb18030');

/** 继承用户环境，去掉工作台自己的变量和名字像密钥的变量。 */
export function nativeEnv(base = process.env, platform = process.platform) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string' || /^WORKBENCH_/i.test(key) || SECRET_NAME.test(key)) continue;
    env[key] = value;
  }
  // 让 Python 输出 UTF-8，回执不乱码；用户自己设过就不动。
  if (!Object.keys(env).some((key) => key.toUpperCase() === 'PYTHONIOENCODING')) env.PYTHONIOENCODING = 'utf-8';
  // AppImage 会把自己的目录塞进这几个变量，用户的程序不该加载安装包里的库
  if (platform !== 'win32' && isAbsolute(env.APPDIR ?? '')) {
    for (const key of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
      if (env[key] === undefined) continue;
      env[key] = env[key].split(':').filter((dir) => dir && dir !== env.APPDIR && !dir.startsWith(`${env.APPDIR}/`)).join(':');
      if (!env[key]) delete env[key];
    }
  }
  return env;
}

const isFile = (path) => {
  try {
    if (!statSync(path).isFile()) return false;
    // PATH 里同名但没有执行权限的文件要跳过
    if (!WINDOWS) accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
};

/** 解析程序：绝对路径、相对 cwd 的路径，或 PATH 里的裸名。返回完整路径或 null。 */
export function resolveNativeProgram(program, cwdFull, env, exists = isFile, platform = process.platform) {
  if (typeof program !== 'string' || !program.trim() || /[\0\r\n"<>|]/.test(program)) return null;
  const name = program.trim();
  if (isAbsolute(name)) return findOnPath(name, env, platform, exists);
  if (name.includes('/') || (platform === 'win32' && name.includes('\\'))) return findOnPath(resolve(cwdFull, name), env, platform, exists);
  if (platform === 'win32') return findOnPath(name, env, platform, exists);
  // PATH 里可以有相对目录（比如 node_modules/.bin）；按命令的工作目录算，不按工作台自己的
  const PATH = (env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => resolve(cwdFull, dir)).join(delimiter);
  return findOnPath(name, { ...env, PATH }, platform, exists);
}

/** 生成 spawn 参数。.cmd / .bat 必须经 cmd.exe。 */
export function nativeLaunch(file, args, env, platform = process.platform) {
  if (platform !== 'win32') return { file, args: [...args], verbatim: false, viaCmd: false };
  const ext = extname(file).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') {
    const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);
    const line = [file.replace(CMD_META, '^$1'), ...args.map((arg) => escapeCmdArgument(arg, doubleEscape))].join(' ');
    const comspec = Object.entries(env).find(([key]) => key.toLowerCase() === 'comspec')?.[1] ??
      join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    return { file: comspec, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true, viaCmd: true };
  }
  return { file, args: [...args], verbatim: false, viaCmd: false };
}

/** 优先按 UTF-8 解码；不是合法 UTF-8 时按中文 Windows 控制台常见的 GBK（GB18030 兼容）解码。 */
export function decodeOutput(bytes) {
  try {
    return UTF8.decode(bytes);
  } catch {
    return GB.decode(bytes);
  }
}

function bounded(chunks, total) {
  const bytes = Buffer.concat(chunks);
  const text = visibleText(decodeOutput(bytes));
  const encoded = Buffer.from(text);
  let end = Math.min(encoded.length, OUTPUT_BYTES);
  while (end < encoded.length && (encoded[end] & 0xc0) === 0x80) end--;
  return { text: encoded.subarray(0, end).toString('utf8'), truncated: total > bytes.length || encoded.length > end };
}

/** 结束整棵进程树。Windows 的 taskkill /T 只能找到父进程还活着时的子孙。pid 须是进程组组长（非 Windows）。 */
export function killTree(pid, marker) {
  if (!WINDOWS) return Promise.resolve(killProcessTree(pid, { group: true, marker }));
  return new Promise((resolveKill) => {
    if (!pid) return resolveKill(false);
    const killer = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    killer.on('error', () => resolveKill(false));
    killer.on('close', (code) => resolveKill(code === 0));
  });
}

const wait = (ms) => new Promise((resolveWait) => { setTimeout(resolveWait, ms); });

/**
 * 父进程先退出后，taskkill /T 找不到它留下的子进程。按父进程编号找，并要求创建时间落在父进程存活期间，
 * 免得编号被别的程序重用时误杀。中间隔着已退出进程的更深后代找不到。
 */
function killOrphans(pid, startedAt, exitedAt, marker) {
  // 进程组在组长退出后仍然有效，直接整组结束
  if (!WINDOWS) return Promise.resolve(killProcessTree(pid, { group: true, exited: true, marker }));
  const script = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${Number(pid)}' | ForEach-Object { ` +
    "'{0} {1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
  return new Promise((resolveSweep) => {
    execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
        const orphans = String(stdout ?? '').split(/\r?\n/).map((line) => line.trim().split(' ').map(Number))
          .filter(([id, created]) => id > 0 && created >= startedAt && created <= exitedAt);
        void Promise.all(orphans.map(([id]) => killTree(id))).then(resolveSweep);
      });
  });
}

/**
 * 运行一条本机命令。返回与 WSL 后端相同形状的结果：
 * { status: exited|timeout|cancelled|startup_failed, exitCode, elapsedMs, stdout: {text, truncated}, stderr }。
 * stoppedAt：停止或超时发生的时刻。lingering：停止或超时后，仍有后代进程占着输出管道，没能确认结束。
 */
export function runNative({ file, args, verbatim, cwd, env, timeoutMs, signal }) {
  return new Promise((resolveRun) => {
    const started = performance.now();
    const streams = { stdout: [], stderr: [] };
    const sizes = { stdout: 0, stderr: 0 };
    const kept = { stdout: 0, stderr: 0 };
    let reason = null;
    let settled = false;
    let child;
    const marker = `INKFALL_COMMAND_ID=${randomUUID()}`;
    const startedAt = Date.now();
    let exitedAt = null;
    let stoppedAt = null;
    const finish = (status, exitCode = null, lingering = false, endSignal = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolveRun({
        status, exitCode, elapsedMs: Math.min(timeoutMs, Math.max(0, Math.round(performance.now() - started))),
        stdout: bounded(streams.stdout, sizes.stdout), stderr: bounded(streams.stderr, sizes.stderr),
        ...(stoppedAt === null ? {} : { stoppedAt }), ...(lingering ? { lingering } : {}), ...(endSignal ? { signal: endSignal } : {})
      });
    };
    const stop = (why) => {
      if (reason || settled) return;
      reason = why;
      stoppedAt = Date.now();
      void collect();
    };
    // 进程树结束后 close 事件会到。到不了就逐步加码，最后限时返回，不能一直等占着管道的后代。
    const collect = async () => {
      if (exitedAt === null) {
        await killTree(child?.pid, marker);
        await wait(500);
      }
      if (!settled && exitedAt === null) {
        try { child?.kill('SIGKILL'); } catch { /* 已退出 */ }
        await wait(500);
      }
      if (!settled && exitedAt !== null) await killOrphans(child.pid, startedAt, exitedAt, marker);
      if (!settled) await wait(1000);
      if (settled) return;
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      child?.unref();
      finish(reason, null, true);
    };
    const onAbort = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    if (signal?.aborted) {
      finish('cancelled');
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      child = spawn(file, args, {
        cwd, env: WINDOWS ? env : { ...env, INKFALL_COMMAND_ID: marker.split('=')[1] }, windowsHide: true, windowsVerbatimArguments: verbatim, detached: !WINDOWS, stdio: ['ignore', 'pipe', 'pipe'], shell: false
      });
    } catch {
      finish('startup_failed');
      return;
    }
    for (const name of ['stdout', 'stderr']) {
      child[name].on('data', (chunk) => {
        sizes[name] += chunk.length;
        if (kept[name] >= CAPTURE_BYTES) return;
        const piece = chunk.subarray(0, CAPTURE_BYTES - kept[name]);
        kept[name] += piece.length;
        streams[name].push(piece);
      });
    }
    // 停止时结束进程失败也会报 error：进程可能还活着，交给 collect 继续处理并如实提示
    child.on('error', () => { if (!reason || !child.pid) finish(reason ?? 'startup_failed'); });
    child.on('exit', () => { exitedAt = Date.now(); });
    child.on('close', (code, endSignal) => {
      if (reason) return finish(reason);
      finish('exited', Number.isSafeInteger(code) ? code : null, false, endSignal);
    });
  });
}

export function nativeCwd(workspace, cwd) {
  const full = cwd === '.' ? workspace : join(workspace, ...cwd.split('/'));
  if (!existsSync(full)) throw new ToolError('工作目录不存在');
  return full;
}
