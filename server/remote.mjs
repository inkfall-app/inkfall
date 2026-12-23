import { StringDecoder } from 'node:string_decoder';
import { createProfileThinkTagSplitter } from './hooks/marker-adapter.mjs';
import { historyToolResult, OUTSIDE_MESSAGE_SOURCES, UNTRUSTED_SYSTEM_INCLUDED, urlImageSource, withUntrustedSystem } from './tools/untrusted.mjs';
import { EXEC_HISTORY_RESULT } from './tools/exec-history.mjs';

// 外部接口路由（route = "remote"）：把已按模型档案改写过的 Anthropic 请求翻译成
// OpenAI 兼容的 /chat/completions 流式请求，再把返回流翻译回标准 Anthropic SSE。
// 设计见 docs/design/04-外部接口.md。对话内容会离开本机，只在用户显式配置并切换后使用。

const CONNECT_TIMEOUT_MS = 20_000;
const MAX_ERROR_TEXT = 500;
const clientStatus = (status) => [400, 401, 402, 403, 404, 413, 429].includes(status) ? status : 502;
const unsupportedToolTargets = new Set();
const toolTargetKey = (remote) => JSON.stringify([remote.baseUrl, remote.model]);

export function remoteSupportsTools(remote) {
  return !unsupportedToolTargets.has(toolTargetKey(remote));
}

export class RemoteInputError extends Error {}

export class RemoteStreamInterrupted extends Error {
  constructor() {
    super('连接中断，未收到完整的回答。');
    this.name = 'RemoteStreamInterrupted';
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 只取文本；图片等其他内容块暂不转发（工具与视觉在后续设计里做）。 */
function textOf(content, role) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    throw new RemoteInputError(`${role}.content 必须是字符串或内容块数组`);
  }
  return content
    .filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/** 带图的用户消息 → OpenAI 的内容数组（文字和图片按原顺序） */
function userParts(content) {
  const parts = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: block.text });
    else if (block.type === 'image' && block.source?.type === 'base64' &&
             typeof block.source.media_type === 'string' && typeof block.source.data === 'string') {
      parts.push({ type: 'image_url', image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } });
    }
  }
  return parts;
}

/**
 * 一条带工具调用的 assistant 消息（工作台把一整轮工具循环存成一条回复）还原成
 * OpenAI 的消息序列：assistant(tool_calls) → tool → … → assistant(最后的正文)。
 * 每个调用都必须有对应的 tool 消息，缺结果的补一条说明，否则上游会报 400。
 */
/** 历史里的工具结果超过这么多字才归档：占位说明本身就有一百多字，短结果换了不省。 */
export const ARCHIVE_MIN_CHARS = 400;

/** 第一个字符串参数，给占位说明里指明"当时查的是什么"。 */
function inputSummary(input) {
  const value = isObject(input) ? Object.values(input).find((item) => typeof item === 'string' && item !== '') : undefined;
  return typeof value === 'string' ? ` ${value.length > 80 ? `${value.slice(0, 80)}…` : value}` : '';
}

/**
 * 归档占位（措辞来自研究 02 实验 E）：必须说明"你当时已经据此回答过"和"只在需要没提过的细节时取回"，
 * 否则模型会不管需不需要都去取回，反而更费。
 */
export function archiveStub(id, name, input, length) {
  return `[结果已归档：${name}${inputSummary(input)}，共 ${length} 个字，编号 ${id}。你当时已经根据它回答过用户。` +
    '只有当新问题需要原文里你没提到过的细节时，才用 recall_tool_result 取回；能根据对话里已有的内容回答，就直接回答。]';
}

/**
 * archived：传入一个 Map 表示开启归档——长结果在消息里换成占位，原文放进这个 Map（编号 → 原文）供取回工具使用。
 */
