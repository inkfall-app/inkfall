import { userNoteText } from './user-note.mjs';
import { randomBytes } from 'node:crypto';
import { fileTools } from './files.mjs';
import { addRead, referenceNotice } from './reference.mjs';
import { localTaskMessages, withLocalStop } from './local-task.mjs';
import {
  toChatCompletions,
  openChatCompletion,
  openChatStream,
  sendRemoteError,
  STOP_REASONS,
  RemoteStreamInterrupted,
  RemoteInputError
} from '../remote.mjs';
import { lateToolBlock, recallTool, toOpenAITools } from './registry.mjs';
import { createOpsLog, OPS_ANNOTATION, opsTitle, summarizeOps } from './ops-summary.mjs';
import { createBatchResultView, createRepeatGuard, MAX_CALLS_PER_TURN, prepareCalls, runBatch } from './loop-guard.mjs';
import { filterToolHistory } from './history.mjs';
import { createProfileThinkTagSplitter } from '../hooks/marker-adapter.mjs';
import { thinkingTemplateKwargs } from '../hooks/thinking-kwargs.mjs';
import { sseSender } from '../mcp/approvals.mjs';
import { execCallRecord, execContinuationInput, execHistoryStatus } from './exec-history.mjs';
import { searchInput } from './web.mjs';
import { createUntrustedBoundary, UNTRUSTED_SYSTEM_INCLUDED, WORKSPACE_READ_TOOLS, withUntrustedSystem } from './untrusted.mjs';
import { createTurnStats } from '../review.mjs';
import { trackTurn } from './stopped-receipts.mjs';

// 工具循环：问模型 → 执行本轮允许的工具 → 结果接回去再问，直到它不再调工具。
// 外部接口路由和本地模型路由（llama.cpp 的 OpenAI 兼容端点）共用。
// 对前端是一条回复、一条标准 Anthropic SSE 流，多出 tool_use / tool_result 两种块。
// 设计见 docs/design/05-工具循环.md。

const CHARS_PER_TOKEN = 1.5;
const REPEAT_NOTE = '你之前用同样的参数调用过这个工具，这次的结果和上次完全相同。';
const MERGED_NOTE = '同一批里的相同只读调用已合并，共用一次执行结果。';
// 兼容少数把完整工具调用标成 stop 的推理引擎。未知、缺失或异常的状态一律不执行。
const TOOL_FINISH = new Set(['tool_calls', 'function_call', 'stop']);
// 一次回复里的调用超过这么多就掐断这一轮、不执行（研究 02 第 2b 节：本地模型看到工具调用格式的字面量后，
// 会在一次回复里吐出上百个同样的调用直到 token 用完，CPU 满载几分钟）
export const MAX_CALLS_PER_ROUND = 16;

/**
 * 思考写在正文 <think> 标签里的模型：把正文增量交给 think-tags 钩子切分（钩子本身不改，喂给它 Anthropic 事件）。
 * 返回 push(text) / end()，各自返回 [{ kind: 'thinking' | 'text', text }]。
 */
