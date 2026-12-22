// 一个 MCP 服务一个客户端（设计 10）：判断新旧版、列工具（翻页）、调工具、回旧版服务器发来的请求。
//
// 两代协议（研究 04 第 2.1 节；规范 2026-07-28「Versioning: Backward Compatibility」）：
//   新版：没有握手，每个请求的 _meta 带版本、客户端信息、客户端能力；server/discover 问服务器情况。
//   旧版：先 initialize，再 notifications/initialized；之后的请求不带这些 _meta。
// 判断：先按新版发 server/discover。认得出的新版回复 → 新版；别的错误（stdio 上还有超时）→ 旧版。

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ERROR, McpLocalError, MODERN_ERROR_CODES, RpcError, errorFromResponse, isObject } from './jsonrpc.mjs';
import { HttpConnection, safeUrl } from './http.mjs';
import { isLoopback } from './oauth-http.mjs';
import { SseConnection } from './sse.mjs';
import { StdioConnection } from './stdio.mjs';
import { buildEnv, resolveLaunch } from './launch.mjs';
import { checkPromptMessage, checkResourceContent, stringFields } from './content.mjs';

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26']);
const SSE_VERSION = '2024-11-05';
const SSE_FALLBACK = new Set([400, 404, 405]);
export const CLIENT_INFO = Object.freeze({ name: 'model-workbench', version: '0.1.0' });

const META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo'
};

const DEFAULT_TIMEOUTS = Object.freeze({ discover: 10_000, request: 60_000, call: 120_000, callMax: 10 * 60_000 });
const MAX_PAGES = 50;
const MAX_INPUT_ROUNDS = 10;
const PUSH_METHODS = new Set(['elicitation/create', 'sampling/createMessage', 'roots/list']);
const NEEDS_CHAT = '这个操作需要追问，只能在对话里由模型调用时使用';
const SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';
const CLIENT_CAPABILITIES = { elicitation: { form: {}, url: {} }, sampling: {}, roots: {} };

function cancelled(signal) {
  return signal.reason instanceof McpLocalError ? signal.reason : new McpLocalError('已取消', 'cancelled');
}

// 网络空闲计时在等用户时暂停，整次调用仍有硬上限。
function toolActivity(signal, timeoutMs, maxMs, onProgress) {
  const controller = new AbortController();
  const hardTimer = setTimeout(() => controller.abort(new McpLocalError('MCP 调用达到总时限', 'timeout')), maxMs);
  const abort = () => controller.abort(cancelled(signal));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let idle;
  let waiting = 0;
  let lastProgress = -Infinity;
  const resetIdle = () => {
    clearTimeout(idle);
    if (!waiting && timeoutMs > 0 && !controller.signal.aborted) {
      idle = setTimeout(() => controller.abort(new McpLocalError(
        `等了 ${Math.round(timeoutMs / 1000)} 秒没有回复`, 'timeout'
      )), timeoutMs);
    }
  };
  return {
    signal: controller.signal,
    resetIdle,
    async wait(run) {
      waiting++;
      resetIdle();
      try {
        return await run();
      } finally {
        waiting--;
        resetIdle();
      }
    },
    progress({ progress, total, message }) {
      if (!Number.isFinite(progress) || controller.signal.aborted) return;
      resetIdle();
      const now = performance.now();
      if (now - lastProgress < 250) return;
      lastProgress = now;
      onProgress?.({
        progress,
        ...(Number.isFinite(total) ? { total } : {}),
        ...(typeof message === 'string' ? { message } : {})
      });
    },
    close() {
      clearTimeout(hardTimer);
      clearTimeout(idle);
      signal?.removeEventListener('abort', abort);
    }
  };
}

// ---------- HTTP 头 ----------

