import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import defaults from '../config.default.json' with { type: 'json' };
import { loadExecPackages, workspaceEnvKey } from './exec-packages.mjs';

export const IMPORT_LIMITS = { files: 2000, bytes: 64 * 1024 * 1024, depth: 16 };
export const OUTPUT_BYTES = 16 * 1024;
export const EXPORT_BYTES = 4 * 1024 * 1024;
export const EXPORT_FILES = 64;
export const DEFAULT_IMPORT_EXCLUDE = ['node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'target'];

const RESPONSE_LIMIT = 40 * 1024 * 1024;
const CONTROL_MS = 20_000;
const READY = Buffer.from('READY\n');
const READ = 'def read(n):\n b=bytearray()\n while len(b)<n:\n  c=os.read(0,n-len(b))\n  if not c: raise EOFError()\n  b.extend(c)\n return b';
const LOAD = `import os;exec(${JSON.stringify(READ)});n=int.from_bytes(read(4),"big");` +
  'exec(compile(read(n),"<workbench-runner>","exec")) if 0<n<=131072 else None';
const SOURCE = frame(Buffer.concat([
  readFileSync(new URL('./wsl-package-proxy.py', import.meta.url)), Buffer.from('\n'),
  readFileSync(new URL('./wsl-runner.py', import.meta.url))
]));
const SYSTEM_ENV = /^(SystemRoot|windir|SystemDrive|USERPROFILE|LOCALAPPDATA|TEMP|TMP)$/i;

function frame(bytes) {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return Buffer.concat([size, bytes]);
}

function write(stream, chunk) {
  return new Promise((resolve, reject) => stream.write(chunk, (error) => error ? reject(error) : resolve()));
}

export function visibleText(value) {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char === '\n' || char === '\t' ? char : `\\u{${char.codePointAt(0).toString(16)}}`);
}

export class WslBackendError extends Error {}

export class ExecWsl {
  constructor({ distro, wslExe, memoryDefaultMb = defaults.exec.memoryDefaultMb, memoryMaxMb = defaults.exec.memoryMaxMb,
    ...packageSettings },
    { startProcess = spawn } = {}) {
    this.distro = distro;
    this.wslExe = wslExe;
    this.memoryDefaultMb = memoryDefaultMb;
    this.memoryMaxMb = memoryMaxMb;
    Object.assign(this, loadExecPackages(packageSettings));
    this.startProcess = startProcess;
    this.controller = new AbortController();
    this.state = { state: 'unchecked', available: false, reason: '尚未检测 WSL2 隔离后端' };
    this.task = null;
    this.probing = null;
    this.startup = null;
    this.reprobe = false;
  }

  status() {
    return { ...this.state, supported: this.supported, distro: this.distro, busy: Boolean(this.task || this.startup || this.probing) };
  }

  /** 隔离运行靠 WSL2：别的系统上没有，界面据此不显示相关选项。测试会换掉 startProcess。 */
  get supported() {
    return process.platform === 'win32' || this.startProcess !== spawn;
  }

  problem() {
    return this.state.available ? null : this.state.reason;
  }

  packageProblem() {
    if (!this.state.available) return this.state.reason;
    if (!this.packageHosts.length) return 'exec.packageHosts 没有允许的软件源';
    if (this.state.packageProblem) return this.state.packageProblem;
    const tools = this.state.packageTools;
    return tools?.npm || (tools?.venv && tools?.pip) ? null
      : 'WSL2 缺少可用的软件包工具，请安装 python3-venv（含虚拟环境的 pip）或 npm 后重新检测';
  }

  reserve() {
    if (this.task || this.startup || this.probing || this.reprobe || this.controller.signal.aborted) return null;
    let finish;
    this.task = new Promise((resolve) => { finish = resolve; });
    return () => {
      this.task = null;
      finish();
      if (this.reprobe && !this.controller.signal.aborted) setImmediate(() => void this.probe());
    };
  }

  initialize(enabled) {
    if (this.startup || this.probing) return;
    if (enabled) {
      void this.probe();
      return;
    }
    if (process.platform !== 'win32') return;
    this.startup = this.cleanup().catch((error) => this.unavailable(error)).finally(() => { this.startup = null; });
  }

  unavailable(error) {
    this.state = { state: 'unavailable', available: false,
      reason: error instanceof WslBackendError ? error.message : 'WSL2 隔离后端通信失败' };
  }

