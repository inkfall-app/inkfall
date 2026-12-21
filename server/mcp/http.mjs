// 远程 MCP 服务：Streamable HTTP（设计 10）。一条消息一个 POST，回复是 JSON 或这次请求专属的 SSE 流。
//
// 两代共用这一层，区别由 client.mjs 决定：
//   新版（2026-07-28）：每个请求带 MCP-Protocol-Version / Mcp-Method / Mcp-Name 等头；没有会话；
//                      取消 = 关掉这次的响应流；服务器不会在流里发请求。
//   旧版（2025-03-26 ~ 2025-11-25）：initialize 之后服务器可能给 Mcp-Session-Id，之后每个请求带上；
//                      服务器可能在 SSE 流里发请求（ping 等），要 POST 回复。

import { McpLocalError, classify, isObject } from './jsonrpc.mjs';
import { abortError, readSse } from './sse-stream.mjs';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const ACCEPT = 'application/json, text/event-stream';

export class HttpConnection {
  constructor({ url, headers = {}, fetchImpl = globalThis.fetch, redirect = 'error', oauth }) {
    this.url = url;
    this.baseHeaders = headers;
    this.fetchImpl = fetchImpl;
    this.oauth = oauth;
    // 跳转默认不跟：跳到哪儿得先过内网检查（设计 10「安全」），第 2 步接上
    this.redirect = redirect;
    this.useSession = false; // 旧版：记下并回带 Mcp-Session-Id
    this.sessionId = null;
    this.nextId = 1;
    this.lifetime = new AbortController();
  }

  headersFor(extra = {}) {
    const headers = {
      ...this.baseHeaders,
      accept: ACCEPT,
      'content-type': 'application/json',
      ...extra
    };
    if (this.useSession && this.sessionId) headers['mcp-session-id'] = this.sessionId;
    return headers;
  }

  async fetch(body, { url = this.url, headers, signal, method = 'POST', closing = false }) {
    try {
      const options = {
        method,
        headers: this.headersFor(headers),
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: this.redirect,
        signal
      };
      return this.oauth ? await this.oauth.fetch(this.fetchImpl, url, options, { closing }) : await this.fetchImpl(url, options);
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (error instanceof McpLocalError) throw error;
      const cause = error.cause?.code ?? error.cause?.message ?? error.message;
      throw new McpLocalError(this.redact(`连不上 ${safeUrl(this.url)}：${cause}`), 'transport');
    }
  }

  redact(text) {
    return this.oauth?.redact(text) ?? text;
  }

  parse(text) {
    const parsed = parseJson(text);
    return this.oauth?.redactJson(parsed) ?? parsed;
  }

  rememberSession(response) {
    if (!this.useSession) return;
    const id = response.headers.get('mcp-session-id');
    if (id && /^[\x21-\x7e]+$/.test(id)) this.sessionId = id;
  }

  /**
   * 发一个请求，返回 { status, response, bodyText }：
   *   response 是对方的 JSON-RPC 回复（含 result 或 error），读不出来时为 null。
   * 只有连不上、超时、2xx 却读不出回复时才抛错——4xx 交给调用方判断（新旧版探测要看）。
   */
  async request(method, params = {}, {
    headers, timeoutMs = 60_000, signal, onNotification, onRequest, onId, longLived = false
  } = {}) {
    const lifetime = this.lifetime.signal;
    signal = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    const id = this.nextId++;
    const message = { jsonrpc: '2.0', id, method, params };
    const controller = new AbortController();
    const timer = timeoutMs > 0
      ? setTimeout(() => controller.abort(new McpLocalError(`等了 ${Math.round(timeoutMs / 1000)} 秒没有回复`, 'timeout')), timeoutMs)
      : null;
    const onAbort = () => controller.abort(abortError(signal));
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      if (controller.signal.aborted) throw abortError(controller.signal);
      onId?.(id);
      const response = await this.fetch(message, { headers, signal: controller.signal });
      this.rememberSession(response);
      const type = (response.headers.get('content-type') ?? '').toLowerCase();
      if (response.ok && type.startsWith('text/event-stream')) {
        const reply = await this.readStream(response, id, controller.signal, { onNotification, onRequest, headers, longLived });
        return { status: response.status, response: reply, bodyText: '' };
      }
      const bodyText = await readText(response, controller.signal);
      const parsed = this.parse(bodyText);
      const reply = isObject(parsed) && classify(parsed) === 'response' ? parsed : null;
      if (response.ok) {
        if (!reply) throw new McpLocalError(`回复格式不对（HTTP ${response.status}，${type || '没有类型'}）`, 'protocol');
        if (reply.id !== id && reply.id !== null) throw new McpLocalError('回复编号对不上', 'protocol');
      }
      return { status: response.status, response: reply, bodyText: this.redact(bodyText).slice(0, 2000) };
    } catch (error) {
      if (controller.signal.aborted) throw abortError(controller.signal);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 旧版可用 GET 接收与单次 POST 无关的通知。 */
  async listen({ headers, signal, onNotification, onRequest }) {
    const response = await this.fetch(undefined, { method: 'GET', headers, signal });
    if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
      await response.body?.cancel();
      return false;
    }
    await this.readStream(response, undefined, signal, { headers, onNotification, onRequest, longLived: true });
    return true;
  }

