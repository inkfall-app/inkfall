// 2024-11-05 HTTP+SSE：一条 GET 流收消息，向 endpoint 事件给出的地址逐条 POST。
import { EventEmitter } from 'node:events';
import { HttpConnection } from './http.mjs';
import { classify, McpLocalError, PendingRequests } from './jsonrpc.mjs';
import { abortError, readSse } from './sse-stream.mjs';

export class SseConnection extends EventEmitter {
  constructor(options) {
    super();
    this.http = new HttpConnection(options);
    this.lifetime = new AbortController();
    this.pending = new PendingRequests();
    this.endpoint = null;
  }

  get alive() {
    return this.endpoint !== null && !this.lifetime.signal.aborted;
  }

  async start(timeoutMs) {
    const { signal } = this.lifetime;
    const timer = setTimeout(() => this.lifetime.abort(new McpLocalError('等待 SSE 提交地址超时', 'timeout')), timeoutMs);
    let stream;
    try {
      const res = await this.http.fetch(undefined, { method: 'GET', headers: { accept: 'text/event-stream' }, signal });
      if (!res.ok || !res.body || !/^text\/event-stream(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '')) {
        await res.body?.cancel();
        throw new McpLocalError(`服务没有打开 SSE 流（HTTP ${res.status}）`, 'protocol');
      }
      stream = readSse(res, signal, true);
      const first = await stream.next();
      if (first.value?.event !== 'endpoint') throw new McpLocalError('SSE 服务没有先给出 endpoint 事件', 'protocol');
      const url = URL.parse(first.value.data.trim(), this.http.url);
      if (!url || !first.value.data.trim() || url.username || url.password || url.href.includes('#')) {
        throw new McpLocalError('SSE 服务给的提交地址无效', 'protocol');
      }
      if (url.origin !== new URL(this.http.url).origin) {
        throw new McpLocalError('SSE 服务给的提交地址不在同一个站点', 'protocol');
      }
      this.endpoint = url.href;
      this.reading = this.receive(stream);
    } catch (error) {
      await stream?.return();
      if (signal.aborted) throw abortError(signal);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async receive(stream) {
    try {
      for await (const { event, data } of stream) {
        if (event !== 'message') continue;
        const message = this.http.parse(data);
        switch (classify(message)) {
          case 'response': this.pending.settle(message); break;
          case 'notification': this.emit('notification', message); break;
          case 'request': void this.answer(message); break;
        }
      }
    } catch { /* 连接结束时统一处理等待中的请求 */ }
    this.drop();
  }

  drop() {
    if (!this.alive) return;
    const error = new McpLocalError('MCP SSE 流已断开', 'closed');
    this.lifetime.abort(error);
    this.pending.rejectAll(error);
    this.emit('drop');
  }

  async post(message, signal) {
    if (!this.alive) throw new McpLocalError('MCP SSE 流已断开', 'closed');
    const signals = [this.lifetime.signal, AbortSignal.timeout(15_000)];
    if (signal) signals.push(signal);
    let response;
    try {
      response = await this.http.fetch(message, { url: this.endpoint, signal: AbortSignal.any(signals) });
    } catch (error) {
      if (error.kind === 'transport') this.drop();
      throw error;
    }
    await response.body?.cancel();
    if (response.status !== 202) {
      if ([400, 404, 405].includes(response.status)) this.drop();
      throw new McpLocalError(`SSE 服务拒绝了提交（HTTP ${response.status}）`, 'transport');
    }
  }

  async request(method, params = {}, { timeoutMs = 60_000, signal, onId } = {}) {
    if (signal?.aborted) throw abortError(signal);
    const cancel = (id, reason) => {
      if (method !== 'initialize') void this.notify('notifications/cancelled', { requestId: id, reason }).catch(() => {});
    };
    const { id, promise } = this.pending.add(timeoutMs, (id) => cancel(id, '超时'));
    const onAbort = () => {
      const error = abortError(signal);
      if (this.pending.map.has(id)) cancel(id, error.kind === 'timeout' ? '超时' : '用户取消');
      this.pending.cancel(id, error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    onId?.(id);
    try {
      const [result] = await Promise.all([promise, this.post({ jsonrpc: '2.0', id, method, params }, signal)]);
      return result;
    } catch (error) {
      this.pending.cancel(id, error);
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  notify(method, params = {}) {
    return this.post({ jsonrpc: '2.0', method, params });
  }

  async answer(message) {
    let reply;
    try {
      const result = await this.requestHandler(message);
      if (result === null) return;
      reply = { jsonrpc: '2.0', id: message.id, result };
    } catch (error) {
      reply = { jsonrpc: '2.0', id: message.id, error: { code: Number.isInteger(error.code) ? error.code : -32603, message: error.message } };
    }
    await this.post(reply).catch(() => {});
  }

  async close() {
    this.lifetime.abort();
    this.pending.rejectAll(new McpLocalError('MCP SSE 连接已关闭', 'closed'));
    await this.reading;
  }
}
