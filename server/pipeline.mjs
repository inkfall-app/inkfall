import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createProfileThinkTagSplitter } from './hooks/marker-adapter.mjs';
import { thinkingTemplateKwargs } from './hooks/thinking-kwargs.mjs';
import { resolveImages } from './images.mjs';
import { handleRemoteBody } from './remote.mjs';
import { sseSender } from './mcp/approvals.mjs';
import { cleanWorkbenchLabel, createUntrustedBoundary, OUTSIDE_MESSAGE_SOURCES } from './tools/untrusted.mjs';
import { restoreReceipts, stopSettled } from './tools/stopped-receipts.mjs';
import { webOriginsFrom } from './tools/web-origin.mjs';
import { filterToolHistory } from './tools/history.mjs';
import { takeLocalTask } from './tools/local-task.mjs';
import { assembleContext, formatHookContext, prefixCurrentInfo, prependIdentity } from './context.mjs';

export { appendSystem } from './context.mjs';

const MAX_JSON_BYTES = 20 * 1024 * 1024;
const MAX_STRING_BYTES = 200 * 1024;
const MAX_REWRITES = 20;
const rewrites = [];

const hopByHop = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'http2-settings'
]);

class BodyError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function isObject(value) {
  return value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value);
}

function removeExtensions(object) {
  for (const key of Object.keys(object)) {
    if (key.startsWith('x_')) delete object[key];
  }
}

export function transformRequest(body, profile, { includeReminder = true } = {}) {
  if (!isObject(body)) {
    throw new TypeError('请求体必须是 JSON 对象');
  }
  if (!Array.isArray(body.messages)) {
    throw new TypeError('messages 必须是数组');
  }

  const result = structuredClone(body);
  const thinkingEnabled = body.thinking?.type === 'enabled';

  removeExtensions(result);
  delete result.safety_check;
  delete result.title;

  if (Array.isArray(result.tools)) {
    result.tools = result.tools.filter((tool) =>
      !(typeof tool?.type === 'string' &&
        tool.type.startsWith('deepseek_'))
    );
    if (result.tools.length === 0) delete result.tools;
  }

  let lastUser = -1;
  let reminder;

  for (let index = 0; index < result.messages.length; index++) {
    const message = result.messages[index];

    if (!isObject(message)) continue;

    if (message.role === 'user') {
      lastUser = index;
      reminder = message.x_reminder;
    }

    removeExtensions(message);
    delete message.pluginAnnotations;
  }

  if (includeReminder && profile.request.reminder === 'prefix-last-user') {
    prefixCurrentInfo(result.messages[lastUser], reminder);
  }

  result.messages = result.messages.filter((message) =>
    isObject(message) &&
    (message.role === 'user' || message.role === 'assistant')
  );

  if (!Object.hasOwn(body, 'max_tokens')) {
    result.max_tokens = profile.request.maxTokensDefault;
  }

  switch (profile.thinking.toggle) {
    case 'chat_template_kwargs':
      result.chat_template_kwargs = thinkingTemplateKwargs(
        profile.thinking,
        thinkingEnabled,
        isObject(result.chat_template_kwargs) ? result.chat_template_kwargs : {}
      );
      if (thinkingEnabled) {
        result.thinking = {
          type: 'enabled',
          budget_tokens: profile.request.thinkingBudget
        };
      } else {
        delete result.thinking;
      }
      break;

    // reasoning_effort：OpenAI 兼容接口的写法，由 remote.mjs 翻译；这里和 anthropic 一样只保留开关标记
    case 'reasoning_effort':
    case 'anthropic':
      if (thinkingEnabled) {
        result.thinking = {
          type: 'enabled',
          budget_tokens: profile.request.thinkingBudget
        };
      } else {
        delete result.thinking;
      }
      break;

    case 'none':
      delete result.thinking;
      break;

    default:
      throw new Error(`未知 thinking.toggle：${profile.thinking.toggle}`);
  }

  prependIdentity(result, profile.systemPreamble);

  for (const [key, value] of Object.entries(profile.sampling)) {
    if (!Object.hasOwn(body, key)) {
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
  }

  if (profile.thinking.history === 'strip') {
    // 只有"整段对话的最后一条就是 assistant"时它才是续写前缀，需要保留思考；
    // 后面还跟着 user 的 assistant 都是历史，照样删思考。
    const lastIndex = result.messages.length - 1;
    const lastAssistant = result.messages[lastIndex]?.role === 'assistant' ? lastIndex : -1;

    result.messages = result.messages.filter((message, index) => {
      if (message.role !== 'assistant' || index === lastAssistant) {
        return true;
      }

      if (Array.isArray(message.content)) {
        message.content = message.content.filter((block) =>
          block?.type !== 'thinking' &&
          block?.type !== 'redacted_thinking'
        );
        return message.content.length !== 0;
      }

      return message.content !== '';
    });
  }

  return result;
}

function snapshot(value) {
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length <= MAX_STRING_BYTES) return value;

    // 不把 UTF-8 多字节字符截成乱码。
    const decoder = new StringDecoder('utf8');
    return decoder.write(bytes.subarray(0, MAX_STRING_BYTES)) + '…[截断]';
  }

  if (Array.isArray(value)) {
    return value.map(snapshot);
  }

  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, snapshot(item)])
    );
  }

  return value;
}

