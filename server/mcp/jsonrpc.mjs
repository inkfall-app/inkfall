// MCP 的 JSON-RPC 基础（设计 10）：错误类型、请求编号、等回复。两种连接（stdio / HTTP）共用。

/** 对方回来的 JSON-RPC 错误（不是本地超时之类）。 */
export class RpcError extends Error {
  constructor(code, message, data, httpStatus = null) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
    this.httpStatus = httpStatus;
  }
}

/** 本地产生的错误：超时、进程退出、连不上、响应格式不对。和对方回的错误分开，免得被当成协议错误。 */
export class McpLocalError extends Error {
  constructor(message, kind = 'local', externalText) {
    super(message);
    this.name = 'McpLocalError';
    this.kind = kind; // timeout | closed | transport | protocol
    if (externalText) this.externalText = externalText;
  }
}

export const ERROR = Object.freeze({
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  HEADER_MISMATCH: -32020,
  MISSING_CLIENT_CAPABILITY: -32021,
  UNSUPPORTED_PROTOCOL_VERSION: -32022
});

/** 新版（2026-07-28）定义的错误码：见到它们就说明对方是新版服务器（研究 04 第 2.1 节）。 */
export const MODERN_ERROR_CODES = new Set([
  ERROR.HEADER_MISMATCH,
  ERROR.MISSING_CLIENT_CAPABILITY,
  ERROR.UNSUPPORTED_PROTOCOL_VERSION
]);

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 把一条收到的消息分成 response / request / notification；不认识的返回 null。 */
export function classify(message) {
  if (!isObject(message) || message.jsonrpc !== '2.0') return null;
  const hasId = Object.hasOwn(message, 'id') && message.id !== null;
  if (typeof message.method === 'string') return hasId ? 'request' : 'notification';
  if (hasId && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) return 'response';
  // 读不出 id 的错误回复（对方解析失败）：当作 response，没有对应的等待者
  if (Object.hasOwn(message, 'error')) return 'response';
  return null;
}

export function errorFromResponse(message, httpStatus = null) {
  const error = isObject(message.error) ? message.error : {};
  const code = Number.isInteger(error.code) ? error.code : ERROR.INTERNAL;
  const text = typeof error.message === 'string' && error.message ? error.message : `错误 ${code}`;
  return new RpcError(code, text, error.data, httpStatus);
}

/**
 * 等回复的表：编号 → { resolve, reject, timer }。
 * 编号用整数递增；每条连接一个。
 */
export class PendingRequests {
  constructor() {
    this.nextId = 1;
    this.map = new Map();
  }

  /** 登记一个请求，返回 { id, promise }。超时后 onTimeout(id) 会被调用（用来发取消）。 */
  add(timeoutMs, onTimeout) {
    const id = this.nextId++;
    let entry;
    const promise = new Promise((resolve, reject) => {
      entry = { resolve, reject, timer: null };
    });
    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (!this.map.has(id)) return;
        this.map.delete(id);
        onTimeout?.(id);
        entry.reject(new McpLocalError(`等了 ${Math.round(timeoutMs / 1000)} 秒没有回复`, 'timeout'));
      }, timeoutMs);
    }
    this.map.set(id, entry);
    return { id, promise };
  }

  /** 收到回复。不认识的编号（已超时、对方乱回）返回 false。 */
  settle(message) {
    const entry = this.map.get(message.id);
    if (!entry) return false;
    this.map.delete(message.id);
    clearTimeout(entry.timer);
    if (Object.hasOwn(message, 'error')) entry.reject(errorFromResponse(message));
    else entry.resolve(isObject(message.result) ? message.result : {});
    return true;
  }

  cancel(id, error) {
    const entry = this.map.get(id);
    if (!entry) return;
    this.map.delete(id);
    clearTimeout(entry.timer);
    entry.reject(error);
  }

  rejectAll(error) {
    for (const [id, entry] of this.map) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.map.delete(id);
    }
  }

  get size() {
    return this.map.size;
  }
}
