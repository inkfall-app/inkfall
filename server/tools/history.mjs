import { historyToolResult, OUTSIDE_MESSAGE_SOURCES } from './untrusted.mjs';
import { EXEC_HISTORY_RESULT, execCallRecord, execContinuationInput, execHistoryStatus } from './exec-history.mjs';

const CALL_BLOCKS = new Set(['tool_use', 'server_tool_use']);
const RESULT_BLOCKS = new Set(['tool_result', 'web_fetch_tool_result', 'web_search_tool_result']);
const EXEC_HISTORY_NOTE = '这是往轮的执行记录，正文和输出已省略。回执标记为完成的操作确实已执行，无需重做。';

function withSources(message, sources) {
  return { ...message, [OUTSIDE_MESSAGE_SOURCES]: [...(message[OUTSIDE_MESSAGE_SOURCES] ?? []), ...sources] };
}

/** 在发送或归档前检查历史卡片。取回时按原工具重新查当前权限。 */
export function filterToolHistory(body, toolset, boundary) {
  if (!Array.isArray(body.messages)) return { body };
  const duplicates = new Set();
  const seen = new Set();
  const receipts = new Map();
  for (const message of body.messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === 'tool_result' && seen.has(block.tool_use_id) && !receipts.has(block.tool_use_id)) {
        receipts.set(block.tool_use_id, block);
      }
      if (!CALL_BLOCKS.has(block?.type) || typeof block.id !== 'string') continue;
      if (seen.has(block.id)) duplicates.add(block.id);
      seen.add(block.id);
    }
  }
  const origins = new Map();
  const uses = new Map(); // 被剔除的调用（编号重复、取回对象不明）没有 origin，判断结果来源时用原调用
  const messages = [];
  let carried = []; // 整条被丢掉的消息留下的来源标记，挂到下一条消息上
  const push = (message) => {
    messages.push(carried.length ? withSources(message, carried) : message);
    carried = [];
  };
  for (const message of body.messages) {
    if (!Array.isArray(message?.content)) {
      push(message);
      continue;
    }
    const dropped = [];
    const content = message.content.flatMap((block) => {
      if (CALL_BLOCKS.has(block?.type)) {
        if (typeof block.id === 'string') uses.set(block.id, block.name === 'web_fetch' ? { ...block, name: 'fetch_url' } : block);
        if (message.role !== 'assistant' || typeof block.id !== 'string' || duplicates.has(block.id)) return [];
        let origin;
        if (block.name === 'recall_tool_result') origin = origins.get(block.input?.id);
        else if (block.name === 'call_tool') origin = { name: block.input?.name, args: block.input?.arguments };
        else if (block.name === 'tool_search') {
          // 旧清单可能过期，不沿用它授权。已知定义可直接复用，调用时再查权限。
          return [];
        } else origin = { name: block.name === 'web_fetch' ? 'fetch_url' : block.name, args: block.input };
        if (!origin || typeof origin.name !== 'string') return [];
        const recall = block.name === 'recall_tool_result';
        const execution = recall ? null : execCallRecord(block.name, block.input);
        if (execution) {
          const receipt = receipts.get(block.id);
          origin = { ...origin, exec: {
            content: receipt ? execHistoryStatus(execution.tool, receipt) : '这次调用没有留下状态回执',
            isError: receipt?.is_error === true
          } };
        }
        if (origin.exec) {
          origins.set(block.id, origin);
          const result = { content: origin.exec.content, notes: [EXEC_HISTORY_NOTE], execHistory: true };
          return [
            { type: 'tool_use', id: block.id, name: block.name,
              input: recall ? { id: block.input.id } : execContinuationInput(execution, block.input, true) },
            { type: 'tool_result', tool_use_id: block.id, is_error: origin.exec.isError,
              content: boundary ? boundary.format(result) : result.content, [EXEC_HISTORY_RESULT]: result }
          ];
        }
        const reason = origin.reason ?? toolset.blockReason(origin.name, true, origin.args);
        origins.set(block.id, { ...origin, reason, recall });
        return reason ? [] : [block];
      }
      if (RESULT_BLOCKS.has(block?.type)) {
        const origin = origins.get(block.tool_use_id);
        // 工具现在不可用（比如关了联网），结果不再发出；但「这段对话读过外部资料」要记着，
        // 否则写记忆确认、放手审批、复盘这些保护会以为对话很干净
        const use = origin ? { name: origin.name, input: origin.args } : uses.get(block.tool_use_id) ??
          (typeof block.x_outside_source === 'string' ? {} : undefined); // 原调用已被裁掉，只剩写明来源的结果
        if (use && (!origin || origin.reason) && !origin?.exec) {
          const { outsideSource } = historyToolResult(block, use);
          if (outsideSource) dropped.push(outsideSource);
        }
        if (!origin || origin.reason || origin.exec) return [];
        if (boundary && block.type === 'tool_result') {
          const result = historyToolResult(block, { name: origin.name, input: origin.args });
          const { x_untrusted, ...rest } = block;
          return [{ ...rest, content: boundary.format(result) }];
        }
        if (block.type === 'tool_result' && block.x_outside_source === undefined) {
          const { outsideSource } = historyToolResult(block, { name: origin.name, input: origin.args });
          if (outsideSource) {
            return [{ ...block, x_outside_source: origin.recall ? `recall_tool_result ${outsideSource}` : outsideSource }];
          }
        }
      }
      return [block];
    });
    const kept = dropped.length ? withSources({ ...message, content }, dropped) : { ...message, content };
    // 只有工具调用、又全被剔除的回复不能空着发出去，但标记不能跟着丢
    if (content.length > 0 || message.role !== 'assistant') push(kept);
    else carried.push(...(kept[OUTSIDE_MESSAGE_SOURCES] ?? []));
  }
  if (carried.length && messages.length) messages.push(withSources(messages.pop(), carried));
  return {
    body: { ...body, messages },
    callIds: seen,
    reasonForId(id) {
      if (duplicates.has(id)) return '历史工具调用编号重复';
      const origin = origins.get(id);
      if (origin?.exec) return null;
      return origin && (origin.reason ?? toolset.blockReason(origin.name, true, origin.args));
    }
  };
}