function rememberRewrite(profile, route, before, after, reminder) {
  const rewritten = snapshot(after);
  prefixCurrentInfo(rewritten.messages.findLast((message) => message?.role === 'user'), reminder);
  rewrites.push({
    ts: new Date().toISOString(),
    profile: profile.id,
    route,
    before: snapshot(before),
    after: rewritten
  });

  if (rewrites.length > MAX_REWRITES) {
    rewrites.splice(0, rewrites.length - MAX_REWRITES);
  }
}

export function recentRewrites() {
  return structuredClone(rewrites);
}

function sendError(res, statusCode, message) {
  if (res.destroyed || res.writableEnded) return;

  if (res.headersSent) {
    res.destroy();
    return;
  }

  const type = statusCode === 413
    ? 'request_too_large'
    : (statusCode === 400 ? 'invalid_request_error' : 'api_error');

  const payload = Buffer.from(JSON.stringify({
    type: 'error',
    error: { type, message }
  }), 'utf8');

  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    ...(statusCode === 413 ? { connection: 'close' } : {})
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let bytes = 0;
    let settled = false;

    function cleanup() {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    }

    function fail(error) {
      if (settled) return;
      settled = true;
      chunks = [];
      reject(error);
    }

    function onData(chunk) {
      if (settled) return;

      bytes += chunk.length;
      if (bytes > MAX_JSON_BYTES) {
        // 保留消费监听，不再保存超限数据。
        fail(new BodyError(413, 'JSON 请求体不能超过 20 MB'));
        return;
      }

      chunks.push(chunk);
    }

    function onEnd() {
      cleanup();
      if (settled) return;
      settled = true;

      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new BodyError(400, '请求体必须是有效 JSON'));
      }
      chunks = [];
    }

    function onError() {
      cleanup();
      fail(new BodyError(400, '读取请求体失败'));
    }

    function onAborted() {
      cleanup();
      fail(new BodyError(400, '客户端已中断请求'));
    }

    function onClose() {
      if (!req.complete) {
        cleanup();
        fail(new BodyError(400, '请求体未完整接收'));
      }
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);

    if (req.aborted) onAborted();
  });
}

function responseHeaders(headers) {
  const excluded = new Set(hopByHop);
  const connection = Array.isArray(headers.connection)
    ? headers.connection.join(',')
    : String(headers.connection ?? '');

  for (const token of connection.split(',')) {
    const name = token.trim().toLowerCase();
    if (name) excluded.add(name);
  }

  return Object.fromEntries(
    Object.entries(headers).filter(([name, value]) =>
      value !== undefined && !excluded.has(name.toLowerCase())
    )
  );
}

