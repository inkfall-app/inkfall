// 信任模式（设计 15 乙）：run_command 直接在 Windows 本机运行，工作目录是真实工作区。
// 不经 shell：程序按 PATH / PATHEXT 解析成文件，.cmd / .bat 经 cmd.exe 并逐个转义参数（与 MCP 启动同一套规则）。

import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { escapeCmdArgument, findOnPath } from '../mcp/launch.mjs';
import { ToolError } from './files.mjs';
import { OUTPUT_BYTES, visibleText } from './exec-wsl.mjs';

// 与 mcp/launch.mjs 的 cmd.exe 转义相同。
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
const SECRET_NAME =/KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;
const CAPTURE_BYTES = OUTPUT_BYTES * 4;
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const GB = new TextDecoder('gb18030');

/** 继承用户环境，去掉工作台自己的变量和名字像密钥的变量。 */
export function nativeEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string' || /^WORKBENCH_/i.test(key) || SECRET_NAME.test(key)) continue;
    env[key] = value;
  }
  // 让 Python 输出 UTF-8，回执不乱码；用户自己设过就不动。
  if (!Object.keys(env).some((key) => key.toUpperCase() === 'PYTHONIOENCODING')) env.PYTHONIOENCODING = 'utf-8';
  return env;
}

const isFile = (path) => {
  try { return statSync(path).isFile(); } catch { return false; }
};

/** 解析程序：绝对路径、相对 cwd 的路径，或 PATH 里的裸名。返回完整路径或 null。 */
export function resolveNativeProgram(program, cwdFull, env, exists = isFile) {
  if (typeof program !== 'string' || !program.trim() || /[\0\r\n"<>|]/.test(program)) return null;
  const name = program.trim();
  if (isAbsolute(name)) return findOnPath(name, env, 'win32', exists);
  if (name.includes('/') || name.includes('\\')) return findOnPath(resolve(cwdFull, name), env, 'win32', exists);
  return findOnPath(name, env, 'win32', exists);
}

/** 生成 spawn 参数。.cmd / .bat 必须经 cmd.exe。 */
export function nativeLaunch(file, args, env) {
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

/** 结束整棵进程树。taskkill /T 只能找到父进程还活着时的子孙。 */
export function killTree(pid) {
  return new Promise((resolveKill) => {
    if (!pid) return resolveKill(false);
    const killer = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => resolveKill(false));
    killer.on('close', (code) => resolveKill(code === 0));
  });
}

/**
 * 运行一条本机命令。返回与 WSL 后端相同形状的结果：
 * { status: exited|timeout|cancelled|startup_failed, exitCode, elapsedMs, stdout: {text, truncated}, stderr }。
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
    const finish = (status, exitCode = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolveRun({
        status, exitCode, elapsedMs: Math.min(timeoutMs, Math.max(0, Math.round(performance.now() - started))),
        stdout: bounded(streams.stdout, sizes.stdout), stderr: bounded(streams.stderr, sizes.stderr)
      });
    };
    const stop = (why) => {
      if (reason || settled) return;
      reason = why;
      void killTree(child?.pid).then(() => {
        // 进程树结束后 close 事件会到；万一 taskkill 失败，最后再强杀一次父进程。
        setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* 已退出 */ } }, 2000).unref();
      });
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
        cwd, env, windowsHide: true, windowsVerbatimArguments: verbatim, stdio: ['ignore', 'pipe', 'pipe'], shell: false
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
    child.on('error', () => finish(reason ?? 'startup_failed'));
    child.on('close', (code) => {
      if (reason) return finish(reason);
      finish('exited', Number.isSafeInteger(code) ? code : null);
    });
  });
}

export function nativeCwd(workspace, cwd) {
  const full = cwd === '.' ? workspace : join(workspace, ...cwd.split('/'));
  if (!existsSync(full)) throw new ToolError('工作目录不存在');
  return full;
}