const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** 新版的头值编码：不是"干净的可见 ASCII"就用 =?base64?…?=（规范 Streamable HTTP「Value Encoding」）。 */
export function encodeHeaderValue(value) {
  const text = String(value);
  const plain = /^[\x20-\x7e]*$/.test(text)
    && !/^\s|\s$/.test(text)
    && !(text.startsWith('=?base64?') && text.endsWith('?='));
  return plain ? text : `=?base64?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

// 这些键下面是数据，不是子 schema
const DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples', 'example', 'required', 'description', 'title']);
const HEADER_TYPES = new Set(['string', 'integer', 'boolean']);

/**
 * 找出 inputSchema 里标了 x-mcp-header 的参数。不合规返回 { error }。
 * 规则：值是 HTTP token、不分大小写不重复、参数类型只能是 string / integer / boolean、
 * 只能沿着 properties 一路下来（不能经过 items、oneOf、$ref 等）。
 */
export function headerParams(inputSchema) {
  const found = [];
  const names = new Set();
  let error = null;
  const walk = (node, path, reachable) => {
    if (error || !isObject(node)) return;
    if (Object.hasOwn(node, 'x-mcp-header')) {
      const name = node['x-mcp-header'];
      const type = Array.isArray(node.type) ? node.type.filter((item) => item !== 'null') : [node.type];
      if (typeof name !== 'string' || !TCHAR.test(name)) error = `x-mcp-header 的值「${String(name)}」不是合法的头名`;
      else if (!reachable || path.length === 0) error = `x-mcp-header「${name}」不在 properties 直连的位置上`;
      else if (type.length !== 1 || !HEADER_TYPES.has(type[0])) error = `x-mcp-header「${name}」标在了 ${JSON.stringify(node.type)} 类型上（只允许 string / integer / boolean）`;
      else if (names.has(name.toLowerCase())) error = `x-mcp-header「${name}」重复了`;
      else {
        names.add(name.toLowerCase());
        found.push({ name, path, type: type[0] });
      }
      if (error) return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'x-mcp-header' || DATA_KEYWORDS.has(key)) continue;
      if (key === 'properties' && isObject(value)) {
        for (const [prop, child] of Object.entries(value)) walk(child, [...path, prop], reachable);
      } else if (isObject(value)) {
        walk(value, path, false);
      } else if (Array.isArray(value)) {
        for (const item of value) walk(item, path, false);
      }
    }
  };
  walk(inputSchema, [], true);
  return error ? { error } : { params: found };
}

function paramHeaders(params, args) {
  const headers = {};
  for (const { name, path } of params) {
    let value = args;
    for (const key of path) value = isObject(value) ? value[key] : undefined;
    if (value === undefined || value === null) continue;
    const text = typeof value === 'boolean' ? String(value)
      : typeof value === 'string' || typeof value === 'number' ? String(value)
        : JSON.stringify(value);
    headers[`mcp-param-${name.toLowerCase()}`] = encodeHeaderValue(text);
  }
  return headers;
}

// ---------- 地址 ----------

/** 远程地址只允许 https；本机地址可以 http（设计 10「安全」）。 */
export function checkServerUrl(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new McpLocalError('地址格式不对', 'config');
  }
  if (url.username || url.password || url.hash) throw new McpLocalError('MCP 地址不能含账号、密码或片段', 'config');
  const local = isLoopback(url.hostname);
  if (url.protocol === 'https:') return url.href;
  if (url.protocol === 'http:' && local) return url.href;
  throw new McpLocalError(`只能用 https 地址（本机地址除外）：${safeUrl(text)}`, 'config');
}

// ---------- 客户端 ----------

/** 把 promise 变成不会抛的 { ok, value | error }，好拿来比谁先到。 */
function outcome(promise) {
  return promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
}

function supportsModern(result) {
  return !Array.isArray(result?.supportedVersions) || result.supportedVersions.includes(MODERN_VERSION);
}

export class McpClient extends EventEmitter {
  /**
   * config：{ transport: 'stdio', command, args, cwd, env } 或 { transport: 'http', url, headers }
   * options：clientInfo、timeouts、fetchImpl、spawnImpl、platform/execPath/baseEnv（测试用）
   */
  constructor(config, options = {}) {
    super();
    if (config?.transport !== 'stdio' && config?.transport !== 'http') {
      throw new McpLocalError('transport 只能是 stdio 或 http', 'config');
    }
    this.config = config;
    this.options = options;
    this.transport = config.transport;
    this.clientInfo = options.clientInfo ?? CLIENT_INFO;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...(options.timeouts ?? {}) };
    this.clientCapabilities = CLIENT_CAPABILITIES;
    this.workspace = options.workspace ?? '';
    this.scopes = new Set();
    this.calls = new Map();
    this.callLifetime = new AbortController();
    this.listener = null;
    this.conn = null;
    this.detected = options.detected ?? null;
    this.connecting = null;
    this.reset();
    if (this.transport === 'http') this.url = checkServerUrl(config.url);
    else {
      this.launch = resolveLaunch(config.command, config.args ?? [], {
        platform: options.platform, execPath: options.execPath, env: options.baseEnv
      });
    }
  }

  reset() {
    this.era = null; // 'modern' | 'legacy'
    this.protocolVersion = null;
    this.serverInfo = null;
    this.capabilities = null;
    this.instructions = '';
    this.tools = new Map();
    this.toolsChanged = false;
  }

  get warnings() {
    return this.launch?.warnings ?? [];
  }

  // ----- 连接 -----

  makeConnection(mode) {
    if (this.transport === 'http') {
      const options = { url: this.url, headers: this.config.headers ?? {}, fetchImpl: this.options.fetchImpl, oauth: this.options.oauth };
      if (mode !== 'sse') return new HttpConnection(options);
      const conn = new SseConnection(options);
      conn.on('drop', () => {
        if (this.conn === conn && this.era) this.emit('disconnect');
      });
      return this.bindSharedStream(conn);
    }
    const conn = new StdioConnection({
      file: this.launch.file,
      args: this.launch.args,
      windowsVerbatimArguments: this.launch.windowsVerbatimArguments,
      env: buildEnv(this.config.env ?? {}, this.options.baseEnv, this.options.platform),
      cwd: this.config.cwd || undefined,
      spawnImpl: this.options.spawnImpl,
      closeGraceMs: this.options.closeGraceMs
    });
    this.bindSharedStream(conn);
    conn.on('log', (entry) => this.emit('log', entry));
    conn.on('exit', (info) => {
      if (this.conn === conn) this.listener?.abort();
      this.emit('exit', info);
    });
    return conn;
  }

  bindSharedStream(conn) {
    conn.requestHandler = (message) => {
      // 共用一条流，归给这个服务最新还在执行的对话工具。
      const scopes = [...this.scopes].filter((scope) => scope.conn === conn);
      const related = message.params?._meta?.['io.modelcontextprotocol/relatedRequestId'];
      const scope = scopes.find((item) => related !== undefined && item.id === related)
        ?? scopes.findLast((item) => item.method === 'tools/call' && item.call?.ctx)
        ?? scopes.findLast((item) => item.call?.ctx) ?? scopes.at(-1);
      return this.onServerRequest(message, scope);
    };
    conn.on('notification', (message) => {
      if (this.era !== 'modern' || message.params?._meta?.[SUBSCRIPTION_ID] === undefined) {
        this.onNotification(message, conn);
      }
    });
    return conn;
  }

  async startConnection(mode) {
    this.conn = this.makeConnection(mode);
    if (mode === 'sse') await this.conn.start(this.timeouts.discover);
    else if (this.transport === 'stdio') await this.conn.start();
  }

  get sharedStream() {
    return this.transport === 'stdio' || this.conn instanceof SseConnection;
  }

  /** 连上并判断新旧版。 */
  async connect() {
    if (this.conn && this.era && this.isAlive()) return this.describe();
    if (!this.connecting) this.connecting = this.connectOnce().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async connectOnce() {
    const { signal } = this.callLifetime;
    await this.closeConnection();
    if (signal.aborted) throw cancelled(signal);
    this.reset();
    try {
      await this.startConnection(this.detected);
      if (signal.aborted) throw cancelled(signal);
      if (this.transport === 'stdio') await this.detectStdio();
      else if (this.detected === 'sse' || this.detected === 'legacy') await this.legacyInitialize();
      else await this.detectHttp(signal);
      if (signal.aborted) throw cancelled(signal);
    } catch (error) {
      if (signal.aborted) throw cancelled(signal);
      await this.closeConnection();
      if (!this.detected || error.kind === 'auth' || this.transport !== 'http') throw error;
      this.detected = null;
      this.reset();
      try {
        if (signal.aborted) throw cancelled(signal);
        await this.startConnection();
        await this.detectHttp(signal);
      } catch (retry) {
        if (!signal.aborted) await this.closeConnection();
        throw retry;
      }
    }
    if (signal.aborted) throw cancelled(signal);
    if (!this.isAlive()) throw new McpLocalError('MCP 连接已关闭', 'closed');
    if (this.transport === 'http') this.detected = this.sharedStream ? 'sse' : this.era;
    this.emit('connected', this.describe());
    this.listenForChanges();
    return this.describe();
  }

  isAlive() {
    return this.conn instanceof HttpConnection || this.conn?.alive === true;
  }

  describe() {
    return {
      era: this.era,
      transport: this.transport === 'stdio' ? 'stdio' : this.sharedStream ? 'sse' : 'streamable-http',
      protocolVersion: this.protocolVersion,
      serverInfo: this.serverInfo,
      capabilities: this.capabilities,
      instructions: this.instructions
    };
  }

  modernMeta() {
    return {
      [META.protocolVersion]: MODERN_VERSION,
      [META.clientInfo]: this.clientInfo,
      [META.clientCapabilities]: this.clientCapabilities
    };
  }

  // stdio 探测：先发 server/discover。规定时间内回了就按回的定；没回音不一定是旧版——
  // npx 首次下载、加载大依赖的新版服务器也会慢。所以超时后不放弃探测，同时发旧版握手，
  // 谁先给出明确结果算谁（按顺序处理消息的服务器会先回探测）。
  async detectStdio() {
    const probe = new AbortController();
    const discover = outcome(this.conn.request('server/discover', { _meta: this.modernMeta() }, { timeoutMs: 0, signal: probe.signal, cancelReason: '不再需要' }));
    let timer;
    const first = await Promise.race([discover, new Promise((resolve) => { timer = setTimeout(resolve, this.timeouts.discover, null); })]);
    clearTimeout(timer);
    if (first) return this.onStdioDiscover(first, () => this.legacyInitialize());

    this.emit('log', { stream: 'client', text: `探测 ${this.timeouts.discover} 毫秒没回音，同时按旧版握手，谁先明确回应算谁` });
    const init = new AbortController();
    const initialize = outcome(this.sendInitialize({ signal: init.signal, cancelReason: '不再需要' }));
    const winner = await Promise.race([discover.then((o) => ['discover', o]), initialize.then((o) => ['initialize', o])]);
    if (winner[0] === 'discover') {
      const legacy = async () => {
        const result = await initialize;
        if (!result.ok) throw result.error;
        return this.applyInitialize(result.value);
      };
      // 探测回了"支持新版"才撤回握手；回了别的还要用握手的结果
      if (winner[1].ok && supportsModern(winner[1].value)) init.abort();
      return this.onStdioDiscover(winner[1], legacy);
    }
    const initResult = winner[1];
    if (initResult.ok) {
      probe.abort();
      return this.applyInitialize(initResult.value);
    }
    if (!(initResult.error instanceof RpcError)) {
      probe.abort();
      if (initResult.error.kind === 'closed') return this.onStdioDiscover(initResult, null);
      throw initResult.error;
    }
    // 握手被拒（新版服务器不认 initialize）：再等探测一会儿
    const late = await Promise.race([discover, new Promise((resolve) => { timer = setTimeout(resolve, this.timeouts.request, null); })]);
    clearTimeout(timer);
    if (!late) {
      probe.abort();
      throw new McpLocalError(`服务器不回探测，也不接受旧版握手：${initResult.error.message}`, 'protocol', initResult.error.message);
    }
    return this.onStdioDiscover(late, () => { throw initResult.error; });
  }

  /** 处理探测结果；legacy() 是"按旧版来"的做法。 */
  async onStdioDiscover({ ok, value, error }, legacy) {
    if (ok) return this.applyDiscover(value, legacy);
    if (error instanceof RpcError) {
      if (MODERN_ERROR_CODES.has(error.code)) return this.onModernProbeError(error, legacy);
      return legacy();
    }
    if (error.kind === 'timeout') return this.legacyInitialize();
    if (error.kind === 'closed') {
      // 有的旧版服务器见到不认识的请求直接退出：重启一次，按旧版握手
      this.emit('log', { stream: 'client', text: '探测时服务进程退出了，按旧版重新启动' });
      await this.startConnection();
      return this.legacyInitialize();
    }
    throw error;
  }

  async detectHttp(signal) {
    const { status, response, bodyText } = await this.conn.request(
      'server/discover',
      { _meta: this.modernMeta() },
      { headers: this.modernHeaders('server/discover'), timeoutMs: this.timeouts.discover }
    );
    if (response && Object.hasOwn(response, 'result') && status >= 200 && status < 300) {
      return this.applyDiscover(isObject(response.result) ? response.result : {});
    }
    const error = response?.error ? errorFromResponse(response, status) : null;
    if (error && MODERN_ERROR_CODES.has(error.code)) return this.onModernProbeError(error);
    if (error && error.code === ERROR.METHOD_NOT_FOUND && status === 404) {
      // 新版服务器却没实现 server/discover（规范要求必须有）：按新版、能力未知处理
      this.era = 'modern';
      this.protocolVersion = MODERN_VERSION;
      this.capabilities = null;
      return undefined;
    }
    if (status === 401) throw new McpLocalError('这个 MCP 服务需要登录，请在设置 → MCP 里登录', 'auth');
    if (status === 403) {
      const excerpt = bodyText?.slice(0, 200);
      const error = new McpLocalError(`服务拒绝了请求（HTTP 403）${excerpt ? `：${excerpt}` : ''}`, 'transport', excerpt);
      error.httpStatus = status;
      throw error;
    }
    if (status >= 500) throw new McpLocalError(`服务出错（HTTP ${status}）`, 'transport');
    // 400 / 404 / 405、或 2xx 里回了别的错误：旧版
    try {
      return await this.legacyInitialize();
    } catch (error) {
      if (!SSE_FALLBACK.has(status) || !SSE_FALLBACK.has(error.httpStatus)) throw error;
      await this.closeConnection();
      if (signal.aborted) throw cancelled(signal);
      await this.startConnection('sse');
      return this.legacyInitialize();
    }
  }

  onModernProbeError(error, legacy = () => this.legacyInitialize()) {
    if (error.code === ERROR.UNSUPPORTED_PROTOCOL_VERSION) {
      const supported = Array.isArray(error.data?.supported) ? error.data.supported.filter((item) => typeof item === 'string') : [];
      if (supported.some((item) => LEGACY_VERSIONS.includes(item)) && !supported.includes(MODERN_VERSION)) return legacy();
      const versions = supported.join(' / ');
      throw new McpLocalError(
        `服务器支持的协议版本是 ${versions || '（没说）'}，工作台支持 ${[MODERN_VERSION, ...LEGACY_VERSIONS].join(' / ')}`,
        'protocol', versions
      );
    }
    throw new McpLocalError(`服务器拒绝了探测请求：${error.message}（${error.code}）`, 'protocol', error.message);
  }

  applyDiscover(result, legacy = () => this.legacyInitialize()) {
    const supported = Array.isArray(result.supportedVersions) ? result.supportedVersions : null;
    if (supported && !supported.includes(MODERN_VERSION)) {
      if (supported.some((item) => LEGACY_VERSIONS.includes(item))) return legacy();
      const versions = supported.join(' / ');
      throw new McpLocalError(`服务器只支持 ${versions}`, 'protocol', versions);
    }
    this.era = 'modern';
    this.protocolVersion = MODERN_VERSION;
    this.capabilities = isObject(result.capabilities) ? result.capabilities : {};
    const info = result._meta?.[META.serverInfo] ?? result.serverInfo;
    this.serverInfo = isObject(info) ? { name: String(info.name ?? ''), version: String(info.version ?? ''), title: info.title } : null;
    this.instructions = typeof result.instructions === 'string' ? result.instructions : '';
    return undefined;
  }

  async legacyInitialize() {
    return this.applyInitialize(await this.sendInitialize());
  }

  /** 发旧版 initialize，返回 result（还没检查版本）。 */
  async sendInitialize({ signal, cancelReason } = {}) {
    const capabilities = { ...this.clientCapabilities, roots: { listChanged: true } };
    const params = { protocolVersion: LEGACY_VERSIONS[0], capabilities, clientInfo: this.clientInfo };
    if (this.sharedStream) return this.conn.request('initialize', params, { timeoutMs: this.timeouts.request, signal, cancelReason });
    this.conn.useSession = true;
    this.conn.sessionId = null;
    const reply = await this.conn.request('initialize', params, {
      timeoutMs: this.timeouts.request,
      onRequest: (message) => this.onServerRequest(message),
      onNotification: (message) => this.onNotification(message, this.conn)
    });
    return this.unwrapHttp(reply);
  }

  async applyInitialize(result) {
    const version = result.protocolVersion;
    if (!LEGACY_VERSIONS.includes(version) && !(this.sharedStream && version === SSE_VERSION)) {
      throw new McpLocalError(`服务器回的协议版本是 ${version ?? '（没有）'}，工作台支持 ${[MODERN_VERSION, ...LEGACY_VERSIONS].join(' / ')}`, 'protocol', version == null ? undefined : String(version));
    }
    this.era = 'legacy';
    this.protocolVersion = version;
    this.capabilities = isObject(result.capabilities) ? result.capabilities : {};
    this.serverInfo = isObject(result.serverInfo)
      ? { name: String(result.serverInfo.name ?? ''), version: String(result.serverInfo.version ?? ''), title: result.serverInfo.title }
      : null;
    this.instructions = typeof result.instructions === 'string' ? result.instructions : '';
    await this.conn.notify('notifications/initialized', {}, { headers: this.legacyHeaders() });
  }

  // ----- 请求 -----

  modernHeaders(method, name) {
    const headers = { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': method };
    if (name !== undefined) headers['mcp-name'] = encodeHeaderValue(name);
    return headers;
  }

  legacyHeaders() {
    // 2025-03-26 还没有这个头；之后的版本要求带
    return !this.sharedStream && this.protocolVersion && this.protocolVersion !== '2025-03-26'
      ? { 'mcp-protocol-version': this.protocolVersion }
      : {};
  }

  unwrapHttp({ status, response, bodyText }) {
    if (response?.error) throw errorFromResponse(response, status);
    if (status < 200 || status >= 300 || !response) {
      const excerpt = bodyText?.slice(0, 200);
      const error = new McpLocalError(`HTTP ${status}${excerpt ? `：${excerpt}` : ''}`, 'transport', excerpt);
      error.httpStatus = status;
      throw error;
    }
    return isObject(response.result) ? response.result : {};
  }

  /**
   * 发一个请求，按当前是哪一代协议加 _meta / 头。name 是要放进 Mcp-Name 的值（tools/call 的工具名等）。
   * stdio 进程没了会先重新连（规范：进程意外退出客户端应重启它）。
   */
  async request(method, params = {}, {
    name, headers = {}, timeoutMs = this.timeouts.request, signal, capability, call
  } = {}) {
    if (signal?.aborted) throw cancelled(signal);
    if (!this.conn || !this.era || !this.isAlive()) await this.connect();
    if (capability) this.checkCapability(capability, signal);
    const modern = this.era === 'modern';
    const sharedStream = this.sharedStream;
    const body = modern ? { ...params, _meta: { ...params._meta, ...this.modernMeta() } } : params;
    const conn = this.conn;
    const send = async () => {
      if (signal?.aborted) throw cancelled(signal);
      const scope = {
        conn, method, call, signal, inbound: new Map(), needsChat: false,
        progressToken: params._meta?.progressToken
      };
      this.scopes.add(scope);
      try {
        call?.activity.resetIdle();
        const timing = { timeoutMs: call ? 0 : timeoutMs, signal, onId: (id) => { scope.id = id; } };
        if (sharedStream) return await conn.request(method, body, timing);
        return await conn.request(method, body, {
          ...timing,
          headers: modern ? { ...this.modernHeaders(method, name), ...headers } : this.legacyHeaders(),
          onNotification: (message) => this.onNotification(message, conn, scope),
          onRequest: modern ? undefined : (message) => this.onServerRequest(message, scope)
        });
      } finally {
        this.scopes.delete(scope);
        for (const item of scope.inbound.values()) item.cancel.abort();
        // oxlint-disable-next-line no-unsafe-finally -- 需要用户在场时，用这个错误替换原来的
        if (scope.needsChat) throw new McpLocalError(NEEDS_CHAT, 'input_required');
      }
    };
    let reply = await send();
    if (sharedStream) return reply;
    if (!modern && reply.status === 404 && conn.sessionId && this.conn === conn) {
      // 旧版：会话过期了，重新握手再试一次
      this.emit('log', { stream: 'client', text: '会话过期，重新握手' });
      await this.legacyInitialize();
      this.listenForChanges();
      if (capability) this.checkCapability(capability, signal);
      reply = await send();
    }
    return this.unwrapHttp(reply);
  }

  /** 旧版服务器主动发来的请求。 */
  async onServerRequest({ id, method, params = {} }, scope) {
    if (this.era === 'modern') return null;
    if (method === 'ping') return {};
    if (!PUSH_METHODS.has(method)) throw new RpcError(ERROR.METHOD_NOT_FOUND, `工作台还不支持「${method}」`);
    if (!scope?.call?.ctx || scope.signal?.aborted) {
      if (scope?.method === 'resources/read' || scope?.method === 'prompts/get') scope.needsChat = true;
      throw new RpcError(ERROR.INVALID_REQUEST, NEEDS_CHAT);
    }
    if (scope.inbound.has(id)) throw new RpcError(ERROR.INVALID_REQUEST, '服务重复使用了请求编号');
    if (method === 'elicitation/create' && params?.mode === 'url' && typeof params.elicitationId !== 'string') {
      throw new RpcError(ERROR.INVALID_PARAMS, '旧版网址追问缺少编号');
    }
    const cancel = new AbortController();
    const complete = new AbortController();
    scope.inbound.set(id, { cancel, complete, elicitationId: method === 'elicitation/create' && params?.mode === 'url' ? params.elicitationId : undefined });
    try {
      const signal = AbortSignal.any([scope.signal, cancel.signal]);
      const result = await scope.call.activity.wait(() => this.fulfillInput(method, params, scope.call.ctx, signal, complete.signal));
      return cancel.signal.aborted ? null : result;
    } catch (error) {
      if (cancel.signal.aborted) return null;
      throw error;
    } finally {
      scope.inbound.delete(id);
    }
  }

  fulfillInput(method, params, ctx, signal, completed) {
    if (!PUSH_METHODS.has(method)) throw new RpcError(ERROR.METHOD_NOT_FOUND, `工作台还不支持「${method}」`);
    if (!isObject(params)) throw new RpcError(ERROR.INVALID_PARAMS, 'MCP 请求参数必须是对象');
    if (method === 'roots/list') {
      return { roots: this.workspace ? [{ uri: pathToFileURL(this.workspace).href, name: '工作区' }] : [] };
    }
    if (!ctx.interact) throw new RpcError(ERROR.INVALID_REQUEST, NEEDS_CHAT);
    return ctx.interact(method, params, { signal, completed });
  }

  onNotification(message, conn, scope) {
    if (conn !== this.conn) return;
    const { method, params = {} } = message;
    if (method === 'notifications/tools/list_changed') {
      this.toolsChanged = true;
      this.emit('toolsChanged');
    } else if (method === 'notifications/progress' && isObject(params)) {
      if (!scope || scope.progressToken === params.progressToken) this.calls.get(params.progressToken)?.progress(params);
    } else if (this.era === 'legacy' && isObject(params)
      && (method === 'notifications/cancelled' || method === 'notifications/elicitation/complete')) {
      const scopes = scope ? [scope] : [...this.scopes].filter((item) => item.conn === conn);
      for (const item of scopes) {
        if (method === 'notifications/cancelled') item.inbound.get(params.requestId)?.cancel.abort();
        else if (typeof params.elicitationId === 'string') {
          for (const pending of item.inbound.values()) {
            if (pending.elicitationId === params.elicitationId) pending.complete.abort();
          }
        }
      }
    } else if (method === 'notifications/message') {
      const p = params ?? {};
      const text = typeof p.data === 'string' ? p.data : JSON.stringify(p.data);
      this.emit('log', { stream: `server:${p.level ?? 'info'}`, text: String(text).slice(0, 2000) });
    }
    this.emit('notification', message);
  }

  async setWorkspace(workspace) {
    if (workspace === this.workspace) return;
    this.workspace = workspace;
    if (this.era === 'legacy' && this.conn && this.isAlive()) {
      await this.conn.notify('notifications/roots/list_changed', {}, { headers: this.legacyHeaders() });
    }
  }

  listenForChanges() {
    const notifications = {};
    for (const kind of ['tools', 'resources', 'prompts']) {
      if (this.capabilities?.[kind]?.listChanged === true) notifications[`${kind}ListChanged`] = true;
    }
    const modern = this.era === 'modern';
    if (modern && !Object.keys(notifications).length) return;
    if (!modern && this.sharedStream) return;
    const conn = this.conn;
    if (!conn) return;
    this.listener?.abort();
    const controller = new AbortController();
    this.listener = controller;
    const { signal } = controller;
    const listen = async () => {
      let backoff = 1000;
      while (!signal.aborted && this.conn === conn && this.isAlive()) {
        let id;
        let ackTimer;
        const startedAt = performance.now();
        const onNotification = (message) => {
          if (modern && this.transport === 'stdio' && message.params?._meta?.[SUBSCRIPTION_ID] !== id) return;
          if (message.method === 'notifications/subscriptions/acknowledged') clearTimeout(ackTimer);
          if (!modern || message.method !== 'notifications/cancelled') this.onNotification(message, conn);
        };
        const cancelStdio = (message) => {
          if (message.method === 'notifications/cancelled' && message.params?.requestId === id) {
            conn.pending.cancel(id, new McpLocalError('服务结束了订阅', 'closed'));
          } else onNotification(message);
        };
        try {
          if (!modern) {
            if (!await conn.listen({ headers: this.legacyHeaders(), signal, onNotification, onRequest: (message) => this.onServerRequest(message) })) return;
          } else {
            const attempt = new AbortController();
            ackTimer = setTimeout(() => attempt.abort(), this.timeouts.request);
            ackTimer.unref?.();
            const options = {
              signal: AbortSignal.any([signal, attempt.signal]), timeoutMs: 0, onNotification,
              headers: this.modernHeaders('subscriptions/listen'), onId: (value) => { id = value; }, longLived: true
            };
            if (this.transport === 'stdio') conn.on('notification', cancelStdio);
            const reply = await conn.request('subscriptions/listen', { notifications, _meta: this.modernMeta() }, options);
            if (this.transport === 'http') this.unwrapHttp(reply);
          }
        } catch (error) {
          if (!signal.aborted) this.emit('log', { stream: 'client', text: `变更订阅断开：${error.message}` });
          if (error.kind === 'auth') return;
        } finally {
          clearTimeout(ackTimer);
          if (this.transport === 'stdio') conn.off('notification', cancelStdio);
        }
        if (performance.now() - startedAt > 30_000) backoff = 1000;
        try {
          await delay(backoff, undefined, { signal, ref: false });
        } catch {
          return;
        }
        backoff = Math.min(backoff * 2, 30_000);
      }
    };
    void listen();
  }

  // ----- 工具 -----

  /** 翻页拉全部工具。返回 { tools, rejected }；rejected 是被剔除的工具和原因。 */
  async listTools({ signal } = {}) {
    if (!this.era) await this.connect();
    if (this.capabilities && !isObject(this.capabilities.tools)) {
      this.tools = new Map();
      return { tools: [], rejected: [] };
    }
    const tools = [];
    const rejected = [];
    const names = new Set();
    const seenCursors = new Set();
    let cursor = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, { signal });
      if (result.resultType && result.resultType !== 'complete') {
        throw new McpLocalError(`tools/list 回的是 ${result.resultType}，工作台还处理不了`, 'protocol');
      }
      for (const raw of Array.isArray(result.tools) ? result.tools : []) {
        const checked = this.checkTool(raw, names);
        if (checked.error) rejected.push({ name: isObject(raw) ? String(raw.name ?? '') : '', reason: checked.error });
        else {
          names.add(checked.tool.name);
          tools.push(checked.tool);
        }
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
      if (!cursor) break;
      if (seenCursors.has(cursor)) {
        this.emit('log', { stream: 'client', text: `tools/list 翻页游标重复（${cursor.slice(0, 40)}），停止翻页` });
        break;
      }
      seenCursors.add(cursor);
    }
    for (const item of rejected) {
      this.emit('log', { stream: 'client', text: `剔除工具「${item.name}」：${item.reason}` });
    }
    this.tools = new Map(tools.map((tool) => [tool.name, tool]));
    this.toolsChanged = false;
    return { tools, rejected };
  }

  checkTool(raw, names) {
    if (!isObject(raw)) return { error: '不是对象' };
    if (typeof raw.name !== 'string' || raw.name === '') return { error: '没有名字' };
    if (names.has(raw.name)) return { error: '名字重复' };
    const inputSchema = raw.inputSchema === undefined ? { type: 'object' } : raw.inputSchema;
    if (!isObject(inputSchema)) return { error: 'inputSchema 不是对象' };
    let header = [];
    if (this.transport === 'http') {
      const found = headerParams(inputSchema);
      if (found.error) return { error: found.error };
      header = found.params;
    }
    return {
      tool: {
        name: raw.name,
        title: typeof raw.title === 'string' ? raw.title : (typeof raw.annotations?.title === 'string' ? raw.annotations.title : ''),
        description: typeof raw.description === 'string' ? raw.description : '',
        inputSchema,
        outputSchema: isObject(raw.outputSchema) ? raw.outputSchema : null,
        annotations: isObject(raw.annotations) ? raw.annotations : {},
        headerParams: header
      }
    };
  }

  /**
   * 调工具。返回 { content, structuredContent, isError }。
   * 协议错误（不认识的工具、参数不对等）抛 RpcError；超时、断开抛 McpLocalError。
   */
  async callTool(name, args = {}, { signal, timeoutMs = this.timeouts.call, ctx, onProgress } = {}) {
    if (!isObject(args)) throw new McpLocalError('参数必须是 JSON 对象', 'config');
    const progressToken = randomUUID();
    return this.withCall({ signal, timeoutMs, ctx, onProgress, progressToken }, async (call) => {
      if (!this.conn || !this.era || !this.isAlive()) await this.connect();
      const params = { name, arguments: args, _meta: { progressToken } };
      let retryHeader = this.transport === 'http';
      const send = async (body) => {
        const tool = this.tools.get(name);
        const headers = this.transport === 'http' && this.era === 'modern' && tool
          ? paramHeaders(tool.headerParams, args)
          : {};
        return this.request('tools/call', body, { name, headers, signal: call.activity.signal, call });
      };
      const result = await this.inputRounds(params, async (body) => {
        try {
          return await send(body);
        } catch (error) {
          if (!retryHeader || !(error instanceof RpcError) || error.code !== ERROR.HEADER_MISMATCH) throw error;
          // 头和工具参数的标注可能变了，重拉列表后只重试一次。
          retryHeader = false;
          await this.listTools({ signal: call.activity.signal });
          return send(body);
        }
      }, call);
      if (result.resultType === 'input_required') {
        return { content: [{ type: 'text', text: NEEDS_CHAT }], structuredContent: undefined, isError: true, inputRequired: true };
      }
      if (result.resultType && result.resultType !== 'complete') {
        throw new McpLocalError('tools/call 回了工作台还处理不了的结果类型', 'protocol');
      }
      return {
        content: Array.isArray(result.content) ? result.content.filter(isObject) : [],
        structuredContent: result.structuredContent,
        isError: result.isError === true
      };
    });
  }

  async withCall({ signal, timeoutMs, ctx, onProgress, progressToken }, run) {
    const lifetime = this.callLifetime.signal;
    const activity = toolActivity(signal ? AbortSignal.any([signal, lifetime]) : lifetime,
      timeoutMs, this.timeouts.callMax, onProgress);
    if (progressToken) this.calls.set(progressToken, activity);
    try {
      return await run({ ctx, activity });
    } finally {
      activity.close();
      this.calls.delete(progressToken);
    }
  }

  async inputRounds(params, send, call) {
    let result = await send(params);
    for (let round = 0; result.resultType === 'input_required' && call?.ctx && this.era === 'modern'; round++) {
      if (round === MAX_INPUT_ROUNDS) throw new McpLocalError('MCP 追问超过 10 轮', 'protocol');
      const { requestState, inputRequests } = result;
      if ((inputRequests !== undefined && !isObject(inputRequests))
        || (requestState !== undefined && typeof requestState !== 'string')) {
        throw new McpLocalError('MCP 追问的请求格式不对', 'protocol');
      }
      const requests = Object.entries(inputRequests ?? {});
      if (!requests.length && requestState === undefined) throw new McpLocalError('MCP 追问没有提供请求或状态', 'protocol');
      const { signal } = call.activity;
      const responses = await call.activity.wait(async () => {
        if (!requests.length) {
          await delay(250, undefined, { signal }).catch(() => { throw cancelled(signal); });
          return [];
        }
        const roundAbort = new AbortController();
        const roundSignal = AbortSignal.any([signal, roundAbort.signal]);
        try {
          return await Promise.all(requests.map(async ([key, input]) => {
            const response = await this.fulfillInput(input?.method, input?.params ?? {}, call.ctx, roundSignal);
            return [key, response];
          }));
        } finally {
          roundAbort.abort();
        }
      });
      result = await send({
        ...params,
        ...(responses.length ? { inputResponses: Object.fromEntries(responses) } : {}),
        ...(requestState === undefined ? {} : { requestState })
      });
    }
    return result;
  }

  // ----- 资源和提示模板 -----

  checkCapability(capability, signal) {
    if (signal?.aborted) throw new McpLocalError('已取消', 'cancelled');
    if (!isObject(this.capabilities?.[capability])) {
      throw new McpLocalError(`这个服务没有提供${capability === 'resources' ? '资源' : '提示模板'}`, 'protocol');
    }
  }

  async contentRequest(capability, method, params, { ctx, ...options }) {
    const send = (body, call) => this.request(method, body, {
      ...options, capability, call, signal: call?.activity.signal ?? options.signal
    });
    const result = ctx
      ? await this.withCall({ ctx, signal: options.signal, timeoutMs: this.timeouts.request },
        (call) => this.inputRounds(params, (body) => send(body, call), call))
      : await send(params);
    if (result.resultType === 'input_required') {
      throw new McpLocalError(NEEDS_CHAT, 'input_required');
    }
    if (result.resultType && result.resultType !== 'complete') {
      throw new McpLocalError(`${method} 回了工作台还处理不了的结果类型`, 'protocol');
    }
    return result;
  }

  async listContent(capability, method, key, check, { signal } = {}) {
    const items = [];
    const seenCursors = new Set();
    let cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.contentRequest(capability, method, cursor ? { cursor } : {}, { signal });
      for (const raw of Array.isArray(result[key]) ? result[key] : []) {
        const item = check(raw);
        if (item) items.push(item);
      }
      cursor = typeof result.nextCursor === 'string' ? result.nextCursor : '';
      if (!cursor) break;
      if (seenCursors.has(cursor)) {
        this.emit('log', { stream: 'client', text: `${method} 翻页游标重复，停止翻页` });
        break;
      }
      seenCursors.add(cursor);
    }
    return items;
  }

  listResources(options) {
    return this.listContent('resources', 'resources/list', 'resources', (raw) => checkResource(raw, 'uri'), options);
  }

  listResourceTemplates(options) {
    return this.listContent('resources', 'resources/templates/list', 'resourceTemplates', (raw) => checkResource(raw, 'uriTemplate'), options);
  }

  async readResource(uri, { signal, ctx } = {}) {
    if (typeof uri !== 'string' || !uri.trim()) throw new McpLocalError('要指定资源 URI', 'config');
    const result = await this.contentRequest('resources', 'resources/read', { uri }, { name: uri, signal, ctx });
    return { contents: Array.isArray(result.contents) ? result.contents.map(checkResourceContent).filter(Boolean) : [] };
  }

  listPrompts(options) {
    return this.listContent('prompts', 'prompts/list', 'prompts', checkPrompt, options);
  }

  async getPrompt(name, args, { signal } = {}) {
    if (typeof name !== 'string' || !name.trim()) throw new McpLocalError('要指定提示模板名', 'config');
    if (args !== undefined && (!isObject(args) || Object.values(args).some((value) => typeof value !== 'string'))) {
      throw new McpLocalError('提示模板参数必须是文字', 'config');
    }
    const params = args === undefined ? { name } : { name, arguments: args };
    const result = await this.contentRequest('prompts', 'prompts/get', params, { name, signal });
    return {
      ...stringFields(result, ['description']),
      messages: Array.isArray(result.messages) ? result.messages.map(checkPromptMessage).filter(Boolean) : []
    };
  }

  async ping({ timeoutMs = 10_000 } = {}) {
    if (this.era === 'modern') return this.request('server/discover', {}, { timeoutMs });
    return this.request('ping', {}, { timeoutMs });
  }

  // ----- 关闭 -----

  async closeConnection() {
    const conn = this.conn;
    this.listener?.abort();
    this.listener = null;
    this.conn = null;
    if (conn) await conn.close();
  }

  async close() {
    this.callLifetime.abort();
    this.callLifetime = new AbortController();
    await this.closeConnection();
    this.reset();
  }
}

function hasName(raw) {
  return isObject(raw) && typeof raw.name === 'string' && raw.name.trim() !== '';
}

function checkResource(raw, uriKey) {
  if (!hasName(raw) || typeof raw[uriKey] !== 'string' || !raw[uriKey].trim()) return null;
  const item = stringFields(raw, ['name', 'title', uriKey, 'description', 'mimeType']);
  if (Number.isSafeInteger(raw.size) && raw.size >= 0) item.size = raw.size;
  return item;
}

function checkPrompt(raw) {
  if (!hasName(raw)) return null;
  const args = Array.isArray(raw.arguments) ? raw.arguments.filter(hasName) : [];
  return {
    ...stringFields(raw, ['name', 'title', 'description']),
    arguments: args.map((arg) => ({
      ...stringFields(arg, ['name', 'description']),
      required: arg.required === true
    }))
  };
}