function createSseTransform(profile, convert, replyHooks) {
  const decoder = new StringDecoder('utf8');
  const splitter = convert ? createProfileThinkTagSplitter(profile.thinking.tags) : null;
  let pending = '';
  let data = [];
  let eventName = '';
  let atStart = true;
  let messageStop;
  let stopReason;
  let failed = false;
  let answer = '';
  const textBlocks = new Set();

  function writeEvent(event) {
    if (replyHooks) {
      if (event.type === 'message_stop') {
        messageStop = event;
        return;
      }
      if (event.type === 'error' || (messageStop && event.type !== 'ping')) failed = true;
      if (event.type === 'message_delta' && event.delta?.stop_reason) stopReason = event.delta.stop_reason;
      const text = publicAnswerText(event, textBlocks);
      if (text) answer += text.slice(0, Math.max(0, 16 * 1024 - answer.length));
    }
    stream.push(
      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
    );
  }

  function dispatch() {
    const name = eventName;
    eventName = '';

    if (data.length === 0) return;

    const source = data.join('\n');
    data = [];

    if (source.trim() === '[DONE]') return;

    let event;
    try {
      event = JSON.parse(source);
    } catch {
      throw new Error('模型服务返回了无效的 SSE JSON');
    }

    if (!isObject(event)) {
      throw new Error('模型服务返回了无效的 SSE 事件');
    }

    if (typeof event.type !== 'string' && name !== '') {
      event = { ...event, type: name };
    }
    if (typeof event.type !== 'string') {
      throw new Error('模型服务返回的 SSE 事件缺少 type');
    }

    for (const output of splitter ? splitter.push(event) : [event]) {
      writeEvent(output);
    }
  }

  function line(value) {
    if (value === '') {
      dispatch();
      return;
    }
    if (value.startsWith(':')) return;

    const colon = value.indexOf(':');
    const field = colon === -1 ? value : value.slice(0, colon);
    let content = colon === -1 ? '' : value.slice(colon + 1);

    if (content.startsWith(' ')) content = content.slice(1);

    if (field === 'data') {
      data.push(content);
    } else if (field === 'event') {
      eventName = content;
    }
  }

  function consume(text, final) {
    if (atStart && text !== '') {
      text = text.replace(/^\uFEFF/, '');
      atStart = false;
    }

    pending += text;

    for (;;) {
      const match = /[\r\n]/.exec(pending);
      if (!match) break;

      const index = match.index;
      const separator = pending[index];

      // 等待跨 chunk 的 CRLF。
      if (separator === '\r' &&
          index === pending.length - 1 &&
          !final) {
        break;
      }

      const width = separator === '\r' && pending[index + 1] === '\n'
        ? 2
        : 1;
      const current = pending.slice(0, index);
      pending = pending.slice(index + width);
      line(current);
    }

    if (final) {
      if (pending !== '') {
        line(pending);
        pending = '';
      }
      dispatch();
    }
  }

  const stream = new Transform({
    transform(chunk, encoding, callback) {
      try {
        consume(decoder.write(chunk), false);
        callback();
      } catch (error) {
        callback(error);
      }
    },

    flush(callback) {
      try {
        consume(decoder.end(), true);
        for (const event of splitter?.end() ?? []) {
          writeEvent(event);
        }
        if (!messageStop) return callback();
        const finish = () => {
          replyHooks.showAfter((event) => {
            stream.push(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          });
          stream.push(`event: message_stop\ndata: ${JSON.stringify(messageStop)}\n\n`);
          callback();
        };
        if (!failed && ['end_turn', 'stop_sequence'].includes(stopReason)) {
          replyHooks.after(answer).then(finish, callback);
        } else finish();
      } catch (error) {
        callback(error);
      }
    }
  });

  return stream;
}

async function forwardMessages(req, res, config, profile, body, replyHooks) {
  let upstreamRequest;
  let upstreamResponse;
  let connectTimer;
  let cancelled = false;

  function cancel() {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(connectTimer);
    upstreamResponse?.destroy();
    upstreamRequest?.destroy();
  }

  function onResponseClose() {
    if (!res.writableEnded) cancel();
  }

  req.on('aborted', cancel);
  req.on('error', cancel);
  res.on('close', onResponseClose);
  res.on('error', cancel);

  try {
    if (req.aborted || res.destroyed) {
      cancel();
      return;
    }

    const payload = Buffer.from(JSON.stringify(body), 'utf8');

    const incoming = await new Promise((resolve, reject) => {
      upstreamRequest = http.request({
        hostname: config.llama.host,
        port: config.llama.port,
        method: 'POST',
        path: '/v1/messages',
        agent: false,
        // 从头构造请求头，不转发客户端凭据。
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length,
          ...(config.llamaApiKey ? { authorization: `Bearer ${config.llamaApiKey}` } : {})
        }
      }, (response) => {
        clearTimeout(connectTimer);
        upstreamResponse = response;
        response.on('error', () => {});
        resolve(response);
      });

      upstreamRequest.on('error', reject);
      upstreamRequest.on('socket', (socket) => {
        socket.setNoDelay(true);

        if (!socket.connecting) {
          clearTimeout(connectTimer);
        } else {
          socket.once('connect', () => clearTimeout(connectTimer));
        }
      });

      connectTimer = setTimeout(() => {
        upstreamRequest.destroy(new Error('上游连接超时'));
      }, 5000);

      upstreamRequest.end(payload);
    });

    if (cancelled || res.destroyed) {
      incoming.destroy();
      return;
    }

    const headers = responseHeaders(incoming.headers);
    const isSse = String(incoming.headers['content-type'] ?? '')
      .toLowerCase()
      .startsWith('text/event-stream');
    const convert = isSse && profile.thinking.output === 'think-tags';
    const observe = isSse && incoming.statusCode === 200 && replyHooks?.observe;

    if (isSse) {
      headers['x-accel-buffering'] = 'no';

      if (convert || observe || replyHooks?.hasContext) {
        delete headers['content-length'];
        headers['content-type'] = 'text/event-stream; charset=utf-8';
        headers['cache-control'] = 'no-cache';
      } else if (!Object.hasOwn(headers, 'cache-control')) {
        headers['cache-control'] = 'no-cache';
      }
    }

    res.writeHead(incoming.statusCode ?? 502, headers);

    if (isSse) {
      res.socket?.setNoDelay(true);
      incoming.socket?.setNoDelay(true);
      res.flushHeaders();
    }

    if (isSse && incoming.statusCode === 200) replyHooks?.showBefore();
    if (convert || observe) {
      await pipeline(incoming, createSseTransform(profile, convert, observe ? replyHooks : null), res);
    } else {
      await pipeline(incoming, res);
    }
  } catch {
    if (cancelled || res.destroyed || res.writableEnded) return;
    cancel();
    sendError(res, 502, '模型服务未就绪');
  } finally {
    clearTimeout(connectTimer);
    req.off('aborted', cancel);
    req.off('error', cancel);
    res.off('close', onResponseClose);
    res.off('error', cancel);
  }
}