function assistantWithTools(blocks, archived, boundary, outsideSources, archivedSources) {
  const results = new Map();
  const sources = new Map();
  const uses = new Map();
  for (const block of blocks) {
    if (isObject(block) && block.type === 'tool_use' && typeof block.id === 'string') uses.set(block.id, block);
  }
  for (const block of blocks) {
    if (isObject(block) && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      const use = uses.get(block.tool_use_id);
      if (!use) continue;
      const exec = block[EXEC_HISTORY_RESULT];
      if (exec) {
        archived?.set(block.tool_use_id, exec);
        results.set(block.tool_use_id, boundary ? boundary.format(exec) : block.content);
        continue;
      }
      const result = historyToolResult(block, use);
      const { content } = result;
      if (archived && content.length > ARCHIVE_MIN_CHARS) {
        archived.set(block.tool_use_id, boundary ? result : content);
        if (result.outsideSource) archivedSources?.add(result.outsideSource);
        const stub = archiveStub(block.tool_use_id, use.name, use.input, content.length);
        results.set(block.tool_use_id, boundary ? boundary.format({ content: stub }) : stub);
      } else {
        results.set(block.tool_use_id, boundary ? boundary.format(result) : content);
        if (result.outsideSource) sources.set(block.tool_use_id, result.outsideSource);
      }
    }
  }
  const out = [];
  let text = '';
  let pending = [];
  const flush = () => {
    if (pending.length === 0) return;
    out.push({
      role: 'assistant',
      content: text,
      tool_calls: pending.map((block) => ({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(isObject(block.input) ? block.input : {}) }
      }))
    });
    for (const block of pending) {
      if (sources.has(block.id)) outsideSources?.add(sources.get(block.id));
      out.push({
        role: 'tool',
        tool_call_id: block.id,
        content: results.get(block.id) ?? '（这次调用没有留下结果）'
      });
    }
    text = '';
    pending = [];
  };
  for (const block of blocks) {
    if (!isObject(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      // 调用之后又出现正文：说明进入了下一轮
      if (pending.length > 0) flush();
      text += block.text;
    } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      pending.push(block);
    }
  }
  flush();
  if (text !== '') out.push({ role: 'assistant', content: text });
  return out;
}

/**
 * Anthropic Messages 请求 → OpenAI Chat Completions 请求。
 * thinkingToggle 来自模型档案的 thinking.toggle：
 *   reasoning_effort     → 开思考时带 reasoning_effort: "high"，关思考时带 "none"
 *   anthropic            → 带 thinking: { type: enabled | disabled }
 *   chat_template_kwargs → 原样带上 chat_template_kwargs
 *   none                 → 不带任何思考开关
 */