function createContentSplitter(tags) {
  const splitter = createProfileThinkTagSplitter(tags);
  const pick = (events) => events
    .filter((event) => event.type === 'content_block_delta')
    .map((event) => event.delta.type === 'thinking_delta'
      ? { kind: 'thinking', text: event.delta.thinking }
      : { kind: 'text', text: event.delta.text });
  pick(splitter.push({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  return {
    push: (text) => pick(splitter.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
    end: () => pick([...splitter.push({ type: 'content_block_stop', index: 0 }), ...splitter.end()])
  };
}

function samplingCompletion(remote, profile, complete) {
  return async ({ systemPrompt, messages, maxTokens, temperature, stopSequences, signal }) => {
    const request = toChatCompletions({
      system: systemPrompt, messages, max_tokens: maxTokens,
      chat_template_kwargs: thinkingTemplateKwargs(profile.thinking, false),
      ...(temperature === undefined ? {} : { temperature }),
      ...(stopSequences === undefined ? {} : { stop_sequences: stopSequences })
    }, { model: remote.model, thinkingToggle: profile.thinking.toggle });
    delete request.stream_options;
    const choice = await complete(remote, { ...request, stream: false }, signal);
    if (typeof choice?.message?.content !== 'string') throw new Error('采样接口没有返回正文');
    const splitter = createContentSplitter(profile.thinking.tags);
    const text = [...splitter.push(choice.message.content), ...splitter.end()]
      .filter((part) => part.kind === 'text').map((part) => part.text).join('');
    const stopReason = choice.finish_reason === 'length' ? 'maxTokens'
      : choice.finish_reason === 'content_filter' ? 'contentFilter' : 'endTurn';
    return { text, stopReason };
  };
}

/** 把块按顺序写成 Anthropic 事件；负责块的开合和编号。 */
/** 次数用完后的收尾提示：只在这一轮附加，不进历史 */
function wrapUpNote(limit) {
  return `【工作台提示】本次提问的工具调用次数（${limit} 次）已经用完，这一轮不能再调用工具。` +
    '请直接回答：已经完成了什么、还没完成什么、下一步打算怎么做。没核实的内容要说明未核实。' +
    '用户点「继续」后会给你新一轮的工具次数。';
}

/** 用户点了暂停：同样只在这一轮附加 */
function pauseNote() {
  return '【工作台提示】用户点了暂停，这一轮不能再调用工具。' +
    '请直接回答：已经完成了什么、还没完成什么、下一步打算怎么做。没核实的内容要说明未核实。' +
    '用户点「继续」后会给你新一轮的工具次数。';
}

/** 工具次数每到这么多次提示一次（不截断，用户可以点暂停） */
export const TOOL_NOTICE_EVERY = 64;
// 进行中的回合：会话 id → 按开始先后排的 [{ id, paused, localTask }]。同一段对话开在两个窗口里时会有不止一个。
// 暂停只对当前回合有效，回合结束就删掉。
const activeTurns = new Map();
/** 给了编号就找那一个，没给就找最近开始的；会话没有进行中的回合时返回 null，编号对不上返回 undefined。 */
function findTurn(sessionId, turnId) {
  const turns = activeTurns.get(sessionId);
  if (!turns) return null;
  return turnId === undefined ? turns.at(-1) : turns.find((turn) => turn.id === turnId);
}
/**
 * 用户点「暂停」，模型下一次要调工具时改为收尾。turnId 是提示事件里带的回合编号，对不上说明请求是上一回合的。
 * 返回 'ok' 已记下；'none' 没有进行中的回答；'stale' 回合已经换了；'task' 固定任务进行中（由任务栏暂停，这里不管）。
 */
export function requestToolPause(sessionId, turnId) {
  const turn = findTurn(sessionId, turnId);
  if (turn === null) return 'none';
  if (!turn) return 'stale';
  if (turn.localTask) return 'task';
  turn.paused = true;
  return 'ok';
}

// 补充的话在消息里的样子放在 user-note.mjs，复盘也要用
export { USER_NOTE_PREFIX, userNoteText } from './user-note.mjs';

/**
 * 用户在回答进行中补充一句，模型下一次请求前收下。只能从自己的页面发来（同源检查），按用户本人说的处理。
 * 返回 'ok' 已记下；'none' 没有进行中的回答；'stale' 回合已经换了；'closing' 已经在收尾（暂停、次数用完），由前端排到下一轮。
 */
export function queueUserNote(sessionId, turnId, note) {
  const turn = findTurn(sessionId, turnId ?? '');
  if (turn === null) return 'none';
  if (!turn) return 'stale';
  if (turn.closing || turn.paused) return 'closing';
  turn.notes.push({ id: note.id, text: note.text });
  return 'ok';
}

/** 次数用完时在回复下方加一条工作台说明，前端据此显示「继续」按钮 */
export const TOOL_LIMIT_ANNOTATION = 'inkfall.tool.limit';
function withToolLimit(detail, after, send, title = '工作台 · 工具次数已用完') {
  if (!detail) return after;
  return (emit = send) => {
    const items = [];
    after?.((event) => {
      if (event.type === 'workbench_plugin_annotations') items.push(...event.items);
      else emit(event);
    });
    items.push({ pluginId: TOOL_LIMIT_ANNOTATION, pluginName: title, hookId: 'afterMessage',
      text: `${detail}已让模型总结进度。点「继续」会接着做，并重新计数。` });
    emit({ type: 'workbench_plugin_annotations', items });
  };
}

/** 本轮操作摘要（含放手模式自动批准的标注）：列在回复下方 */
function withOpsSummary(ops, release, after, send, locale) {
  const lines = summarizeOps(ops, release, locale);
  if (!lines) return after;
  return (emit = send) => {
    const items = [];
    after?.((event) => {
      if (event.type === 'workbench_plugin_annotations') items.push(...event.items);
      else emit(event);
    });
    items.push({ pluginId: OPS_ANNOTATION, pluginName: opsTitle(locale), hookId: 'afterMessage', text: lines.join('\n') });
    emit({ type: 'workbench_plugin_annotations', items });
  };
}

function createWriter(res, model) {
  let index = -1;
  let open = null;
  let started = false;
  const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

  function start(id, reportedModel) {
    if (started) return;
    started = true;
    send({
      type: 'message_start',
      message: {
        id: id || `msg_tools_${Date.now().toString(36)}`,
        type: 'message',
        role: 'assistant',
        model: typeof reportedModel === 'string' && reportedModel.trim() ? reportedModel : model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }
      }
    });
  }
  function close() {
    if (open === null) return;
    send({ type: 'content_block_stop', index });
    open = null;
  }
  function delta(kind, text) {
    if (text === '') return;
    start();
    if (open !== kind) {
      close();
      index += 1;
      open = kind;
      send({
        type: 'content_block_start',
        index,
        content_block: kind === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' }
      });
    }
    send({
      type: 'content_block_delta',
      index,
      delta: kind === 'thinking' ? { type: 'thinking_delta', thinking: text } : { type: 'text_delta', text }
    });
  }
  function block(content) {
    start();
    close();
    index += 1;
    send({ type: 'content_block_start', index, content_block: content });
    send({ type: 'content_block_stop', index });
  }
  return {
    start,
    thinking: (text) => delta('thinking', text),
    text: (text) => delta('text', text),
    close,
    block,
    finish(stopReason, usage, beforeStop) {
      start();
      close();
      send({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage });
      beforeStop?.();
      send({ type: 'message_stop' });
    },
    error(message, type) {
      close();
      send({ type: 'error', error: { type, message } });
    },
    get started() { return started; }
  };
}

/**
 * 跑完整个循环并把结果流给浏览器。
 * body：已按模型档案改写过的 Anthropic 请求；toolset：buildToolset 的结果。
 * remote：{ baseUrl, model, apiKey, name? }——外部接口，或本机 llama-server 的 OpenAI 兼容端点。
 * extraPayload：每轮请求额外带的字段（本地路由用它让 llama.cpp 按请求拆思考）。
 * contextLength：模型服务实际的上下文长度；比档案里写的小时以它为准（兜底停止条件用）。
 * approvals：ApprovalHub（设计 10）；要批准的工具（MCP）调用前经它问用户。没有时这类工具一律按"没法批准"拒绝。
 * deps.openStream 只给测试替换。
 */
/**
 * 兜底停止条件。measured 有值：最近一轮引擎报的占用 + 之后新增结果按 1.5 字/token 估 + 下一轮输出预留，
 * 超过上下文就停；另按 4 字/token 取下限，防引擎少报。measured 为空：结果累计超过上下文一半（按字数）就停。
 */
export function contextBudget({ measured, resultChars, budgetChars, outputReserve, context }) {
  if (!measured) {
    return { over: resultChars > budgetChars, detail: `工具结果累计 ${resultChars} 字，超过上下文预算 ${budgetChars} 字` };
  }
  const projected = Math.max(
    measured.tokens + Math.ceil((resultChars - measured.chars) / CHARS_PER_TOKEN),
    Math.ceil(resultChars / 4)
  );
  return {
    over: projected + outputReserve > context,
    detail: `预计下一轮上下文约 ${projected} token，加输出预留 ${outputReserve}，超过上下文 ${context}`
  };
}

/** 把一轮的用量记进状态栏计量：上下文取最后一轮，速度累计各轮。 */
export function meterRound(meter, { roundPrompt, roundOutput, roundTimings, firstOutputAt, lastOutputAt }) {
  if (Number.isFinite(roundPrompt)) meter.contextTokens = roundPrompt + (Number.isFinite(roundOutput) ? roundOutput : 0);
  const n = roundTimings?.predicted_n;
  const ms = roundTimings?.predicted_ms;
  if (Number.isFinite(n) && n > 0 && Number.isFinite(ms) && ms > 0) {
    meter.decodeTokens += n;
    meter.decodeMs += ms;
  } else if (Number.isFinite(roundOutput) && roundOutput > 1 && lastOutputAt > firstOutputAt) {
    // 第一个字只标出开始时间，不算进速度
    meter.decodeTokens += roundOutput - 1;
    meter.decodeMs += lastOutputAt - firstOutputAt;
  }
}

/** message_delta 的 usage 附上状态栏字段（Anthropic 格式之外的扩展，客户端不认识时忽略）。 */
export function withMeter(usage, meter) {
  const extra = {};
  if (Number.isFinite(meter.contextTokens)) extra.context_tokens = meter.contextTokens;
  if (meter.decodeTokens > 0 && meter.decodeMs > 0) {
    extra.output_tokens_per_second = Math.round(meter.decodeTokens / (meter.decodeMs / 1000) * 10) / 10;
  }
  return { ...usage, ...extra };
}

/** 工作台掐断工具循环时记进工具日志（设计 05 第 5 步）。 */
function logStop(toolset, reason, detail) {
  try {
    toolset.ctx.store?.logToolCall?.({ kind: 'stop', name: reason, isError: true, result: detail, sessionId: toolset.ctx.sessionId ?? null });
  } catch (error) {
    console.error(`工具日志写入失败：${error.message}`);
  }
}

export async function runToolLoop(body, req, res, {
  remote, localTask, localQuestion,
  profile,
  toolset,
  extraPayload = {},
  contextLength,
  replyHooks,
  boundary = createUntrustedBoundary(toolset.ctx.sessionId),
  approvals = null,
  // 界面语言（x_workbench.locale）：只影响回复下方的本轮操作摘要
  locale = 'zh-CN',
  onTurnEnd,
  openStream = openChatStream,
  complete = openChatCompletion
}) {
  const { execFiles, execScope, remoteExecSignal, outbound, remoteExecBaseUrl, route, sessionId, workspace } = toolset.ctx;
  if (outbound && (remote.baseUrl !== remoteExecBaseUrl || remote.model !== outbound.model || remote.host !== outbound.host)) {
    sendRemoteError(res, 409, '云端执行的外发目标已变化，请重试');
    return;
  }
  // 往轮的长工具结果换成占位，原文留在 archived 里供 recall_tool_result 取回（用户决定，研究 02 实验 E）。
  // 执行工具的往轮记录只保留状态存根。本轮新产生的结果沿用各工具的回传规则。
  const history = filterToolHistory(body, toolset);
  const startedReadOnly = toolset.isReadOnly();
  // 已经以只读开始的会话可以正常查文件，工具能力不能在本轮升级。
  const taskMode = !startedReadOnly ? toolset.ctx.modeSignal : undefined;
  const taskValid = () => !localTask || (route === 'direct' && !outbound &&
    !taskMode?.aborted && startedReadOnly === toolset.isReadOnly() && toolset.currentLocalTask?.());
  if (!taskValid()) return sendRemoteError(res, 409, '本机模型、模式或工作区已变化，任务没有转发。');
  // 放手模式自动批准的操作，回复结束时列在下方（审批函数往里推）
  const releaseLog = [];
  toolset.ctx.releaseLog = releaseLog;
  const opsLog = createOpsLog();
  const archived = toolset.archive ? new Map() : undefined;
  if (archived) toolset = { ...toolset, tools: [...toolset.tools, recallTool(archived, history.reasonForId)] };

  let base;
  const outsideSources = new Set();
  const archivedSources = new Set();
  try {
    base = toChatCompletions(history.body, {
      model: remote.model, thinkingToggle: profile.thinking.toggle, archived, boundary, outsideSources, archivedSources
    });
  } catch (error) {
    sendRemoteError(res, error instanceof RemoteInputError ? 400 : 500, error.message);
    return;
  }
  const messages = base.messages;
  // 仅本次用户提问中的实时工具消息可有出站简版。保留完整消息给复盘，旧历史不参与折叠。
  const modelResults = new Map();
  const payloadBase = { ...base, ...extraPayload };
  const context = Number.isFinite(contextLength) && contextLength > 0
    ? Math.min(contextLength, profile.capabilities.contextLength)
    : profile.capabilities.contextLength;
  // 兜底停止：引擎报了上下文占用（prompt_tokens）时按实际 token 估「下一轮会不会塞满上下文」；
  // 没报时退回按字数粗估（只算工具结果，思考不回传、不计入）。
  const budgetChars = Math.floor(context * CHARS_PER_TOKEN / 2);
  const maxOutput = Number.isFinite(payloadBase.max_tokens) ? payloadBase.max_tokens : profile.request?.maxTokensDefault;
  const outputReserve = Math.min(Number.isFinite(maxOutput) && maxOutput > 0 ? maxOutput : 0, Math.floor(context / 4));
  let measured = null; // { tokens: 引擎报的最近一轮占用, chars: 那一轮发出时已计入的结果字数 }
  const thinkTags = profile.thinking.output === 'think-tags';
  const passReasoning = toolset.ctx.route === 'remote' && remote.host === 'api.deepseek.com' &&
    profile.thinking.toggle === 'reasoning_effort';

  const controller = new AbortController();
  const cancel = () => controller.abort();
  const onClose = () => { if (!res.writableEnded) cancel(); };
  req.on('aborted', cancel);
  res.on('close', onClose);
  const turnReceipts = trackTurn(sessionId, controller.signal);
  const receiptBlocks = []; // 最近的工具回执；用户停止时留给下一轮
  // 工具拿到的：中止信号（用户停止回复）、审批入口（只在流已经开始后才会被调用）
  const send = sseSender(res);
  const approvalSignal = toolset.ctx.modeSignal
    ? AbortSignal.any([controller.signal, toolset.ctx.modeSignal]) : controller.signal;
  const approve = approvals && !startedReadOnly
    ? (info, signal = approvalSignal) => approvals.request(info, { send, signal, sessionId: toolset.ctx.sessionId })
    : undefined;
  const turnScope = outbound && remoteExecSignal && execScope ? AbortSignal.any([execScope, remoteExecSignal]) : execScope;
  const execTurn = approve && (!toolset.blockReason('write_file') || !toolset.blockReason('run_command'))
    ? execFiles?.beginTurn(sessionId, workspace, route, turnScope, outbound, toolset.ctx.execLimits)
    : null;
  const remoteExecRevoked = () => execTurn?.outbound && (execTurn.scope.aborted ||
    ['write_file', 'run_command'].every((name) => toolset.blockReason(name)));
  toolset = {
    ...toolset,
    ctx: {
      ...toolset.ctx, signal: controller.signal, mcpSend: send, execTurn, boundary, localTaskActive: Boolean(localTask), turnFlags: {},
      ...(approve ? { approve, mcpHub: approvals, mcpComplete: samplingCompletion(remote, profile, complete) } : {})
    }
  };

  // 回合编号在连上模型时就发给前端（见下方 writeHead），暂停和插话都带上它，对不上说明是上一回合的请求
  const writer = createWriter(res, remote.model);
  const usage = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
  // 状态栏用：最后一轮的上下文占用（提示 + 输出），各轮生成速度（引擎报的 timings 优先，没有就按收到输出的时间估）
  const meter = { contextTokens: null, decodeTokens: 0, decodeMs: 0 };
  const usedIds = history.callIds ?? new Set();
  const checkProgress = createRepeatGuard();
  const callLimit = localTask?.limit ?? MAX_CALLS_PER_TURN;
  const taskSources = [];
  // 仅信任本机原生 read_file 的来源标记，不读取新文件，不把核对提示发给模型。
  const fileReaders = toolset.tools.filter(t => t.name === 'read_file');
  const checkReads = route === 'direct' && !outbound && localQuestion && fileReaders.length === 1 &&
    fileReaders[0] === fileTools.find(t => t.name === 'read_file');
  const pages = [];
  let taskFailures = 0;
  let taskRepeats = 0;
  let finishReason = '';
  // 普通提问用完调用次数后，再给模型一轮不带工具的回答，让它总结做到哪一步；界面上再给「继续」按钮
  let limitReached = '';
  let pausedByUser = false;
  const turnState = { id: randomBytes(6).toString('hex'), paused: false, localTask: Boolean(localTask), notes: [], closing: false };
  if (sessionId) activeTurns.set(sessionId, [...(activeTurns.get(sessionId) ?? []), turnState]);
  let requestedCalls = 0;
  let resultChars = 0;
  let stopReason = 'end_turn';
  let finalAnswer;
  let lastText = '';
  let readWorkspace = false;
  // 复盘（设计 16）用：本轮调用次数、有没有先报错后成功
  const turnStats = createTurnStats();

  const fail = (status, message, type = 'api_error') => {
    if (res.destroyed) return;
    if (remote.apiKey) message = message.replaceAll(remote.apiKey, '[已隐藏]');
    if (!res.headersSent) {
      sendRemoteError(res, status, message);
    } else {
      writer.error(message, type);
      res.end();
    }
  };

  const taskRevoked = () => {
    if (!controller.signal.aborted && !res.destroyed && !res.writableEnded) {
      fail(409, '本机模型、模式、工作区或工具权限已变化。任务已停止，请核对后重试。');
    }
  };
  const sourcesAllowed = () => taskSources.every(({ name, args }) => !lateToolBlock(toolset, name, args, false));

  try {
    for (;;) {
      // 每轮单独一个信号：调用太多时只掐断这一轮的上游请求；用户停止时连带掐断
      if (controller.signal.aborted) return;
      if (remoteExecRevoked()) break;
      if (!taskValid() || !sourcesAllowed()) return taskRevoked();
      // 上一批工具执行期间点了暂停：不再向模型要下一批，直接进收尾那一轮
      if (turnState.paused && !localTask && !limitReached) {
        limitReached = '已按你的要求暂停。';
        pausedByUser = true;
        logStop(toolset, 'paused', limitReached);
      }
      const summarize = Boolean(localTask && (finishReason || requestedCalls >= callLimit)) || Boolean(limitReached);
      turnState.closing = summarize;
      // 上一批工具执行期间用户补充的话：接在消息末尾（收尾那一轮不收，留给前端排到下一轮）。
      // 等这次请求真的连上了再告诉前端「已送到」；请求失败时前端还留着它，出错结算会退回输入框（复审 2）
      const delivered = !summarize && res.headersSent ? turnState.notes.splice(0) : [];
      for (const note of delivered) {
        toolset.ctx.webOrigins?.noteUser(note.text);
        messages.push({ role: 'user', content: userNoteText(note.text) });
      }
      const round = new AbortController();
      const abortRound = () => round.abort();
      controller.signal.addEventListener('abort', abortRound, { once: true });
      const tools = summarize ? [] : toOpenAITools(toolset.currentTools(toolset.tools));
      const modelMessages = modelResults.size ? messages.map((m) => modelResults.get(m) ?? m) : messages;
      const outgoing = !body[UNTRUSTED_SYSTEM_INCLUDED] && (tools.length || boundary.used)
        ? withUntrustedSystem(modelMessages, boundary) : modelMessages;
      const taskMessages = localTaskMessages(outgoing, localTask, requestedCalls, taskFailures, taskRepeats, summarize);
      const payload = { ...payloadBase,
        messages: limitReached && !localTask
          ? [...taskMessages, { role: 'user', content: pausedByUser ? pauseNote() : wrapUpNote(callLimit) }] : taskMessages,
        ...(tools.length ? { tools } : {}) };
      if (summarize) {
        for (const key of ['tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call']) delete payload[key];
      }
      const signal = localTask && taskMode ? AbortSignal.any([round.signal, taskMode]) : round.signal;
      const stream = await openStream(remote, payload, signal, {
        denyRedirects: Boolean(execTurn?.outbound || localTask),
        allowToolFallback: route === 'remote' && profile.id === 'generic'
      });
      if (controller.signal.aborted || res.destroyed) return;
      if (!taskValid()) {
        round.abort();
        return taskRevoked();
      }
      if (!stream.ok && !stream.toolsOmitted) {
        fail(stream.status, stream.message);
        return;
      }
      if (!res.headersSent) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no'
        });
        res.socket?.setNoDelay(true);
        res.flushHeaders();
        // 不等第一个字：本地模型读入长上下文可能要很久，这段时间用户补的话也要能插进这一轮
        send({ type: 'x_turn', turn: turnState.id });
        replyHooks?.showBefore();
      }
      if (stream.toolsOmitted) {
        send({ type: 'x_tool_capabilities_changed' });
        writer.text('【工作台提示】此云端模型不支持工具调用，已改用无工具模式重试。\n\n');
        writer.close();
      }
      if (!stream.ok) {
        fail(stream.status, stream.message);
        return;
      }
      for (const note of delivered) send({ type: 'x_user_note', id: note.id, text: note.text });

      // ---- 收这一轮 ----
      let text = '';
      let reasoningContent = '';
      const calls = new Map(); // 只按实际出现的 index 分配空间，兼容乱序分片。
      let finish = null;
      let refused = false;
      let runaway = false;
      let pausedMid = false;
      let revokedMid = false;
      const splitter = thinkTags ? createContentSplitter(profile.thinking.tags) : null;
      let firstOutputAt = null;
      let lastOutputAt = null;
      let roundPrompt = null;
      let roundOutput = null;
      let roundTimings = null;
      const charsAtRound = resultChars;
      const emit = (parts) => {
        for (const part of parts) {
          if (part.kind === 'thinking') {
            writer.thinking(part.text);
          } else {
            text += part.text;
            writer.text(part.text);
          }
        }
      };
      for await (const chunk of stream.chunks) {
        if (controller.signal.aborted || res.destroyed) return;
        if (!taskValid()) {
          revokedMid = true;
          break;
        }
        if (chunk?.error) throw new Error(String(chunk.error.message ?? '外部接口返回错误'));
        if (typeof chunk?.id === 'string' || typeof chunk?.model === 'string') {
          writer.start(typeof chunk.id === 'string' ? chunk.id : undefined, chunk.model);
        }
        if (chunk?.timings && typeof chunk.timings === 'object') roundTimings = chunk.timings;
        if (chunk?.usage) {
          if (Number.isFinite(chunk.usage.prompt_tokens)) roundPrompt = chunk.usage.prompt_tokens;
          if (Number.isFinite(chunk.usage.completion_tokens)) roundOutput = chunk.usage.completion_tokens;
          const cached = [chunk.usage.prompt_tokens_details?.cached_tokens, chunk.usage.prompt_cache_hit_tokens]
            .find((item) => Number.isFinite(item) && item >= 0) ?? 0;
          if (Number.isFinite(chunk.usage.prompt_tokens)) {
            const hit = Math.min(cached, chunk.usage.prompt_tokens);
            usage.cache_read_input_tokens += hit;
            usage.input_tokens += chunk.usage.prompt_tokens - hit;
          }
          if (Number.isFinite(chunk.usage.completion_tokens)) usage.output_tokens += chunk.usage.completion_tokens;
        }
        const choice = chunk?.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};
        if (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls?.length) {
          lastOutputAt = performance.now();
          firstOutputAt ??= lastOutputAt;
        }
        refused ||= Boolean(delta.refusal);
        const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content
          : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
        if (reasoning) writer.thinking(reasoning);
        if (passReasoning && typeof delta.reasoning_content === 'string') reasoningContent += delta.reasoning_content;
        if (typeof delta.content === 'string' && delta.content !== '') {
          emit(splitter ? splitter.push(delta.content) : [{ kind: 'text', text: delta.content }]);
        }
        const parts = !stream.toolsOmitted && Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
        // 模型正在吐工具调用时用户点了暂停：立刻掐断这一轮，这批调用不执行
        if (parts.length && turnState.paused && !localTask && !summarize) {
          pausedMid = true;
          break;
        }
        if (parts.length && TOOL_FINISH.has(finish)) {
          finish = 'late_tool_calls';
          break;
        }
        for (const part of parts) {
          let at = part.index;
          if (at == null) {
            at = calls.size;
            while (calls.has(at)) at++;
          }
          if (!Number.isSafeInteger(at) || at < 0) throw new Error('工具调用的分片编号无效，本批没有执行。');
          if (!calls.has(at)) {
            if (calls.size >= MAX_CALLS_PER_ROUND) {
              runaway = true;
              break;
            }
            calls.set(at, { id: '', name: '', arguments: '' });
          }
          const call = calls.get(at);
          if (typeof part.id === 'string' && part.id) call.id = part.id;
          if (typeof part.function?.name === 'string') call.name += part.function.name;
          const fragment = part.function?.arguments;
          if (fragment !== undefined) call.arguments += typeof fragment === 'string' ? fragment : JSON.stringify(fragment);
        }
        if (runaway) break;
        // 一旦出现异常终止标志，后面的 stop / 用量帧不能把它覆盖掉。
        if (choice.finish_reason != null && (finish === null || TOOL_FINISH.has(finish))) {
          finish = typeof choice.finish_reason === 'string' ? choice.finish_reason : 'invalid';
        }
      }
      // 中途不读了：先跳出读取循环（流正常关闭）再掐断上游。先掐断再跳出的话，关闭已中止的流会抛「已中止」
      if (pausedMid || revokedMid || runaway || finish === 'late_tool_calls') round.abort();
      if (revokedMid) return taskRevoked();
      controller.signal.removeEventListener('abort', abortRound);
      meterRound(meter, { roundPrompt, roundOutput, roundTimings, firstOutputAt, lastOutputAt });
      if (Number.isFinite(roundPrompt)) measured = { tokens: meter.contextTokens, chars: charsAtRound };
      if (!taskValid() || !sourcesAllowed()) return taskRevoked();
      if (pausedMid) {
        limitReached = '已按你的要求暂停，正在生成的那批工具调用没有执行。';
        pausedByUser = true;
        logStop(toolset, 'paused', limitReached);
        if (text) writer.text('\n\n');
        writer.close();
        continue;
      }
      if (splitter) emit(splitter.end());
      if (controller.signal.aborted) return;
      lastText = text;

      if (runaway) {
        logStop(toolset, 'runaway', `一次回复里超过 ${MAX_CALLS_PER_ROUND} 个工具调用，都没有执行`);
        writer.text(`${text === '' ? '' : '\n\n'}【工作台提示】已停止：模型在一次回复里发出了超过 ${MAX_CALLS_PER_ROUND} 个工具调用，` +
          '像是卡在了重复输出里（文件或网页里出现工具调用格式的文字时，本地模型容易这样）。这些调用都没有执行。可以换个问法再试。');
        break;
      }

      if (finish === 'content_filter' || finish === 'refusal' || refused) {
        stopReason = 'refusal';
        break;
      }
      if (calls.size && !finish) throw new RemoteStreamInterrupted();
      if (finish !== null && finish !== 'length' && !TOOL_FINISH.has(finish)) {
        const reason = /^[a-zA-Z0-9_-]{1,48}$/u.test(finish) ? finish : 'unknown';
        const detail = `模型返回异常结束状态（${reason}），本次回复中的工具调用均未执行。`;
        logStop(toolset, 'finish_reason', detail);
        fail(502, detail);
        return;
      }
      if (finish === 'length' || !calls.size) {
        stopReason = STOP_REASONS[finish] ?? 'end_turn';
        // 客户端会跳过没有正文的正常回复。明确说明缺少最终答案，保留已经返回的工具证据。
        if (requestedCalls && !text.trim()) {
          lastText = finish === 'length'
            ? '【工作台提示】生成已达长度上限，模型没有给出最终回答。之前的工具回执已保留。'
            : '【工作台提示】工具已返回结果，模型没有给出最终回答。可展开上方工具卡查看回执。';
          writer.text(lastText);
        } else if (finish === 'stop') finalAnswer = text;
        break;
      }
      // 只有显式设置了次数上限、已有本机文件证据、且上下文还有余量时，才允许一次无工具回答。
      const allowOneAnswer = () => localTask?.limit > 0 && !summarize &&
        requestedCalls > taskFailures && taskSources.length && taskValid() && sourcesAllowed() &&
        taskSources.every(({ name }) => ['read_file', 'list_dir', 'search_files'].includes(name)) &&
        Number.isSafeInteger(roundPrompt) && roundPrompt > 0 && Number.isSafeInteger(measured?.tokens) &&
        measured.tokens >= roundPrompt && outputReserve > 0 &&
        !contextBudget({ measured, resultChars, budgetChars, outputReserve, context }).over;
      if (turnState.paused && !localTask && !summarize && !limitReached) {
        limitReached = `已按你的要求暂停，本批 ${calls.size} 条均未执行。`;
        pausedByUser = true;
        logStop(toolset, 'paused', limitReached);
        if (text) writer.text('\n\n');
        writer.close();
        continue;
      }
      // 错误与重复也占预算。整批拒绝，不能只执行一个有副作用的前缀。
      if (summarize || requestedCalls + calls.size > callLimit) {
        const detail = finishReason || limitReached ? '回答阶段仍请求工具，本批均未执行。'
          : `本次提问的工具调用上限是 ${callLimit} 条，已用 ${requestedCalls} 条，本批 ${calls.size} 条均未执行。`;
        logStop(toolset, 'runaway', detail);
        if (allowOneAnswer()) {
          finishReason = detail;
          if (text) writer.text('\n\n');
          writer.close();
          continue;
        }
        if (!localTask && !summarize) {
          limitReached = detail;
          if (text) writer.text('\n\n');
          writer.close();
          continue;
        }
        writer.text(`${text ? '\n\n' : ''}【工作台提示】已停止：${detail}可以把问题拆小后继续。`);
        break;
      }
      requestedCalls += calls.size;
      if (!localTask && Math.floor(requestedCalls / TOOL_NOTICE_EVERY) > Math.floor((requestedCalls - calls.size) / TOOL_NOTICE_EVERY)) {
        send({ type: 'x_tool_notice', count: Math.floor(requestedCalls / TOOL_NOTICE_EVERY) * TOOL_NOTICE_EVERY, turn: turnState.id });
      }
      // 执行前统一分配编号，调用卡、回执、审批和续问必须一一对应。
      const wanted = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
      turnReceipts.reserve(usedIds);
      const parsedArgs = prepareCalls(wanted, usedIds);
      turnReceipts.claim(wanted.map((call) => call.id));
      const execCalls = wanted.map((call, index) => {
        const args = parsedArgs[index];
        const record = execCallRecord(call.name, args);
        if (!record) return null;
        if (toolset.blockReason(record.tool)) {
          return record.tool === 'run_command' ? { ...record, input: call.name === 'call_tool' ? { name: record.tool } : {} } : record;
        }
        return { ...record, continuationInput: execContinuationInput(record, args) };
      });
      const visibleArgs = wanted.map((call, index) => {
        const args = parsedArgs[index];
        const key = toolset.ctx.getSearchRemote?.()?.apiKey;
        if (call.name === 'web_search') return searchInput(args, key);
        if (call.name === 'call_tool' && args?.name === 'web_search') {
          return { name: args.name, arguments: searchInput(args.arguments, key) };
        }
        return execCalls[index]?.input;
      });
      // 同轮续请求：命令参数原样回给同一个模型（本来就是它写的；用占位时模型会照抄占位重发，
      // 信任模式下 PowerShell 脚本都在参数里，尤其明显）。改文件的正文仍用占位说明。
      // 跨轮历史、日志和前端用的 x_exec_input 照旧是占位。
      messages.push({
        role: 'assistant',
        content: text,
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        tool_calls: wanted.map((call, index) => {
          const execCall = execCalls[index];
          const own = execCall?.tool === 'run_command' && execCall.continuationInput && parsedArgs[index];
          const input = own ? parsedArgs[index] : execCall?.continuationInput ?? visibleArgs[index];
          return {
            id: call.id,
            type: 'function',
            function: {
              name: call.name,
              arguments: JSON.stringify(parsedArgs[index] === undefined ? {} : input ?? parsedArgs[index])
            }
          };
        })
      });
      wanted.forEach((call, index) => {
        const execCall = execCalls[index];
        const input = parsedArgs[index] === undefined ? {} : visibleArgs[index] ?? parsedArgs[index];
        writer.block({
          type: 'tool_use', id: call.id, name: call.name,
          input,
          ...(execCall?.continuationInput ? { x_exec_input: execCall.continuationInput } : {}),
          ...(execCall && execTurn ? { x_exec_turn: execTurn.turn } : {})
        });
      });

      const execReading = { outside: [...outsideSources], archived: [...archivedSources], workspace: readWorkspace };
      if (!taskValid()) return taskRevoked();
      const { webOrigins } = toolset.ctx;
      wanted.forEach((call, index) => webOrigins?.noteCall(call.id, call.name, parsedArgs[index]));
      const outcomes = await runBatch(toolset, wanted, parsedArgs, execReading);
      for (const item of outcomes) webOrigins?.noteResult(item.call.id, item.content, item.isError);
      const stuck = checkProgress(outcomes);
      if (controller.signal.aborted) {
        // 按实际发生的记，不套用此刻的权限；下一轮发给模型前 filterToolHistory 会按当时的权限再过滤
        for (const [index, item] of outcomes.entries()) receiptBlocks.push(toolResultBlock(item, null, execCalls[index]));
        return;
      }

      if (!taskValid()) return taskRevoked();
      const enteringReadOnly = !startedReadOnly && toolset.isReadOnly();
      const resultView = createBatchResultView(boundary);
      for (const [index, item] of outcomes.entries()) {
        const blocked = lateToolBlock(toolset, item.call.name, item.args, enteringReadOnly);
        const result = blocked ? { content: blocked } : item;
        const notes = !blocked && item.merged ? [...(result.notes ?? []), MERGED_NOTE] : result.notes ?? [];
        const execCall = execCalls[index];
        const isError = Boolean(blocked) || item.isError;
        if (checkReads && !isError && !item.denied && !enteringReadOnly) addRead(pages, item);
        if (localTask) {
          if (isError) taskFailures++;
          if (item.repeated) taskRepeats++;
          if (!blocked && (!isError || result.untrusted || result.workspaceRead)) {
            taskSources.push({ name: item.call.name, args: item.args });
          }
        }
        const name = item.call.name === 'call_tool' ? item.args?.name : item.call.name;
        if (!item.merged) turnStats.note(name ?? item.call.name, isError);
        if (result.outsideSource) outsideSources.add(result.outsideSource);
        if (!blocked && (result.workspaceRead || (WORKSPACE_READ_TOOLS.has(name) && (!isError || result.untrusted)))) {
          readWorkspace = true;
        }
        const receiptBlock = toolResultBlock(item, blocked, execCall, notes);
        if (execCall) opsLog.note(execCall, receiptBlock.x_exec_status, isError, result.content);
        writer.block(receiptBlock);
        receiptBlocks.push(receiptBlock);
        if (receiptBlocks.length > MAX_CALLS_PER_ROUND * 2) receiptBlocks.shift();
        const replyNotes = [
          ...notes, ...(!blocked && item.repeated && !item.merged ? [REPEAT_NOTE] : []),
          ...(!blocked && item.turnNotice ? [item.turnNotice] : [])
        ];
        const content = boundary.format({ ...result, notes: replyNotes });
        const receipt = { role: 'tool', tool_call_id: item.call.id, content };
        messages.push(receipt);
        const projected = blocked || enteringReadOnly ? null : resultView(item, index, replyNotes);
        if (projected !== null) modelResults.set(receipt, { ...receipt, content: projected });
        resultChars += (projected ?? content).length;
      }

      // 切入只读后，旧轮不再把已经组装的工具历史或结果发给模型。
      if (enteringReadOnly || remoteExecRevoked()) break;

      // ---- 停止条件 ----
      if (stuck) {
        logStop(toolset, 'stuck', stuck);
        if (allowOneAnswer()) {
          finishReason = stuck;
          continue;
        }
        writer.text(`【工作台提示】已停止：${stuck}可以换个问法再试。`);
        break;
      }
      const budget = contextBudget({ measured, resultChars, budgetChars, outputReserve, context });
      if (budget.over) {
        logStop(toolset, 'budget', budget.detail);
        writer.text(measured
          ? '【工作台提示】已停止：上下文快满了，再读工具结果就放不下回答。可以把问题拆小一点再问，或开新对话。'
          : '【工作台提示】已停止：这一轮工具返回的内容已经占了模型上下文的一半左右，再继续会把对话挤掉。可以把问题拆小一点再问。');
        break;
      }
    }
    if (!toolset.isReadOnly() && replyHooks?.observe && finalAnswer) {
      await replyHooks.after(finalAnswer);
      if (controller.signal.aborted || res.destroyed) return;
    }
    if (!taskValid() || !sourcesAllowed()) return taskRevoked();
    const after = pages.length && pages.length === requestedCalls && stopReason === 'end_turn' &&
      startedReadOnly === toolset.isReadOnly() && toolset.currentLocalTask?.() && !toolset.blockReason('read_file')
      ? referenceNotice(pages, finalAnswer, localQuestion, replyHooks?.showAfter, send)
      : replyHooks?.showAfter;
    writer.finish(stopReason, withMeter(usage, meter),
      withOpsSummary(opsLog, releaseLog, withToolLimit(limitReached, withLocalStop(finishReason, after, send), send,
        pausedByUser ? '工作台 · 已暂停' : undefined), send, locale));
    res.end();
    if (onTurnEnd) {
      try {
        onTurnEnd({
          sessionId, stats: turnStats, outside: [...outsideSources], archivedOutside: [...archivedSources], readOnly: toolset.isReadOnly(),
          messages: lastText ? [...messages, { role: 'assistant', content: lastText }] : [...messages]
        });
      } catch (error) {
        console.error(`复盘排队失败：${error.message}`);
      }
    }
  } catch (error) {
    if (controller.signal.aborted || res.destroyed) return;
    if (!taskValid()) return taskRevoked();
    fail(502, error.message, error instanceof RemoteStreamInterrupted ? 'stream_interrupted' : 'api_error');
  } finally {
    const others = (activeTurns.get(sessionId) ?? []).filter((turn) => turn !== turnState);
    if (others.length) activeTurns.set(sessionId, others);
    else activeTurns.delete(sessionId);
    execTurn?.dispose();
    turnReceipts.end(receiptBlocks);
    req.off('aborted', cancel);
    res.off('close', onClose);
  }
}