function publicAnswerText(event, blocks) {
  if (event.type === 'content_block_start') {
    blocks.delete(event.index);
    if (event.content_block?.type === 'text') {
      blocks.add(event.index);
      return typeof event.content_block.text === 'string' ? event.content_block.text : '';
    }
  }
  if (event.type === 'content_block_stop') blocks.delete(event.index);
  if (event.type === 'content_block_delta' && blocks.has(event.index) && event.delta?.type === 'text_delta') {
    return typeof event.delta.text === 'string' ? event.delta.text : '';
  }
  return '';
}

function userText(body) {
  const content = Array.isArray(body?.messages)
    ? body.messages.findLast((message) => message?.role === 'user')?.content
    : undefined;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n');
}

function appendHookContext(message, contexts, boundary) {
  if (!message || !contexts.length || (typeof message.content !== 'string' && !Array.isArray(message.content))) return;
  const suffix = '\n\n' + formatHookContext(message, contexts, boundary).join('\n\n');
  if (typeof message.content === 'string') message.content += suffix;
  else if (Array.isArray(message.content)) message.content.push({ type: 'text', text: suffix });
}

function messageHooks(store, req, res, sessionId, modeSignal) {
  const controller = new AbortController();
  const signal = modeSignal ? AbortSignal.any([controller.signal, modeSignal]) : controller.signal;
  const cancel = () => controller.abort();
  const send = sseSender(res);
  let contexts = [];
  let annotations = [];
  const visible = (items) => items.filter((item) => !item.signal.aborted).map(
    ({ pluginId, pluginName, hookId, text }) => ({ pluginId, pluginName, hookId, text })
  );
  const run = async (event, text) => {
    if (signal.aborted) return [];
    try {
      return await store.runMessageHooks(event, text, { signal, sessionId });
    } catch {
      console.warn('Plugin hook stage could not be completed');
      return [];
    }
  };
  req.on('aborted', cancel);
  req.on('error', cancel);
  res.on('close', cancel);
  res.on('error', cancel);
  return {
    signal,
    observe: store.hasHooks('afterMessage'),
    get hasContext() { return contexts.length > 0; },
    dispose() {
      req.off('aborted', cancel);
      req.off('error', cancel);
      res.off('close', cancel);
      res.off('error', cancel);
    },
    async before(body) {
      if (store.hasHooks('beforeMessage')) contexts = await run('beforeMessage', userText(body));
    },
    context() {
      return signal.aborted ? [] : visible(contexts);
    },
    showBefore() {
      const items = visible(contexts);
      if (!signal.aborted && items.length) send({ type: 'workbench_plugin_context', items });
    },
    async after(text) {
      annotations = await run('afterMessage', text);
    },
    showAfter(write = send) {
      const items = visible(annotations);
      if (!signal.aborted && items.length) write({ type: 'workbench_plugin_annotations', items });
    }
  };
}

