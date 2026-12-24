// 本机 MCP 服务：子进程 + 按行收发 JSON-RPC（设计 10）。
//
// 规范（2026-07-28 stdio）：一行一条消息，消息里不能有换行；stdout 只写协议消息，stderr 是日志；
// 取消请求发 notifications/cancelled；关闭顺序：关输入 → 等退出 → 强杀。
// 不经 shell 启动（命令由 launch.mjs 解析好）。

import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { killProcessTree } from '../process-tree.mjs';
import {
  ERROR, McpLocalError, PendingRequests, RpcError, classify, isObject
} from './jsonrpc.mjs';

const MAX_LINE_BYTES = 16 * 1024 * 1024;

/**
 * 事件：notification(message)、log({ stream, text })、exit({ code, signal })。
 * requestHandler(message) → 结果对象；返回 null 时不发回复。
 */
export class StdioConnection extends EventEmitter {
  constructor({
    file, args = [], env, cwd, windowsVerbatimArguments = false,
    stderrLines = 50, closeGraceMs = 2000, spawnImpl = spawn
  }) {
    super();
    this.options = { file, args, env, cwd, windowsVerbatimArguments };
    this.stderrLines = stderrLines;
    this.closeGraceMs = closeGraceMs;
    this.spawnImpl = spawnImpl;
    this.pending = new PendingRequests();
    this.stderrTail = [];
    this.child = null;
    this.exited = null; // { code, signal }
    this.abandoned = new Set(); // 取消过的请求编号：晚到的回复安静丢掉
    this.exitPromise = null;
    this.buffer = '';
    this.stderrBuffer = '';
    this.requestHandler = (message) => defaultRequestHandler(message.method);
  }