/** archivedSources：正文已归档、没发给模型的外部资料。改文件和命令不看它，写记忆要看（读过的话已经留在对话里）。 */
export function toChatCompletions(body, { model, thinkingToggle, archived, boundary, outsideSources, archivedSources }) {
  if (!isObject(body) || !Array.isArray(body.messages)) {
    throw new RemoteInputError('请求体必须是带 messages 数组的 JSON 对象');
  }

  const messages = [];
  if (Object.hasOwn(body, 'system')) {
    const system = textOf(body.system, 'system');
    if (system !== '') messages.push({ role: 'system', content: system });
  }
  for (const message of body.messages) {
    if (!isObject(message) || (message.role !== 'user' && message.role !== 'assistant')) continue;
    // 工作台把工具结果存在 assistant 消息里，被剔除结果的来源标记也在那儿，所以两种角色都要看
    for (const source of message[OUTSIDE_MESSAGE_SOURCES] ?? []) outsideSources?.add(source);
    if (message.role === 'assistant' && Array.isArray(message.content) &&
        message.content.some((block) => block?.type === 'tool_use')) {
      messages.push(...assistantWithTools(message.content, archived, boundary, outsideSources, archivedSources));
      continue;
    }
    if (outsideSources && message.role === 'user') {
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          const source = urlImageSource(block);
          if (source && typeof block.source.media_type === 'string' && typeof block.source.data === 'string') outsideSources.add(source);
        }
      }
    }
    // 能看图的模型（设计 11）：用户消息里的 base64 图片块写成 image_url
    if (message.role === 'user' && Array.isArray(message.content) &&
        message.content.some((block) => block?.type === 'image' && block.source?.type === 'base64')) {
      messages.push({ role: 'user', content: userParts(message.content) });
      continue;
    }
    const content = textOf(message.content, message.role);
    if (message.role === 'assistant' && content === '') continue;
    messages.push({ role: message.role, content });
  }

  const result = {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true }
  };
  for (const key of ['max_tokens', 'temperature', 'top_p']) {
    if (Object.hasOwn(body, key)) result[key] = body[key];
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    result.stop = body.stop_sequences;
  }

  if (thinkingToggle === 'reasoning_effort') {
    // 实测（2026-11-16，中转站上的 DeepSeek）：只有 reasoning_effort 能开思考，不带就是不思考。
    // 实测（2026-11-25，DeepSeek 官方接口）：不带默认也会思考，要关得明确传 "none"。
    result.reasoning_effort = body.thinking?.type === 'enabled' ? 'high' : 'none';
  } else if (thinkingToggle === 'anthropic') {
    result.thinking = { type: body.thinking?.type === 'enabled' ? 'enabled' : 'disabled' };
  } else if (thinkingToggle === 'chat_template_kwargs' && isObject(body.chat_template_kwargs)) {
    result.chat_template_kwargs = body.chat_template_kwargs;
  }
  return result;
}

const STOP_REASONS = {
  stop: 'end_turn',
  length: 'max_tokens',
  content_filter: 'refusal',
  tool_calls: 'end_turn',
  function_call: 'end_turn'
};

/**
 * OpenAI 流式 chunk → Anthropic 事件。push(chunk) 和 end() 都返回事件数组。
 * 思考：delta.reasoning_content（DeepSeek、Qwen 等）或 delta.reasoning（部分中转站）→ thinking 块。
 */
export function createChatToAnthropic({ model }) {
  let started = false;
  let finished = false;
  let index = -1;
  let open = null; // 'thinking' | 'text' | null
  let stopReason = null;
  // 四个字段都给：前端只接受字段齐全的用量
  let usage = {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0
  };
  let id = `msg_remote_${Date.now().toString(36)}`;

  function start(events, chunk) {
    if (started) return;
    started = true;
    if (typeof chunk?.id === 'string' && chunk.id !== '') id = chunk.id;
    events.push({
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: typeof chunk?.model === 'string' ? chunk.model : model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...usage }
      }
    });
  }

  function close(events) {
    if (open === null) return;
    events.push({ type: 'content_block_stop', index });
    open = null;
  }

  function ensure(events, kind) {
    if (open === kind) return;
    close(events);
    index += 1;
    open = kind;
    events.push({
      type: 'content_block_start',
      index,
      content_block: kind === 'thinking'
        ? { type: 'thinking', thinking: '' }
        : { type: 'text', text: '' }
    });
  }

  function readUsage(value) {
    if (!isObject(value)) return;
    // 命中缓存的输入：OpenAI 写在 prompt_tokens_details.cached_tokens，DeepSeek 写在 prompt_cache_hit_tokens
    const cached = [value.prompt_tokens_details?.cached_tokens, value.prompt_cache_hit_tokens]
      .find((item) => Number.isFinite(item) && item >= 0) ?? 0;
    if (Number.isFinite(value.prompt_tokens)) {
      usage.cache_read_input_tokens = Math.min(cached, value.prompt_tokens);
      usage.input_tokens = value.prompt_tokens - usage.cache_read_input_tokens;
    }
    if (Number.isFinite(value.completion_tokens)) usage.output_tokens = value.completion_tokens;
  }

  return {
    push(chunk) {
      const events = [];
      if (!isObject(chunk) || finished) return events;
      if (isObject(chunk.error)) {
        throw new Error(String(chunk.error.message ?? '外部接口返回错误'));
      }
      start(events, chunk);
      readUsage(chunk.usage);

      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
      if (!isObject(choice)) return events;
      const delta = isObject(choice.delta) ? choice.delta : {};

      const reasoning = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
      if (reasoning !== '') {
        ensure(events, 'thinking');
        events.push({
          type: 'content_block_delta',
          index,
          delta: { type: 'thinking_delta', thinking: reasoning }
        });
      }
      if (typeof delta.content === 'string' && delta.content !== '') {
        ensure(events, 'text');
        events.push({
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: delta.content }
        });
      }
      if (delta.refusal) stopReason = 'refusal';
      if (stopReason !== 'refusal' && typeof choice.finish_reason === 'string') {
        stopReason = STOP_REASONS[choice.finish_reason] ?? 'end_turn';
      }
      return events;
    },

    end() {
      const events = [];
      if (finished) return events;
      finished = true;
      start(events, null);
      close(events);
      events.push({
        type: 'message_delta',
        delta: { stop_reason: stopReason ?? 'end_turn', stop_sequence: null },
        usage: { ...usage }
      });
      events.push({ type: 'message_stop' });
      return events;
    }
  };
}