/**
 * 压缩总结那条提问可能带 x_outside_sources（被压缩的轮次读过的外部资料）。
 * 客户端只能借此增加外部来源标记，不会放宽任何权限；按用户消息顺序对齐。
 */
function markOutsideSources(before, after) {
  const original = (before?.messages ?? []).filter((message) => message?.role === 'user');
  const users = (after?.messages ?? []).filter((message) => message?.role === 'user');
  for (const [index, message] of users.entries()) {
    const sources = original[index]?.x_outside_sources;
    if (!Array.isArray(sources)) continue;
    const cleaned = sources.filter((item) => typeof item === 'string' && item.trim()).slice(0, 50)
      .map((item) => cleanWorkbenchLabel(item));
    if (cleaned.length) message[OUTSIDE_MESSAGE_SOURCES] = [...(message[OUTSIDE_MESSAGE_SOURCES] ?? []), ...cleaned];
    delete message.x_outside_sources;
  }
}

export async function handleMessages(req, res, ctx) {
  const modeTurn = ctx.chatMode?.begin();
  try {
    await receiveMessages(req, res, ctx, modeTurn);
  } finally {
    modeTurn?.dispose();
  }
}

async function receiveMessages(req, res, ctx, modeTurn) {
  // 请求进入时固定路由；档案函数在读完 body 后求值。
  const route = ctx.route;
  let before;

  try {
    before = await readJsonBody(req);
  } catch (error) {
    sendError(
      res,
      error instanceof BodyError ? error.statusCode : 400,
      error.message
    );
    return;
  }

  if (req.aborted || res.destroyed || res.writableEnded) return;

  // 工作台扩展字段在 transformRequest 里会被删掉，先取出工具要用的部分
  const session = before?.x_workbench?.session;
  const sessionId = typeof session === 'string' && session.length <= 256 && session.trim() ? session : null;
  // 上下文压缩的总结请求：不带工具、记忆、技能和插件钩子，路线照旧（设计 2026-12-18-上下文压缩）
  const compact = before?.x_workbench?.compact === true;
  if (compact && before?.x_workbench?.localTask !== undefined) {
    sendError(res, 400, '压缩请求不能带固定任务。');
    return;
  }
  let localTask;
  try {
    localTask = takeLocalTask(before, sessionId, route, ctx.config);
  } catch (error) {
    sendError(res, 400, error.message);
    return;
  }
  const readOnly = before?.x_workbench?.readOnly === true;
  const execRemote = route === 'remote' && !readOnly && Boolean(sessionId) && before?.x_workbench?.execRemote !== false;
  modeTurn?.bind(sessionId, readOnly && Array.isArray(before?.messages), execRemote);
  // 仅用本条原始提问做界面引用核对，不把自动拼入的目录、插件文字当成用户要求。
  const last = route === 'direct' && Array.isArray(before?.messages) ? before.messages.at(-1) : null;
  const content = last?.role === 'user' ? last.content : null;
  const prompt = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : content;
  const meta = {
    sessionId, localTask, compact,
    // 界面语言：只认 en-US，其余按中文（回复下方的本轮操作摘要跟它走）
    locale: before?.x_workbench?.locale === 'en-US' ? 'en-US' : 'zh-CN',
    localQuestion: typeof prompt === 'string' && prompt.length <= 8192 ? prompt : undefined,
    modeSignal: modeTurn?.signal,
    execRemote,
    remoteExecSignal: modeTurn?.remoteExecSignal,
    boundary: createUntrustedBoundary(sessionId),
    get readOnly() { return readOnly || this.modeSignal?.aborted === true; }
  };
  const replyHooks = !compact && !meta.readOnly && route === 'direct' &&
    !(ctx.config?.tools?.execLocal && (ctx.config.tools.execFiles || ctx.config.tools.execCommand) && ctx.config.tools.workspace) && ctx.plugins?.hooksEnabled()
    ? messageHooks(ctx.plugins, req, res, sessionId, meta.modeSignal)
    : null;
  try {
    // 上一轮刚被停止：等它收尾，再把没送到页面的工具回执补进历史
    await stopSettled(sessionId);
    if (req.aborted || res.destroyed || res.writableEnded) return;
    restoreReceipts(sessionId, before?.messages);
    if (replyHooks) {
      await replyHooks.before(before);
      if (req.aborted || (replyHooks.signal.aborted && !meta.readOnly) || res.destroyed || res.writableEnded) return;
    }
    await dispatchMessages(req, res, ctx, route, before, meta, replyHooks);
  } finally {
    replyHooks?.dispose();
  }
}