/** 一次调用的回执块：发给页面，用户停止时也留给下一轮。 */
function toolResultBlock(item, blocked, execCall, notes = []) {
  const result = blocked ? { content: blocked } : item;
  const isError = Boolean(blocked) || item.isError;
  const outcome = toolOutcome(item, blocked);
  return {
    type: 'tool_result',
    tool_use_id: item.call.id,
    content: result.content,
    is_error: isError,
    x_elapsed_ms: item.elapsedMs,
    x_repeated: item.repeated,
    x_untrusted: result.untrusted === true,
    x_outside_source: result.outsideSource ?? false,
    ...(notes.length ? { x_notes: notes } : {}),
    ...(execCall ? { x_exec_status: execHistoryStatus(execCall.tool, {
      content: result.content, is_error: isError, x_exec_status: result.execStatus
    }) } : {}),
    ...(!blocked && item.searchDisplay ? { x_search_display: item.searchDisplay } : {}),
    ...(!blocked && item.memoryId ? { x_memory_id: item.memoryId } : {}),
    ...(!blocked && item.memoryRevisionId ? { x_memory_revision: item.memoryRevisionId } : {}),
    ...(!blocked && item.skillVersionId ? { x_skill_version: item.skillVersionId } : {}),
    ...(outcome ? { x_outcome: outcome } : {})
  };
}

/**
 * 界面上工具卡片的状态：用户拒绝、超时没确认、工作台拦下都不是"出错"，显示成灰色。
 * 没有标记的 is_error 才是真出错。
 */
function toolOutcome(item, lateBlocked) {
  if (lateBlocked || item.blocked) return 'blocked';
  if (item.denied === 'timeout') return 'timeout';
  if (item.denied === 'deny') return 'denied';
  // 回复被停、没有能批准的界面：没执行
  if (item.denied) return 'blocked';
  return undefined;
}