/** 逐行解析 SSE，只关心 data 行；每条完整的 data 调用一次 onData（[DONE] 除外）。 */
export function createSseDataParser(onData) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let data = [];
  let done = false;
  let afterCR = false;
  let first = true;

  function dispatch() {
    if (data.length === 0) return;
    const source = data.join('\n');
    data = [];
    if (source.trim() === '[DONE]') done = true;
    else onData(source);
  }

  function line(value) {
    if (value === '') dispatch();
    else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
  }

  function consume(text) {
    if (!text) return;
    if (first) {
      first = false;
      text = text.replace(/^\uFEFF/, '');
    }
    // CR、LF、跨分片的 CRLF 都只算一次换行。
    let start = afterCR && text[0] === '\n' ? 1 : 0;
    afterCR = false;
    for (let i = start; i < text.length; i++) {
      if (text[i] !== '\n' && text[i] !== '\r') continue;
      line(pending + text.slice(start, i));
      pending = '';
      if (text[i] === '\r') {
        if (text[i + 1] === '\n') i++;
        else if (i === text.length - 1) afterCR = true;
      }
      start = i + 1;
    }
    pending += text.slice(start);
  }

  return {
    get done() { return done; },
    write(chunk) { consume(decoder.write(chunk)); },
    end() {
      consume(decoder.end());
      if (pending) line(pending);
      pending = '';
      dispatch();
    }
  };
}

/** 普通对话和工具循环共用。流的 EOF 不表示模型已回答完。 */
async function* readChatChunks(response, signal) {
  const queue = [];
  let choiceSeen = false;
  let finish = false;
  const parser = createSseDataParser((source) => { if (!parser.done) queue.push(source); });
  function* drain() {
    for (const source of queue) {
      let chunk;
      try { chunk = JSON.parse(source); } catch {
        throw new RemoteInputError('外部接口返回了无效的流式数据');
      }
      const choice = chunk?.choices?.[0];
      if (isObject(choice)) {
        choiceSeen = true;
        if (typeof choice.finish_reason === 'string' && choice.finish_reason.trim()) finish = true;
      }
      yield chunk;
    }
    queue.length = 0;
  }
  try {
    for await (const piece of response.body) {
      parser.write(Buffer.from(piece));
      yield* drain();
      if (parser.done) break;
    }
  } catch (error) {
    if (signal?.aborted || error instanceof RemoteInputError) throw error;
    // 已明确结束后，服务端可能在附送用量前断开。
    if (finish) return;
    throw new RemoteStreamInterrupted();
  }
  parser.end();
  yield* drain();
  if (!choiceSeen || (!finish && !parser.done)) throw new RemoteStreamInterrupted();
}