  /** 读 SSE 流直到收到编号为 id 的回复；之后关流。 */
  async readStream(response, id, signal, { onNotification, onRequest, headers, longLived }) {
    for await (const { event, data } of readSse(response, signal, longLived)) {
      if (event !== 'message') continue;
      const message = this.parse(data);
      const kind = classify(message);
      if (kind === 'response') {
        if (message.id === id) return message;
      } else if (kind === 'notification') {
        onNotification?.(message);
      } else if (kind === 'request' && onRequest) {
        // 旧版请求等用户回答时继续读流，才能收到取消和进度。
        void this.answer(message, onRequest, headers, signal);
      }
    }
    if (id !== undefined) throw new McpLocalError('流结束了也没收到回复', 'protocol');
    return null;
  }

  async answer(message, onRequest, headers, signal) {
    let reply;
    try {
      const result = await onRequest(message);
      if (result === null) return;
      reply = { jsonrpc: '2.0', id: message.id, result };
    } catch (error) {
      reply = { jsonrpc: '2.0', id: message.id, error: { code: Number.isInteger(error.code) ? error.code : -32603, message: error.message } };
    }
    try {
      const response = await this.fetch(reply, { headers: stripMethodHeaders(headers), signal });
      await response.body?.cancel();
    } catch { /* 回不过去就算了，服务器会超时 */ }
  }

  /** 发通知。新版 HTTP 上核心协议没有客户端通知；旧版要发 notifications/initialized。 */
  async notify(method, params = {}, { headers, timeoutMs = 15_000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new McpLocalError('发通知超时', 'timeout')), timeoutMs);
    try {
      const response = await this.fetch({ jsonrpc: '2.0', method, params }, { headers, signal: controller.signal });
      await response.body?.cancel();
      if (!response.ok) throw new McpLocalError(`通知 ${method} 被拒绝（HTTP ${response.status}）`, 'protocol');
    } catch (error) {
      if (controller.signal.aborted) throw abortError(controller.signal);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 旧版：结束会话（DELETE）。服务器不支持（405）也没关系。 */
  async close() {
    this.lifetime.abort();
    if (!this.useSession || !this.sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await this.fetch(undefined, { method: 'DELETE', headers: {}, signal: controller.signal, closing: true });
      await response.body?.cancel();
    } catch { /* 忽略 */ } finally {
      clearTimeout(timer);
      this.sessionId = null;
    }
  }
}

function stripMethodHeaders(headers = {}) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'mcp-method' || lower === 'mcp-name' || lower.startsWith('mcp-param-')) continue;
    out[key] = value;
  }
  return out;
}

async function readText(response, signal) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  while (true) {
    if (signal?.aborted) {
      reader.cancel().catch(() => {});
      throw abortError(signal);
    }
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      reader.cancel().catch(() => {});
      throw new McpLocalError('回复超过 16 MB', 'protocol');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 日志里的地址不带查询串（可能有令牌）。 */
export function safeUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '（地址格式不对）';
  }
}