  failed(error) {
    this.unavailable(error);
    this.reprobe = true;
  }

  async probe({ afterTask = false } = {}) {
    if (this.controller.signal.aborted) return this.status();
    if (this.task) {
      if (afterTask) this.reprobe = true;
      return this.status();
    }
    if (this.startup) await this.startup;
    if (this.controller.signal.aborted || this.task) return this.status();
    if (this.probing) return this.probing;
    this.reprobe = false;
    if (!this.supported) {
      this.state = { state: 'unavailable', available: false, reason: '隔离运行靠 WSL2，只有 Windows 上能用；这台电脑上请打开信任模式，命令会直接在本机运行' };
      return this.status();
    }
    this.state = { state: 'probing', available: false, reason: '正在检测 WSL2 隔离后端' };
    this.probing = (async () => {
      try {
        await this.cleanup();
        const result = await this.request({
          action: 'probe', memoryMb: this.memoryDefaultMb,
          packageHosts: this.packageHosts, packageFakeIp: this.packageFakeIp
        }, { files: [], timeoutMs: 35_000 });
        if (result.status !== 'exited' || result.exitCode !== 0 || result.checks !== 'ok') {
          const stderr = typeof result.stderr === 'string' ? Buffer.from(result.stderr, 'base64').toString('utf8').trim() : '';
          const detail = visibleText(String(result.checks || stderr || result.status || '未收到自检结果')).slice(0, 400);
          throw new WslBackendError(result.status === 'startup_failed'
            ? `systemd 自检服务启动失败：${detail}` : `隔离自检失败：${detail}`);
        }
        const packageTools = Object.fromEntries(['venv', 'pip', 'npm'].map((key) => [key, result.packageTools?.[key] === true]));
        this.state = { state: 'available', available: true, reason: null, packageTools,
          ...(typeof result.packageProblem === 'string' ? { packageProblem: visibleText(result.packageProblem).slice(0, 400) } : {}) };
        this.state.packageProblem = this.packageProblem();
      } catch (error) {
        this.unavailable(error);
      } finally {
        this.probing = null;
      }
      return this.status();
    })();
    return this.probing;
  }

  async resolve(program, signal, workspace, packages = false) {
    const result = await this.request({ action: 'resolve', program,
      ...(workspace && { workspaceKey: workspaceEnvKey(workspace) }),
      ...(packages && { createVenv: this.state.packageTools?.venv === true }) }, { signal });
    if (result.program === null) return null;
    if (typeof result.program !== 'string' ||
        !/^\/(?:usr\/local\/bin|usr\/bin|bin|env\/(?:venv|npm)\/bin)\/[A-Za-z0-9._+-]{1,64}$/.test(result.program)) {
      throw new WslBackendError('WSL2 返回了无效的程序路径');
    }
    return result.program;
  }

  run(command, files, signal, directories = [], workspace) {
    const { packageHosts, packageFakeIp, packageIndex, npmRegistry, envMaxMb } = this;
    return this.request({ action: 'run', command: {
      ...command, ...(workspace && { workspaceKey: workspaceEnvKey(workspace) }),
      ...(command.packages && { packageHosts, packageFakeIp, packageIndex, npmRegistry, envMaxMb,
        createVenv: this.state.packageTools?.venv === true })
    }, directories }, { files, timeoutMs: command.timeoutMs, signal });
  }

  async environment(workspace, clear = false) {
    const { envMaxMb: maxMb } = this;
    const result = await this.request({ action: clear ? 'clear-env' : 'env', workspaceKey: workspaceEnvKey(workspace), envMaxMb: maxMb });
    const { exists, sizeBytes, overLimit } = result;
    if (typeof exists !== 'boolean' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || typeof overLimit !== 'boolean') {
      throw new WslBackendError('WSL2 返回了无效的依赖环境信息');
    }
    return { exists, sizeBytes, overLimit, maxMb, tools: this.state.packageTools, packageProblem: this.packageProblem() };
  }

  async dispose() {
    this.controller.abort();
    await Promise.allSettled([this.startup, this.probing, this.task]);
  }

  async cleanup(id) {
    try {
      const result = await this.exchange({ action: 'cleanup', id }, undefined, AbortSignal.timeout(CONTROL_MS));
      if (result.cleaned !== true) throw new WslBackendError('未收到清理回执');
    } catch (error) {
      const failure = new WslBackendError(`无法确认 WSL2 隔离任务已回收：${error.message}`);
      failure.cleanupFailed = true;
      throw failure;
    }
  }

