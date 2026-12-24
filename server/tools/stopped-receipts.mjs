// 用户停止回复时，工具可能已经做完事，但连接已断，回执送不到页面，下一轮模型就不知道做到哪了。
// 这里把那一轮的回执按会话留在内存里，下一条消息进来时补进历史。只补页面没有的，不落盘，重启即清空。

const MAX_SESSIONS = 32;
const MAX_RECEIPTS = 64;
const SETTLE_MS = 10_000;
const receipts = new Map(); // 会话 → Map(调用编号 → 回执块)
const stopping = new Map(); // 会话 → Set(收尾中的回合)
const running = new Map(); // 会话 → { turns: Set(进行中的回合), past: Set(与它们并发、已结束的回合用过的编号) }

/**
 * 登记一个回合。signal 中止后到 end() 之前，算作「正在收尾」；end(blocks) 时若被停止过就留下回执。
 * reserve / claim：同一会话的并发请求互相看不到历史，编号可能撞车，这里把别的回合占用的编号并进来。
 */
export function trackTurn(session, signal) {
  if (!session) return { reserve() {}, claim() {}, end() {} };
  const turn = { ids: new Set(), forgotten: false };
  if (!running.has(session)) running.set(session, { turns: new Set(), past: new Set() });
  const group = running.get(session);
  group.turns.add(turn);
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const onAbort = () => {
    if (!stopping.has(session)) stopping.set(session, new Set());
    stopping.get(session).add(done);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return {
    /** 把本会话其他回合和已留回执用过的编号加进 usedIds */
    reserve(usedIds) {
      for (const other of group.turns) if (other !== turn) for (const id of other.ids) usedIds.add(id);
      for (const id of group.past) usedIds.add(id);
      for (const id of receipts.get(session)?.keys() ?? []) usedIds.add(id);
    },
    claim(ids) { for (const id of ids) turn.ids.add(id); },
    end(blocks = []) {
      signal.removeEventListener('abort', onAbort);
      // 收尾期间会话被删了就不再留
      if (signal.aborted && !turn.forgotten) rememberReceipts(session, blocks);
      group.turns.delete(turn);
      for (const id of turn.ids) group.past.add(id);
      if (group.turns.size === 0) running.delete(session);
      const turns = stopping.get(session);
      turns?.delete(done);
      if (turns?.size === 0) stopping.delete(session);
      finish();
    }
  };
}

/** 等被停止的回合收尾（结束进程、登记改动），免得下一条消息抢在回执前面。最多等 timeoutMs。 */
export async function stopSettled(session, timeoutMs = SETTLE_MS) {
  if (!stopping.has(session)) return;
  let timer;
  let expired = false;
  const limit = new Promise((resolve) => { timer = setTimeout(() => { expired = true; resolve(); }, timeoutMs); });
  // 等待期间可能又有回合被停止，等到一个不剩为止
  while (!expired && stopping.has(session)) await Promise.race([Promise.all(stopping.get(session)), limit]);
  clearTimeout(timer);
}

/** 与页面回传历史的格式一致：执行类工具只留状态，不留正文和输出。 */
function historyBlock(block) {
  const exec = block.x_exec_status !== undefined;
  // 停止后才轮到的执行操作没有开始，不能笼统说成出错
  const status = block.content === '错误：执行操作已取消' ? '操作已取消' : block.x_exec_status;
  return {
    type: 'tool_result', tool_use_id: block.tool_use_id, content: exec ? '' : block.content, is_error: block.is_error,
    x_untrusted: block.x_untrusted, x_outside_source: block.x_outside_source, ...(exec ? { x_exec_status: status } : {})
  };
}

export function rememberReceipts(session, blocks) {
  if (!session || !blocks.length) return;
  const saved = receipts.get(session) ?? new Map();
  for (const block of blocks) saved.set(block.tool_use_id, historyBlock(block));
  while (saved.size > MAX_RECEIPTS) saved.delete(saved.keys().next().value);
  receipts.delete(session);
  receipts.set(session, saved);
  while (receipts.size > MAX_SESSIONS) receipts.delete(receipts.keys().next().value);
}

/** 把留下的回执补到缺结果的调用后面，直接改 messages。 */
export function restoreReceipts(session, messages) {
  const saved = receipts.get(session);
  if (!saved || !Array.isArray(messages)) return;
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const answered = new Set(message.content.filter((block) => block?.type === 'tool_result').map((block) => block.tool_use_id));
    message.content = message.content.flatMap((block) => {
      const receipt = block?.type === 'tool_use' && !answered.has(block.id) ? saved.get(block.id) : undefined;
      return receipt ? [block, { ...receipt }] : [block];
    });
  }
}

/** 会话删除：清掉已留的，还没收尾的回合也不许再留。 */
export function forgetReceipts(session) {
  for (const turn of running.get(session)?.turns ?? []) turn.forgotten = true;
  receipts.delete(session);
}