function sendError(res, statusCode, message, type = 'api_error') {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    // 流已经开始：按 Anthropic 流内错误事件收尾
    res.write(`event: error\ndata: ${JSON.stringify({
      type: 'error',
      error: { type, message }
    })}\n\n`);
    res.end();
    return;
  }
  const payload = Buffer.from(JSON.stringify({
    type: 'error',
    error: {
      type: statusCode === 400 ? 'invalid_request_error'
        : statusCode === 401 ? 'authentication_error'
        : statusCode === 429 ? 'rate_limit_error'
        : 'api_error',
      message
    }
  }), 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length
  });
  res.end(payload);
}

async function upstreamErrorText(response, apiKey) {
  let text = '';
  try {
    text = await response.text();
  } catch {
    // 忽略
  }
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === 'string') text = message;
  } catch {
    // 非 JSON，原样截断
  }
  if (apiKey) text = text.replaceAll(apiKey, '[已隐藏]');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}…` : text;
}

/**
 * 发一轮流式请求。成功返回 { ok: true, chunks }（chunks 是逐块解析好的 OpenAI 对象）；
 * 失败返回 { ok: false, status, message }，status 已换算成给前端的状态码。
 */
function postChat(remote, payload, signal, accept, denyRedirects = false) {
  return fetch(`${remote.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept,
      ...(remote.apiKey ? { authorization: `Bearer ${remote.apiKey}` } : {})
    },
    body: JSON.stringify(payload),
    ...(denyRedirects ? { redirect: 'error' } : {}),
    signal
  });
}

// 主管与本地执行器需要保留用量和 HTTP 状态，且不能把任务重定向到别处。
export function openBoundCompletion(remote, payload, signal) {
  return postChat(remote, { ...payload, stream: false }, signal, 'application/json', true);
}

export async function openChatCompletion(remote, payload, signal) {
  const response = await postChat(remote, payload, signal, 'application/json');
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`采样接口返回 HTTP ${response.status}`);
  }
  const { choices } = await response.json();
  return choices?.[0];
}

export async function openChatStream(remote, payload, signal, { denyRedirects = false, allowToolFallback = false } = {}) {
  // name：报错时怎么称呼上游（本地路由传"模型服务"）；没有密钥（本机 llama-server）就不带 Authorization
  const name = remote.name ?? '外部接口';
  let response;
  let toolsOmitted = false;
  const omitTools = () => {
    const { tools, tool_choice, ...plain } = payload;
    payload = plain;
    toolsOmitted = true;
  };
  let detail;
  try {
    if (allowToolFallback && payload.tools?.length && !remoteSupportsTools(remote)) omitTools();
    response = await postChat(remote, payload, signal, 'text/event-stream', denyRedirects);
    if (!response.ok) {
      detail = await upstreamErrorText(response, remote.apiKey);
      if (allowToolFallback && payload.tools?.length && response.status >= 400 && response.status < 500 &&
          /tool|function/i.test(detail)) {
        unsupportedToolTargets.add(toolTargetKey(remote));
        omitTools();
        response = await postChat(remote, payload, signal, 'text/event-stream', denyRedirects);
        detail = response.ok ? undefined : await upstreamErrorText(response, remote.apiKey);
      }
    }
  } catch (error) {
    return { ok: false, status: 502, message: `连不上${name}：${error.cause?.code ?? error.name}`, toolsOmitted };
  }
  if (!response.ok) {
    return {
      ok: false,
      status: clientStatus(response.status),
      message: `${name}返回 ${response.status}${detail ? `：${detail}` : ''}`,
      toolsOmitted
    };
  }
  return { ok: true, chunks: readChatChunks(response, signal), ...(toolsOmitted ? { toolsOmitted } : {}) };
}

export { sendError as sendRemoteError, STOP_REASONS };

/**
 * 把请求发往外部 OpenAI 兼容接口并把流式结果以 Anthropic SSE 写回。
 * remote = { baseUrl, model, apiKey }；apiKey 只进 Authorization 头，不写日志、不回显。
 */