async function dispatchMessages(req, res, ctx, route, before, meta, replyHooks) {
  let profile;
  let after;
  let localToolLoop;

  try {
    profile = typeof ctx.profile === 'function'
      ? await ctx.profile(before?.model)
      : ctx.profile;
    meta.webOrigins = webOriginsFrom(before?.messages);
    after = transformRequest(before, profile, { includeReminder: false });
    markOutsideSources(before, after);
    // 图片（设计 11）
    if (ctx.uploads) {
      meta.images = resolveImages(after, { uploads: ctx.uploads, vision: profile.capabilities.vision === true });
    }
    if (ctx.selectTools || meta.readOnly || meta.compact) {
      delete after.tools;
      delete after.tool_choice;
    }
    meta.toolset = meta.compact ? undefined : await ctx.selectTools?.(route, profile, meta);
    if (meta.compact) {
      rememberRewrite(profile, route, before, after);
    } else {
      // 调试改写记录保留原有日期视图，工作区说明和授权只组装给模型。
      const reminder = profile.request.reminder === 'prefix-last-user'
        ? before.messages.findLast((message) => message?.role === 'user')?.x_reminder : undefined;
      rememberRewrite(profile, route, before, after, reminder);
      localToolLoop = route === 'direct' && typeof ctx.localTools === 'function' &&
        (ctx.canRunLocalTools?.(profile) ?? true);
      if (meta.localTask && (!localToolLoop || !profile.capabilities.tools ||
          !after.messages.some(message => message.role === 'user'))) {
        throw new TypeError('当前本地模型暂不能接收任务。请检查工具能力和模型状态后重试。');
      }
      await assembleContext(after, {
        hideListing: Boolean(meta.localTask?.hideListing),
        route, remote: ctx.remoteTarget ?? ctx.config?.remote, config: ctx.config,
        toolset: meta.toolset, discloseTools: profile.capabilities.tools && (route === 'remote' || localToolLoop),
        readOnly: meta.readOnly, boundary: meta.boundary, reminder, memoryContext: ctx.memoryContext,
        hookContext: replyHooks?.context
      });
      if (req.aborted || res.destroyed || res.writableEnded) return;
    }
    // 插件钩子在工作台中只暂存本轮。若调用方保留了来源明确的历史资料，
    // 沿用钩子的本机普通模式边界，并使用当前会话的编号重新包裹。
    if (route === 'direct' && !meta.readOnly && !meta.compact) {
      const original = before.messages.filter((message) => message?.role === 'user');
      const users = after.messages.filter((message) => message.role === 'user');
      for (const [index, message] of users.slice(0, -1).entries()) {
        const contexts = original[index]?.x_plugin_context;
        if (Array.isArray(contexts)) appendHookContext(message, contexts.filter((item) =>
          typeof item?.pluginId === 'string' && typeof item.text === 'string' && item.text !== ''), meta.boundary);
      }
    }
  } catch (error) {
    sendError(res, error instanceof TypeError ? 400 : 500, error.message);
    return;
  }

  if (route === 'remote') {
    try {
      await ctx.remote(after, req, res, profile, meta);
    } catch (error) {
      sendError(res, 500, error.message);
    }
    return;
  }

  // 本地模型路由：有可用工具时走工具循环（llama.cpp 的 OpenAI 兼容端点），返回 true 表示已处理；
  // 无工具时，原生视觉档案也走 OpenAI 兼容端点，把 base64 图片转成 image_url。
  if (localToolLoop) {
    try {
      if (await ctx.localTools(after, req, res, profile, meta, replyHooks)) return;
    } catch (error) {
      sendError(res, 500, error.message);
      return;
    }
  }

  if (meta.localTask) {
    sendError(res, 409, '本地模型状态已变化。请检查后重试，任务没有转发。');
    return;
  }

  if (profile.capabilities.vision) {
    const { llama, llamaApiKey } = ctx.config;
    await handleRemoteBody(meta.toolset ? filterToolHistory(after, meta.toolset).body : after, req, res, {
      profile,
      replyHooks,
      boundary: meta.boundary,
      remote: {
        name: '模型服务',
        baseUrl: `http://${llama.host}:${llama.port}/v1`,
        model: ctx.localModel ?? after.model ?? 'local',
        apiKey: llamaApiKey
      }
    });
    return;
  }

  const outbound = meta.toolset ? filterToolHistory(after, meta.toolset, meta.boundary).body : after;
  await forwardMessages(req, res, ctx.config, profile, outbound, replyHooks);
}
