import { EventEmitter } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { createWriteStream, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import http from 'node:http';
import { validateStartOverrides } from './config.mjs';
import { killProcessTree } from './process-tree.mjs';

const execFileAsync = promisify(execFile);

/**
 * 工具循环发给本机 llama-server（OpenAI 兼容端点）时每轮额外带的字段。
 * 进程仍以 --reasoning-format none 启动（普通对话靠 think-tags 钩子切分，不改）；
 * 只有带工具的请求按请求让服务端把思考拆到 reasoning_content：否则思考里出现 <tool_call> 之类的字面量时，
 * 服务端会把它当成调用的开头，模型随后卡死在重复调用里（研究 02 第 2b 节，b11889 实测）。
 * 循环里仍对正文做 <think> 切分兜底，服务端没拆（旧版本）也不会漏。
 */
export const TOOL_LOOP_PAYLOAD = Object.freeze({ reasoning_format: 'deepseek' });

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function requireFile(path, field) {
  try {
    if (!statSync(path).isFile()) {
      throw new Error(`${field} 不是文件：${path}`);
    }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new Error(`${field} 文件不存在：${path}`);
    }
    throw new Error(`检查 ${field} 失败：${messageOf(error)}`);
  }
}

// 探测有总时限；占用探测收到响应头即成功。
function probeHealth(host, port, {
  anyResponse = false,
  timeoutMs = 1500,
  signal
} = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }

    let request;
    let response;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      response?.destroy();
      request?.destroy();
      resolve(result);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));

    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      request = http.get({
        hostname: host,
        port,
        path: '/health',
        agent: false
      }, (incoming) => {
        response = incoming;
        incoming.on('error', () => finish(false));
        incoming.on('aborted', () => finish(false));

        if (anyResponse) {
          finish(true);
          return;
        }

        if (incoming.statusCode !== 200) {
          finish(false);
          return;
        }

        const chunks = [];
        let bytes = 0;

        incoming.on('data', (chunk) => {
          if (settled) return;
          bytes += chunk.length;
          if (bytes > 64 * 1024) {
            finish(false);
            return;
          }
          chunks.push(chunk);
        });

        incoming.on('end', () => {
          if (settled) return;
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(body?.status === 'ok');
          } catch {
            finish(false);
          }
        });
      });

      request.on('error', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

/** 读引擎 /health 里的 max_context（PolyStrata 会报）；读不到返回 null。 */
async function readHealthContext(host, port) {
  try {
    const response = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(1500) });
    const body = await response.json();
    const value = body?.max_context;
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

async function waitForExit(run, timeoutMs) {
  if (run.exited) return true;

  let timer;
  try {
    return await Promise.race([
      run.exitPromise.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 管一个 llama-server 进程。kind：
 * - 'chat'：对话模型，配置段 config.llama（原来的用法）；
 * - 'embed'：嵌入模型（语义检索，设计 07），配置段 config.embed，只开 --embedding；
 * - 'vision'：看图模型（设计 11），配置段 config.vision，带 --mmproj。
 */
export class LlamaManager extends EventEmitter {
  constructor(config, { kind = 'chat', apiKeyFile = null } = {}) {
    super();
    this.config = config;
    this.kind = kind;
    // 有密钥文件就让 llama-server 只接受带密钥的请求（见 llamakey.mjs）
    this.apiKeyFile = apiKeyFile;
    this.state = 'stopped';
    this.lastError = null;

    this._run = null;
    this._stopPromise = null;
    this._startedAt = null;
    this._params = this._defaultParams();
    this._lines = [];
    this._seq = 0;
    this._logFinishes = new Set();
  }

  /** 这个进程用的配置段：exe、host、port、model、ctx、threads、ngl… */
  get section() {
    if (this.kind === 'embed') return this.config.embed;
    if (this.kind === 'vision') return this.config.vision;
    return this.config.llama;
  }

  _defaultParams(overrides = {}) {
    const { model = this.section.model } = overrides;
    const { ctx, cpuMoe, threads, modelCpuMoe } = this.section;
    return { model, ctx, cpuMoe: modelCpuMoe?.[basename(model).toLowerCase()] ?? cpuMoe, threads, ...overrides };
  }

  _executable(model) {
    const { exe, modelExe } = this.section;
    return modelExe?.[basename(model).toLowerCase()] ?? exe;
  }

  /** 这个模型配了别的引擎命令（config.llama.modelCommand）就返回它，否则 null。 */
  _command(model) {
    return this.section.modelCommand?.[basename(model).toLowerCase()] ?? null;
  }

  startConfigError({ model = this.section.model } = {}) {
    if (this.kind === 'embed' && !model) return '还没有配置嵌入模型';
    if (this.kind === 'vision' && (!model || !this.section.mmproj)) return '还没有配置本地看图模型和投影文件';
    if (!this._command(model) && !this._executable(model)) {
      return '还没有配置本地引擎，请到「设置 → 本地模型」填写 llama-server 的路径';
    }
    if (!model) return '还没有选择本地模型，请从模型列表选择 GGUF 文件';
    return null;
  }

  _commandArgs(command) {
    const { host, port } = this.section;
    return command.args.map((arg) =>
      arg.replaceAll('{host}', host).replaceAll('{port}', String(port)));
  }

  /**
   * 怎么把密钥交给 llama-server。路径全是 ASCII 时用 --api-key-file；
   * 含中文等字符时（例如 Windows 用户名是中文，数据目录就在中文目录下）llama-server
   * 用窄字符打不开这个文件，改用环境变量 LLAMA_API_KEY 传——只有本用户和管理员读得到，
   * 不进命令行，也不另存副本。
   */
  _auth() {
    if (!this.apiKeyFile) return { args: [], env: null };
    if (/^[\x20-\x7e]*$/.test(this.apiKeyFile)) return { args: ['--api-key-file', this.apiKeyFile], env: null };
    const key = readFileSync(this.apiKeyFile, 'utf8').trim();
    if (!key) throw new Error('本机模型的访问密钥文件是空的：' + this.apiKeyFile);
    return { args: [], env: { LLAMA_API_KEY: key } };
  }

  _buildArgs(params, auth = this._auth().args) {
    const llama = this.section;
    if (this.kind === 'embed') {
      // 批大小和上下文一致：一块最长 ctx 个 token，一次算完；池化用模型自带的设置
      return [
        '-m', params.model,
        '-ngl', String(llama.ngl),
        '-c', String(params.ctx),
        '-b', String(params.ctx),
        '-ub', String(params.ctx),
        '-t', String(params.threads),
        '--embedding',
        '--host', llama.host,
        '--port', String(llama.port),
        ...auth
      ];
    }
    if (this.kind === 'vision') {
      return [
        '-m', params.model,
        '--mmproj', llama.mmproj,
        '-ngl', String(llama.ngl),
        '-c', String(params.ctx),
        '-t', String(params.threads),
        '--jinja',
        '--host', llama.host,
        '--port', String(llama.port),
        ...auth
      ];
    }
    return [
      '-m', params.model,
      '-ngl', String(llama.ngl),
      '--n-cpu-moe', String(params.cpuMoe),
      '-c', String(params.ctx),
      '-ctk', llama.cacheTypeK,
      '-ctv', llama.cacheTypeV,
      '-t', String(params.threads),
      '--jinja',
      '--reasoning-format', 'none',
      '--host', llama.host,
      '--port', String(llama.port),
      // 设置页「实测速度」读 /metrics
      '--metrics',
      '--cache-ram', String(llama.cacheRamMiB),
      ...auth,
      ...llama.extraArgs,
      ...(llama.modelArgs[basename(params.model).toLowerCase()] ?? [])
    ];
  }

  _setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }

  _record(stream, text, run = this._run) {
    const line = {
      seq: ++this._seq,
      ts: new Date().toISOString(),
      stream,
      text: String(text)
    };

    this._lines.push(line);
    if (run && this.kind === 'vision' && /\b(?:CUDA|HIP|Vulkan)\b[^\n]*(?:out of memory|failed to allocate)|\b(?:cudaMalloc|hipMalloc)[^\n]*(?:failed|out of memory)|VK_ERROR_OUT_OF_DEVICE_MEMORY/iu.test(line.text)) {
      run.outOfVram = true;
    }
    if (this._lines.length > this.config.logRingSize) {
      this._lines.shift();
    }

    if (run?.logStream &&
        !run.logStream.destroyed &&
        !run.logStream.writableEnded) {
      run.logStream.write(`${line.ts} [${stream}] ${line.text}\n`);
    }
  }

  _openLog(run) {
    mkdirSync(this.config.logDir, { recursive: true });

    const stamp = new Date().toISOString()
      .slice(0, 19)
      .replace(/[-:]/g, '')
      .replace('T', '-');
    const path = join(this.config.logDir, `${this.kind === 'chat' ? 'llama' : this.kind}-${stamp}.log`);

    run.logStream = createWriteStream(path, {
      fd: openSync(path, 'a'),
      autoClose: true,
      encoding: 'utf8'
    });

    run.logStream.on('error', (error) => {
      run.logError = error;
      this._record('err', `日志写入失败：${messageOf(error)}`, null);
    });

    // 立即安装拒绝处理，避免日志流错误成为未处理的 Promise。
    run.logFinished = finished(run.logStream).catch(() => {});
    this._logFinishes.add(run.logFinished);
    run.logFinished.then(() => this._logFinishes.delete(run.logFinished));

    this._record('out', `日志文件：${path}`, run);
  }

  async _closeLog(run) {
    if (!run.logStream) return;
    if (!run.logStream.destroyed && !run.logStream.writableEnded) {
      run.logStream.end();
    }
    await run.logFinished;
  }

  _assertRun(run) {
    if (run.cancelled) {
      throw new Error('启动已取消');
    }
    if (run.spawnError) {
      throw new Error(`启动进程失败：${messageOf(run.spawnError)}`);
    }
    if (run.exited || this._run !== run) {
      throw new Error(this.lastError ?? '模型进程已退出');
    }
    if (run.logError) {
      throw new Error(`日志写入失败：${messageOf(run.logError)}`);
    }
  }

  _attachChild(run) {
    const child = run.child;

    for (const [stream, input] of [
      ['out', child.stdout],
      ['err', child.stderr]
    ]) {
      const reader = createInterface({
        input,
        crlfDelay: Infinity,
        terminal: false
      });
      reader.on('line', (line) => this._record(stream, line, run));
      reader.on('error', (error) => {
        this._record('err', `读取进程输出失败：${messageOf(error)}`, run);
      });
      input.on('error', (error) => {
        this._record('err', `进程输出流错误：${messageOf(error)}`, run);
      });
    }

    child.once('error', (error) => {
      run.spawnError = error;
      this._record('err', `进程错误：${messageOf(error)}`, run);
      run.controller.abort();
    });

    child.once('exit', () => {
      run.processExited = true;
    });

    // close 在输出管道关闭后触发，尾部日志已进入缓冲。
    child.once('close', (code, signal) => {
      run.processExited = true;
      run.exited = true;

      const description =
        `进程退出：code=${code ?? 'null'}，signal=${signal ?? 'none'}`;
      this._record('err', description, run);

      if (run.logStream &&
          !run.logStream.destroyed &&
          !run.logStream.writableEnded) {
        run.logStream.end();
      }

      if (this._run === run) {
        this._startedAt = null;
        if (!run.expectedExit) {
          this.lastError = run.spawnError
            ? `启动进程失败：${messageOf(run.spawnError)}`
            : `模型进程意外退出：code=${code ?? 'null'}，signal=${signal ?? 'none'}`;
          this._run = null;
          this._setState('error');
        }
      }

      run.resolveExit();
      run.controller.abort();
    });
  }

  async _terminate(run) {
    if (run.termination) return run.termination;

    run.termination = (async () => {
      const child = run.child;

      if (child) {
        if (!run.processExited && Number.isInteger(child.pid) &&
            run.treeKill && process.platform === 'win32') {
          // Windows 上 process.kill 只结束父进程，引擎子进程会留下来占着显存和内存
          try {
            await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              timeout: 5000,
              maxBuffer: 64 * 1024
            });
          } catch (error) {
            this._record('err', `结束引擎进程树失败：${messageOf(error)}`, run);
          }
        } else if (!run.processExited && Number.isInteger(child.pid)) {
          try {
            if (run.treeKill) killProcessTree(child.pid);
            // Windows 上本来就是立刻结束；Linux 上 SIGTERM 要等引擎算完手上这一批，忙的时候十几秒都停不下来
            else process.kill(child.pid, 'SIGKILL');
          } catch (error) {
            if (error.code !== 'ESRCH') {
              this._record('err', `首次停止失败：${messageOf(error)}`, run);
            }
          }
        }

        if (!await waitForExit(run, 10_000)) {
          // 已收到 exit 时不再按 PID 杀进程，避免 PID 重用。
          if (run.processExited) {
            throw new Error('进程已退出，但输出管道尚未关闭');
          }
          if (!Number.isInteger(child.pid)) {
            throw new Error('无法取得模型进程 PID');
          }

          let forceError;
          try {
            if (process.platform === 'win32') {
              await execFileAsync('taskkill', [
                '/PID', String(child.pid), '/T', '/F'
              ], {
                windowsHide: true,
                timeout: 5000,
                maxBuffer: 64 * 1024
              });
            } else {
              process.kill(child.pid, 'SIGKILL');
            }
          } catch (error) {
            forceError = error;
          }

          if (!await waitForExit(run, 5000)) {
            const detail = forceError ? `：${messageOf(forceError)}` : '';
            throw new Error(`停止进程失败，进程仍未退出${detail}`);
          }
        }
      }

      await this._closeLog(run);
    })().finally(() => {
      run.termination = null;
    });

    return run.termination;
  }

  // Process-local identity exists during preflight, before a PID or timestamp is available.
  get runToken() { return this._run?.token; }

  async start(overrides = {}) {
    if (['running', 'starting', 'external'].includes(this.state)) {
      throw new Error('已在运行');
    }
    if (this._run || this._stopPromise || this.state === 'stopping') {
      throw new Error('进程正在停止或清理中');
    }

    // 嵌入模型不接受界面传参，固定用配置
    const params = this._defaultParams(this.kind === 'chat' ? validateStartOverrides(overrides) : {});
    const configError = this.startConfigError(params);
    if (configError) throw new Error(configError);

    const command = this._command(params.model);
    const run = {
      token: Symbol(),
      exe: command?.exe ?? this._executable(params.model),
      // 别的引擎（如 PolyStrata 的 Python 服务）会再起子进程：停止时连子进程一起结束
      treeKill: Boolean(command),
      child: null,
      controller: new AbortController(),
      cancelled: false,
      expectedExit: false,
      processExited: false,
      exited: false,
      spawnError: null,
      logError: null,
      logStream: null,
      logFinished: null,
      termination: null
    };
    run.exitPromise = new Promise((resolve) => {
      run.resolveExit = resolve;
    });

    // 预检也占用启动状态，防止同时启动两个进程。
    this._run = run;
    this._params = params;
    this._startedAt = null;
    this.lastError = null;
    this._setState('starting');

    const llama = this.section;

    try {
      const occupied = await probeHealth(llama.host, llama.port, {
        anyResponse: true,
        signal: run.controller.signal
      });
      this._assertRun(run);

      if (occupied) {
        throw new Error('端口已被占用');
      }

      requireFile(run.exe, 'exe');
      requireFile(params.model, 'model');
      if (this.kind === 'vision') requireFile(llama.mmproj, 'mmproj');
      this._openLog(run);

      const auth = command ? null : this._auth();
      const args = command ? this._commandArgs(command) : this._buildArgs(params, auth.args);

      this._record('out', (command ? '正在启动模型引擎：' : '正在启动 llama-server：') + run.exe, run);
      run.child = spawn(run.exe, args, {
        windowsHide: true,
        shell: false,
        ...(command?.cwd ? { cwd: command.cwd } : {}),
        ...(auth?.env ? { env: { ...process.env, ...auth.env } } : {}),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      this._startedAt = new Date().toISOString();
      this._attachChild(run);

      const deadline = Date.now() + this.config.startTimeoutSec * 1000;

      while (true) {
        this._assertRun(run);

        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('启动超时');

        // 不进行密集轮询，首次就绪探测也先等待。
        await delay(Math.min(2000, remaining), undefined, {
          signal: run.controller.signal
        });
        this._assertRun(run);

        const probeRemaining = deadline - Date.now();
        if (probeRemaining <= 0) throw new Error('启动超时');

        const ready = await probeHealth(llama.host, llama.port, {
          timeoutMs: Math.min(1500, probeRemaining),
          signal: run.controller.signal
        });
        this._assertRun(run);

        if (Date.now() >= deadline) throw new Error('启动超时');

        if (ready) {
          // 别的引擎按它自己的配置定上下文（界面选的 ctx 管不到它）：以 /health 报的 max_context 为准
          if (command) {
            const actual = await readHealthContext(llama.host, llama.port);
            this._assertRun(run);
            if (actual !== null && actual !== params.ctx) {
              this._params = { ...this._params, ctx: actual };
              this._record('out', `引擎实际上下文：${actual} token`, run);
            }
          }
          this._record('out', '模型服务已就绪', run);
          this._setState('running');
          return this.status();
        }
      }
    } catch (error) {
      if (run.cancelled) {
        throw new Error('启动已取消');
      }

      let failure = run.spawnError
        ? `启动进程失败：${messageOf(run.spawnError)}`
        : messageOf(error);

      if (this._run !== run) {
        throw new Error(this.lastError ?? failure);
      }

      run.expectedExit = true;
      this._record('err', failure, run);

      try {
        await this._terminate(run);
      } catch (cleanupError) {
        failure += `；清理失败：${messageOf(cleanupError)}`;
      }

      if (run.cancelled) {
        throw new Error('启动已取消');
      }

      if (this._run === run) {
        if (!run.child || run.exited) {
          this._run = null;
          this._startedAt = null;
        }
        this.lastError = failure;
        this._setState('error');
      }

      const startError = new Error(failure);
      if (run.outOfVram) startError.kind = 'vram';
      throw startError;
    }
  }

  async stop() {
    if (this.state === 'external') {
      throw new Error('外部启动的服务不受本程序控制');
    }
    if (this._stopPromise) return this._stopPromise;

    const run = this._run;
    if (!run) {
      this._startedAt = null;
      this.lastError = null;
      this._setState('stopped');
      return this.status();
    }

    run.cancelled = true;
    run.expectedExit = true;
    run.controller.abort();
    this._setState('stopping');

    this._stopPromise = (async () => {
      try {
        await this._terminate(run);
        if (this._run === run) {
          this._run = null;
          this._startedAt = null;
          this.lastError = null;
          this._setState('stopped');
        }
        return this.status();
      } catch (error) {
        this.lastError = messageOf(error);
        this._record('err', this.lastError, run);
        this._setState('error');
        throw error;
      } finally {
        this._stopPromise = null;
      }
    })();

    return this._stopPromise;
  }

  async adoptExternal() {
    if (this._run || this._stopPromise) return false;
    if (this.kind !== 'chat' && this.startConfigError()) return false;

    const ready = await probeHealth(this.section.host, this.section.port);

    if (!ready || this._run || this._stopPromise) return false;

    this._startedAt = null;
    this.lastError = null;
    this._setState('external');
    return true;
  }

  /**
   * 外部实例的状态会在本程序之外变化：查询状态前重新探测一次。
   * external 但探测不通 → stopped；stopped/error 且无自有进程时发现有服务 → 接管为 external。
   */
  async refreshExternal() {
    if (this._run || this._stopPromise) return;
    if (this.state === 'external') {
      const alive = await probeHealth(this.section.host, this.section.port);
      if (!alive && this.state === 'external' && !this._run) {
        this._setState('stopped');
      }
    } else if (this.state === 'stopped' || this.state === 'error') {
      await this.adoptExternal();
    }
  }

  status() {
    const run = this._run;
    const owned = Boolean(
      run?.child &&
      Number.isInteger(run.child.pid) &&
      !run.processExited
    );

    return {
      state: this.state,
      pid: owned ? run.child.pid : null,
      ownedByUs: owned,
      exe: run?.exe ?? null,
      startedAt: this._startedAt,
      params: this.state === 'external' ? null : { ...this._params },
      upstream: `http://${this.section.host}:${this.section.port}`,
      lastError: this.lastError
    };
  }

  logs(sinceSeq = 0) {
    return this._lines
      .filter((line) => line.seq > sinceSeq)
      .slice(0, 200)
      .map((line) => ({ ...line }));
  }

  async dispose() {
    if (this._run) {
      await this.stop();
    }
    await Promise.all([...this._logFinishes]);
  }
}