  async request(header, { files, timeoutMs = 0, signal } = {}) {
    const id = randomBytes(16).toString('hex');
    const deadline = AbortSignal.timeout(timeoutMs + CONTROL_MS + (files ? CONTROL_MS : 0));
    const linked = AbortSignal.any([this.controller.signal, deadline, ...(signal ? [signal] : [])]);
    try {
      return await this.exchange({ ...header, id }, files, linked);
    } catch (error) {
      if (files && linked.aborted) {
        await this.cleanup(id);
        if (signal?.aborted || this.controller.signal.aborted) return { status: 'cancelled' };
        throw new WslBackendError('WSL2 执行器响应超时，已回收本次任务');
      }
      if (files) await this.cleanup(id);
      throw error;
    }
  }

  exchange(header, files, signal) {
    if (signal.aborted) return Promise.reject(new WslBackendError('WSL2 操作已取消'));
    const request = frame(Buffer.from(JSON.stringify({
      ...header, ...(files && { files: files.map(({ path, bytes, hash }) => ({ path, size: bytes.length, hash })) })
    })));
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.startProcess(this.wslExe, ['-d', this.distro, '-u', 'root', '--exec', '/usr/bin/python3', '-I', '-c', LOAD], {
          shell: false, windowsHide: true, cwd: win32.dirname(this.wslExe), stdio: ['pipe', 'pipe', 'pipe'],
          env: Object.fromEntries(Object.entries(process.env).filter(([key]) => SYSTEM_ENV.test(key)))
        });
      } catch {
        reject(new WslBackendError('无法启动 wsl.exe，请检查配置的路径与权限'));
        return;
      }
      let done = false;
      let waiting = Boolean(files);
      let size = 0;
      let prefix = Buffer.alloc(0);
      let chunks = [];
      const finish = (error, value, kill = false) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', abort);
        if (kill) {
          try { child.kill(); } catch { /* cleanup uses a separate WSL invocation */ }
          child.stdin.destroy();
        }
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => finish(new WslBackendError('WSL2 操作已取消或超时'), undefined, true);
      const protocolError = () => finish(new WslBackendError('WSL2 执行器协议错误'), undefined, true);
      const sendFiles = async () => {
        await write(child.stdin, Buffer.from([1]));
        for (const { bytes } of files) {
          for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
            await write(child.stdin, bytes.subarray(offset, offset + 1024 * 1024));
          }
        }
        child.stdin.end();
      };
      child.stdin.on('error', () => {});
      child.stdout.on('error', protocolError);
      child.stderr.on('error', () => {});
      child.stderr.resume();
      child.on('error', () => finish(new WslBackendError('无法启动 wsl.exe，请检查配置的路径与权限'), undefined, true));
      child.stdout.on('data', (data) => {
        if (done) return;
        size += data.length;
        if (size > RESPONSE_LIMIT) return protocolError();
        if (waiting) {
          const missing = READY.length - prefix.length;
          prefix = Buffer.concat([prefix, data.subarray(0, missing)]);
          if (READY.subarray(0, prefix.length).equals(prefix)) {
            if (prefix.length < READY.length) return;
            waiting = false;
            data = data.subarray(missing);
            void sendFiles().catch(() => { /* close carries the runner's diagnostic */ });
          } else {
            waiting = false;
            data = Buffer.concat([prefix, data.subarray(missing)]);
            child.stdin.end();
          }
        }
        chunks.push(data);
      });
      child.once('close', (code) => {
        if (done) return;
        if (code !== 0) {
          finish(new WslBackendError(`无法进入 ${this.distro} 或启动 /usr/bin/python3（wsl.exe 退出码 ${code ?? '未知'}）`));
          return;
        }
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return protocolError(); }
        chunks = [];
        if (!result || typeof result !== 'object' || Array.isArray(result)) return protocolError();
        if (typeof result.error === 'string') finish(new WslBackendError(visibleText(result.error).slice(0, 400)));
        else finish(null, result);
      });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) return abort();
      void (async () => {
        await write(child.stdin, SOURCE);
        await write(child.stdin, request);
        if (!files) child.stdin.end();
      })().catch(() => { /* an early exit can still return a diagnostic on stdout */ });
    });
  }
}
