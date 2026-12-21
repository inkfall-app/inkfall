import { createHash, randomBytes } from 'node:crypto';
import { executeTool } from './registry.mjs';
import { webSearchQuery } from './web.mjs';
import { extras } from '../extras.mjs';

const STUCK_ROUNDS = 3;
// 隔轮复查留出余量，但穿插一个新查询不能无限重复。
const SAME_RESULT_ROUNDS = 6;
// 防死循环的硬上限；64 次起只提示不截断（loop.mjs 的 TOOL_NOTICE_EVERY）
export const MAX_CALLS_PER_TURN = 512;
const KEYWORD_SEARCH = new Set(['search_sessions', 'search_memory', 'tool_search', ...extras.keywordSearch]);

// 同一编号贯穿前端、审批、工具回执和续问。也要避开历史里被过滤的编号。
export function prepareCalls(calls, usedIds) {
  const reserved = new Set(calls.map((call) => call.id));
  for (const call of calls) {
    if (!call.id || /[\s\p{Cc}]/u.test(call.id) || usedIds.has(call.id)) {
      do {
        call.id = 'call_' + randomBytes(12).toString('hex');
      } while (reserved.has(call.id) || usedIds.has(call.id));
    }
    usedIds.add(call.id);
  }
  return calls.map((call) => {
    let args;
    try {
      args = call.arguments === '' ? {} : JSON.parse(call.arguments);
    } catch {
      return undefined; // 原始参数仍交给执行入口报错，不能把占位对象当作执行参数。
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
    // 只修剪关键词的首尾空白。文件搜索按字面匹配，路径、引号内的空格和命令均保留。
    if (KEYWORD_SEARCH.has(call.name) && typeof args.query === 'string') {
      args.query = args.query.trim();
      call.arguments = JSON.stringify(args);
    }
    return args;
  });
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const digest = (text) => createHash('sha256').update(text).digest('hex');

function signature(call, args) {
  // web_search 本来就 trim，但长度上限按原文检查。超长参数不能借用合法请求的结果。
  if (call.name === 'web_search' && args) {
    const query = webSearchQuery(args.query);
    if (query) args = { ...args, query };
  }
  const input = args === undefined ? 'invalid' : stableStringify(args);
  return digest(call.name + '\n' + input);
}

function canShare(toolset, name, args) {
  if (!args) return false;
  // call_tool 自身的 read 标记不能代表它将调用的工具。MCP 的只读提示也不能替代权限。
  const tool = name === 'call_tool'
    ? toolset.deferred?.find((entry) => entry.name === args.name)
    : toolset.tools.find((entry) => entry.name === name);
  if (!tool || tool.mcp || tool.group === 'mcp') return false;
  const capability = toolset.capabilityOf?.(tool) ?? tool.capability;
  return tool.readOnly === true && (capability === 'read' || capability === 'network');
}

// 只在同一批连续的只读操作中共用执行。写入、命令和未知工具隔开前后两次读取。
export function runBatch(toolset, calls, inputs, execReading) {
  const pending = new Map();
  return Promise.all(calls.map(async (call, index) => {
    const key = signature(call, inputs[index]);
    const share = canShare(toolset, call.name, inputs[index]);
    if (!share) pending.clear();
    const existing = pending.get(key);
    const request = existing ?? {
      index,
      task: executeTool({ ...toolset, ctx: { ...toolset.ctx, toolCallId: call.id, execReading } },
        call.name, call.arguments)
    };
    if (share) pending.set(key, request);
    return { ...await request.task, call, key, merged: Boolean(existing), mergedFrom: existing?.index };
  }));
}

// 仅处理本批已通过回传权限检查的结果。引用指向实际共用的执行，不能从旧消息推测合并关系。
export function createBatchResultView(boundary) {
  const originals = [];
  return (item, index, notes = item.notes) => {
    if (item.isError || item.denied || item.turnNotice || !item.content) return null;
    if (!item.merged) {
      originals[index] = { item };
      if (item.call?.name !== 'tool_search' || !item.content.startsWith('[')) return null;
      // 只压紧注册表生成的候选数组。先处理正文，再按原来源和提示加边界。
      let content;
      try {
        content = JSON.stringify(JSON.parse(item.content));
      } catch {
        return null;
      }
      return content.length < item.content.length ? boundary.format({ ...item, content, notes }) : null;
    }
    const entry = originals[item.mergedFrom];
    const first = entry?.item;
    if (!first || first.key !== item.key || first.content !== item.content || first.notes !== item.notes ||
        first.source !== item.source || first.untrusted !== item.untrusted || first.outsideSource !== item.outsideSource ||
        first.workspaceRead !== item.workspaceRead) return null;
    if (entry.short !== undefined) return entry.short;

    // Qwen4 的模板不展示调用 ID。引用使用本批原始顺序，工作台说明放在外部资料边界之外。
    const reference = boundary.format({
      content: '', untrusted: item.untrusted, source: item.source,
      notes: [`同本批第 ${item.mergedFrom + 1} 项。`]
    });
    // 正文很短时只去掉重复的合并说明，不让引用比原文更长。
    const full = boundary.format(item);
    entry.short = reference.length < full.length && Buffer.byteLength(reference) < Buffer.byteLength(full)
      ? reference : full;
    return entry.short;
  };
}

// 每个指纹每轮只计一次。等整批返回后按请求顺序比较，避免并发完成顺序影响判断。
export function createRepeatGuard() {
  const seen = new Map();
  let round = 0;
  let stalled = 0;
  return (outcomes) => {
    round++;
    const current = new Map();
    for (const item of outcomes) {
      const previous = seen.get(item.key);
      const command = item.call.name === 'run_command' || (item.call.name === 'call_tool' && item.args?.name === 'run_command');
      const notes = command ? item.notes?.map((note) => note.replace(/，\d+ ms$/u, '')) : item.notes;
      const value = digest(JSON.stringify([item.isError, item.content, notes]));
      const same = previous?.value === value;
      item.repeated = item.merged || same;
      const unchanged = same && !item.turnNotice && current.get(item.key)?.unchanged !== false;
      const repeats = unchanged && previous.round === round - 1 ? previous.repeats + 1 : 0;
      const visits = unchanged ? previous.visits + 1 : 1;
      current.set(item.key, { value, unchanged, round, repeats, visits });
    }
    for (const [key, state] of current) seen.set(key, state);
    const states = [...current.values()];
    stalled = states.every((entry) => entry.unchanged) ? stalled + 1 : 0;
    if (stalled >= STUCK_ROUNDS || states.some((entry) => entry.repeats >= STUCK_ROUNDS)) {
      return `模型连续 ${STUCK_ROUNDS} 轮都在重复同样的工具调用，结果也没有变化。`;
    }
    if (states.some((entry) => entry.visits >= SAME_RESULT_ROUNDS)) {
      return `本次提问中，同一工具用相同参数累计 ${SAME_RESULT_ROUNDS} 轮得到了相同结果。`;
    }
    return null;
  };
}