  /** 起进程。进程起不来（找不到文件等）时 reject。 */
  start() {
    if (this.child) return Promise.resolve();
    const { file, args, env, cwd, windowsVerbatimArguments } = this.options;
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawnImpl(file, args, {
          env, cwd, windowsHide: true, windowsVerbatimArguments, shell: false,
          // Linux / macOS：自成一个进程组，npx 这层先退出后还能找到它起的服务
          detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        reject(new McpLocalError(`启动失败：${error.message}`, 'transport'));
        return;
      }
      this.child = child;
      let started = false;
      this.exitPromise = new Promise((done) => {
        child.once('exit', (code, signal) => {
          this.exited = { code, signal };
          // 包装的那层自己退了：连接已经断开，它起的服务没人用了
          if (process.platform !== 'win32' && child.pid) killProcessTree(child.pid, { group: true, exited: true });
          this.flushStderr();
          const tail = this.stderrTail.slice(-5).join('\n');
          const why = code !== null ? `退出代码 ${code}` : `信号 ${signal}`;
          this.pending.rejectAll(new McpLocalError(
            `服务进程已结束（${why}）${tail ? `；最后的输出：\n${tail}` : ''}`, 'closed', tail
          ));
          this.emit('exit', this.exited);
          done(this.exited);
        });
      });
      child.once('spawn', () => {
        started = true;
        resolve();
      });
      child.once('error', (error) => {
        if (!started) {
          this.exited = { code: null, signal: null, error };
          this.pending.rejectAll(new McpLocalError(`启动失败：${error.message}`, 'transport'));
          reject(new McpLocalError(`启动失败：${error.message}`, 'transport'));
        } else {
          this.log('error', error.message);
        }
      });
      child.stdin.on('error', (error) => this.log('error', `写入失败：${error.message}`));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this.onStdout(chunk));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => this.onStderr(chunk));
    });
  }

  get alive() {
    return this.child !== null && this.exited === null;
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  log(stream, text) {
    this.emit('log', { stream, text });
  }

  onStderr(chunk) {
    this.stderrBuffer += chunk;
    let index;
    while ((index = this.stderrBuffer.indexOf('\n')) >= 0) {
      this.pushStderr(this.stderrBuffer.slice(0, index).replace(/\r$/, ''));
      this.stderrBuffer = this.stderrBuffer.slice(index + 1);
    }
    if (this.stderrBuffer.length > 64 * 1024) this.flushStderr();
  }

  flushStderr() {
    if (this.stderrBuffer) this.pushStderr(this.stderrBuffer);
    this.stderrBuffer = '';
  }

  pushStderr(line) {
    const text = line.length > 2000 ? `${line.slice(0, 2000)}…` : line;
    this.stderrTail.push(text);
    if (this.stderrTail.length > this.stderrLines) this.stderrTail.shift();
    this.log('stderr', text);
  }

  onStdout(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) this.onLine(line);
    }
    if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) {
      this.log('error', '一行超过 16 MB，断开');
      this.buffer = '';
      this.kill();
    }
  }

  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.log('stdout', `不是 JSON 的输出：${line.slice(0, 500)}`);
      return;
    }
    const kind = classify(message);
    if (kind === 'response') {
      if (this.pending.settle(message)) return;
      // 取消过的请求晚到的回复是正常的，不算协议问题
      if (this.abandoned.delete(message.id)) this.log('client', `已取消的请求晚到的回复（编号 ${message.id}），丢掉`);
      else this.log('protocol', `收到没人等的回复（编号 ${message.id}）`);
    } else if (kind === 'notification') {
      this.emit('notification', message);
    } else if (kind === 'request') {
      this.answer(message);
    } else {
      this.log('protocol', `认不出的消息：${line.slice(0, 500)}`);
    }
  }

  async answer(message) {
    let reply;
    try {
      const result = await this.requestHandler(message);
      if (result === null) return;
      reply = { jsonrpc: '2.0', id: message.id, result: isObject(result) ? result : {} };
    } catch (error) {
      const code = error instanceof RpcError ? error.code : ERROR.INTERNAL;
      reply = { jsonrpc: '2.0', id: message.id, error: { code, message: error.message || '出错了' } };
    }
    if (this.alive && !this.child.stdin.writableEnded) {
      try {
        this.write(reply);
      } catch (error) {
        this.log('error', `回服务请求失败：${error.message}`);
      }
    }
  }

  write(message) {
    if (!this.alive) throw new McpLocalError('服务进程没有在运行', 'closed');
    // JSON.stringify 会把字符串里的换行转义成 \n，整条消息不会有真正的换行
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** 发请求，等回复的 result。超时发 notifications/cancelled。 */
  request(method, params = {}, { timeoutMs = 60_000, signal, cancelReason = '用户取消', onId } = {}) {
    if (!this.alive) return Promise.reject(new McpLocalError('服务进程没有在运行', 'closed'));
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    const sendCancel = (id, reason) => {
      this.abandoned.add(id);
      if (this.abandoned.size > 100) this.abandoned.delete(this.abandoned.values().next().value);
      try {
        this.notify('notifications/cancelled', { requestId: id, reason });
      } catch { /* 进程已经没了 */ }
    };
    const { id, promise } = this.pending.add(timeoutMs, (requestId) => sendCancel(requestId, '超时'));
    onId?.(id);
    if (signal) {
      const onAbort = () => {
        const error = abortReason(signal);
        sendCancel(id, error.kind === 'timeout' ? '超时' : cancelReason);
        this.pending.cancel(id, error);
      };
      if (signal.aborted) onAbort();
      else {
        signal.addEventListener('abort', onAbort, { once: true });
        promise.finally(() => signal.removeEventListener('abort', onAbort)).catch(() => {});
      }
    }
    try {
      this.write({ jsonrpc: '2.0', id, method, params });
    } catch (error) {
      this.pending.cancel(id, error);
    }
    return promise;
  }

  notify(method, params = {}) {
    this.write({ jsonrpc: '2.0', method, params });
  }

  kill() {
    if (!this.alive) return;
    if (process.platform === 'win32' && this.child.pid) {
      // 连子进程一起杀（npx 会再起一层 node）
      execFile('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      // npx、uvx 会再起一层进程，要一起结束
      if (this.child.pid) killProcessTree(this.child.pid, { group: true });
      this.child.kill('SIGKILL');
    }
  }

  /** 关输入 → 等 closeGraceMs → 强杀。返回时进程已退出。 */
  async close() {
    if (!this.child || this.exited) return;
    try {
      this.child.stdin.end();
    } catch { /* 已关 */ }
    const timer = (ms) => new Promise((resolve) => {
      const handle = setTimeout(resolve, ms);
      handle.unref?.();
    });
    const result = await Promise.race([this.exitPromise, timer(this.closeGraceMs).then(() => null)]);
    if (result) return;
    if (process.platform !== 'win32') {
      try {
        process.kill(-this.child.pid, 'SIGTERM');
      } catch {
        this.child.kill('SIGTERM');
      }
      if (await Promise.race([this.exitPromise, timer(this.closeGraceMs).then(() => null)])) return;
    }
    this.kill();
    await Promise.race([this.exitPromise, timer(5000)]);
  }
}

export async function defaultRequestHandler(method) {
  if (method === 'ping') return {};
  throw new RpcError(ERROR.METHOD_NOT_FOUND, `工作台不支持「${method}」`);
}

function abortReason(signal) {
  return signal.reason instanceof McpLocalError ? signal.reason : new McpLocalError('已取消', 'cancelled');
}