export async function handleRemoteBody(body, req, res, { remote, profile, replyHooks, boundary }) {
  const name = remote.name ?? '外部接口';
  let payload;
  try {
    payload = toChatCompletions(body, {
      model: remote.model,
      thinkingToggle: profile.thinking.toggle,
      boundary
    });
    if (!body[UNTRUSTED_SYSTEM_INCLUDED] && boundary?.used) {
      payload.messages = withUntrustedSystem(payload.messages, boundary);
    }
  } catch (error) {
    sendError(res, 400, error.message);
    return;
  }

  const controller = new AbortController();
  const cancel = () => controller.abort();
  const onClose = () => { if (!res.writableEnded) cancel(); };
  req.on('aborted', cancel);
  res.on('close', onClose);

  const connectTimer = setTimeout(cancel, CONNECT_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await postChat(remote, payload, controller.signal, 'text/event-stream');
    } catch (error) {
      if (res.destroyed) return;
      sendError(res, 502, `连不上${name}：${error.cause?.code ?? error.name}`);
      return;
    } finally {
      clearTimeout(connectTimer);
    }

    if (!response.ok) {
      const detail = await upstreamErrorText(response, remote.apiKey);
      sendError(
        res,
        clientStatus(response.status),
        `${name}返回 ${response.status}${detail ? `：${detail}` : ''}`
      );
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no'
    });
    res.socket?.setNoDelay(true);
    res.flushHeaders();
    replyHooks?.showBefore();

    const converter = createChatToAnthropic({ model: remote.model });
    // 有些模型经 OpenAI 兼容接口仍把思考写成 <think> 标签放在正文里
    const splitter = profile.thinking.output === 'think-tags'
      ? createProfileThinkTagSplitter(profile.thinking.tags)
      : null;
    let answer = '';
    let normalFinish = false;
    let refused = false;
    let messageStop;
    const write = (events) => {
      for (const event of events) {
        for (const output of splitter ? splitter.push(event) : [event]) {
          if (replyHooks?.observe) {
            if (output.type === 'content_block_delta' && output.delta.type === 'text_delta') {
              answer += output.delta.text.slice(0, Math.max(0, 16 * 1024 - answer.length));
            }
            if (output.type === 'message_stop') {
              messageStop = output;
              continue;
            }
          }
          res.write(`event: ${output.type}\ndata: ${JSON.stringify(output)}\n\n`);
        }
      }
    };

    try {
      for await (const chunk of readChatChunks(response, controller.signal)) {
        if (replyHooks?.observe) {
          const choice = chunk?.choices?.[0];
          if (typeof choice?.finish_reason === 'string') normalFinish = choice.finish_reason === 'stop';
          refused ||= Boolean(choice?.delta?.refusal);
        }
        write(converter.push(chunk));
      }
      write(converter.end());
      if (splitter) {
        for (const output of splitter.end()) {
          res.write(`event: ${output.type}\ndata: ${JSON.stringify(output)}\n\n`);
        }
      }
      if (messageStop && normalFinish && !refused && answer && !controller.signal.aborted && !res.destroyed) {
        await replyHooks.after(answer);
        if (controller.signal.aborted || res.destroyed) return;
        replyHooks.showAfter();
      }
      if (messageStop) res.write(`event: message_stop\ndata: ${JSON.stringify(messageStop)}\n\n`);
      res.end();
    } catch (error) {
      if (res.destroyed || controller.signal.aborted) return;
      const message = remote.apiKey ? error.message.replaceAll(remote.apiKey, '[已隐藏]') : error.message;
      sendError(res, 502, message, error instanceof RemoteStreamInterrupted ? 'stream_interrupted' : 'api_error');
    }
  } finally {
    clearTimeout(connectTimer);
    req.off('aborted', cancel);
    res.off('close', onClose);
  }
}
