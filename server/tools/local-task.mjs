import { ToolError } from './files.mjs';
// A user-authored, request-scoped hint for the direct local model.
// It never becomes a system instruction, a tool argument, a database column or a grant.
const schema = ['v', 'goal', 'step', 'position', 'total', 'confirmed', 'stop', 'limit', 'hideListing'];

export function localTaskAvailable(route, config) {
  return route === 'direct' && config?.llama?.host === '127.0.0.1' &&
    (config.route === undefined || config.route === route);
}

function clean(text, max, required = false) {
  return typeof text === 'string' && text.length <= max && (!required || text.trim().length > 0) &&
    !/[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(text);
}

// Extract before hooks, diagnostics or provider conversion can see the payload.
// A stale UI must never forward this state to a different provider or ignore a requested limit.
export function takeLocalTask(before, sessionId, route, config) {
  const envelope = before?.x_workbench;
  if (!envelope || !Object.hasOwn(envelope, 'localTask')) return;
  const t = envelope.localTask;
  delete envelope.localTask;
  if (!sessionId || !localTaskAvailable(route, config)) {
    throw new TypeError('任务栏仅用于本机直连。没有向其他服务发送任务。');
  }
  if (!t || typeof t !== 'object' || Array.isArray(t) ||
      Object.keys(t).length !== schema.length || !schema.every(k => Object.hasOwn(t, k)) ||
      t.v !== 1 || !clean(t.goal, 96, true) || !clean(t.step, 60, true) ||
      !clean(t.confirmed, 120) || !clean(t.stop, 80) || typeof t.hideListing !== 'boolean' ||
      !Number.isInteger(t.position) || !Number.isInteger(t.total) || t.total > 6 ||
      t.position < 1 || t.position > t.total || ![null, 0, 1, 2, 4, 8].includes(t.limit)) {
    throw new TypeError('任务栏内容或查询上限无效，请重新编辑后发送。');
  }
  // Only an actual, current user request may anchor the task. Tool callbacks and
  // assistant prefixes are not a new request and must not claim an old question.
  const last = Array.isArray(before.messages) ? before.messages.at(-1) : null;
  const content = last?.content;
  const prompt = typeof content === 'string' ? content.trim() :
    Array.isArray(content) && content.every(block => ['text', 'document', 'image'].includes(block?.type)) &&
    content.some(block =>
      (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) ||
      ((block?.type === 'document' || block?.type === 'image') && block.source));
  if (last?.role !== 'user' || !prompt) {
    throw new TypeError('任务需要本次提问，不能附在旧问题或工具回执上。');
  }
  return Object.freeze({ ...t });
}

// Add exactly one compact snapshot to a fresh view of the last user message on every
// tool round. Original history, file receipts and the reviewed question remain intact.
export function localTaskMessages(messages, task, used, failed, repeated, closed = false) {
  if (!task) return messages;
  const i = messages.findLastIndex(m => m.role === 'user');
  if (i < 0) throw new TypeError('任务需要一条用户消息。');
  const left = closed ? 0 : task.limit === null ? null : Math.max(0, task.limit - used);
  const brief = [
    '【本地任务 · 本次提问优先】',
    '目标 ' + task.goal,
    '当前 ' + task.position + '/' + task.total + ' ' + task.step,
    task.confirmed && '用户已确认 ' + task.confirmed,
    task.stop && '停止条件 ' + task.stop,
    '本次工具回执 ' + used + '，失败 ' + failed + '，重复 ' + repeated +
      (left === null ? '' : '，剩余 ' + left + ' 次'),
    left === 0 ? '停止调用工具。根据现有依据作答，缺少的内容明确说未核实。' :
      '只补当前步骤缺少的依据。够用就回答，不扩查无关文件。回执不等于结论。',
  ].filter(Boolean).join('\n') + '\n\n';
  const message = messages[i];
  const original = message.content;
  const copy = messages.slice();
  if (typeof original !== 'string' && !Array.isArray(original)) throw new TypeError('无法附加任务提示。');
  copy[i] = { ...message, content: typeof original === 'string'
    ? brief + original : [{ type: 'text', text: brief }, ...original] };
  return copy;
}

// The reason belongs to the interface. Do not append it to model text or tool history.
export function withLocalStop(reason, after, send) {
  if (!reason) return after;
  return (emit = send) => {
    const items = [];
    after?.(event => {
      if (event.type === 'workbench_plugin_annotations') items.push(...event.items);
      else emit(event);
    });
    items.push({pluginId:'inkfall.local.stop', pluginName:'工作台 · 检索已结束',
      hookId:'afterMessage', text:reason + '本次提问已停止调用工具，下次提问重新计数。'});
    emit({type:'workbench_plugin_annotations', items});
  };
}

// 模型提议固定任务（设计 out/inkfall-frontend/2026-12-19-模型提议固定任务-design.md 乙）。
// 只校验并回执；采用与否由用户在聊天卡片里决定，任务本身只存在前端本机。
const TASK_LIMITS = [0, 1, 2, 4, 8];
export const proposeTaskTool = {
  name: 'propose_task',
  group: 'task',
  core: true,
  readOnly: true,
  capability: 'read',
  description:
    '把一件多步的活拆成固定任务，提议给用户。只在需要 3 步以上查找或核对、或用户要求拆任务时用；简单问题不要用。' +
    '用户会在聊天里看到卡片，自己决定采用、修改或忽略；调用后不要假定已经采用，继续回答本次提问。' +
    '每轮最多提一次，不要重复提同一份草案。',
  parameters: {
    type: 'object',
    properties: {
      goal: { type: 'string', description: '任务目标，最多 96 字' },
      steps: { type: 'array', items: { type: 'string' }, description: '1–6 步，每步最多 60 字，按执行顺序' },
      stop: { type: 'string', description: '何时停止查找，最多 80 字（可省略）' },
      confirmed: { type: 'string', description: '已经确认的依据，最多 120 字（可省略）' },
      limit: { type: 'integer', enum: TASK_LIMITS, description: '每次提问的工具上限 0/1/2/4/8（可省略，省略沿用工作台上限）' }
    },
    required: ['goal', 'steps']
  },
  async run(args, ctx = {}) {
    // turnFlags 由工具循环每轮新建一份；每次调用拿到的 ctx 是浅拷贝，标记必须放在共享对象上
    if (ctx.turnFlags?.taskProposed) throw new ToolError('本轮已经提议过任务，请直接继续回答。');
    const { goal, steps, stop = '', confirmed = '', limit } = args ?? {};
    if (!clean(goal, 96, true)) throw new ToolError('任务目标不能为空，最多 96 字，不能含换行或控制字符。');
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > 6) throw new ToolError('步骤要 1–6 步。');
    steps.forEach((step, i) => {
      if (!clean(step, 60, true)) throw new ToolError(`第 ${i + 1} 步不能为空，最多 60 字，不能含换行或控制字符。`);
    });
    if (!clean(stop, 80)) throw new ToolError('停止条件最多 80 字，不能含换行或控制字符。');
    if (!clean(confirmed, 120)) throw new ToolError('已确认的依据最多 120 字，不能含换行或控制字符。');
    if (limit !== undefined && limit !== null && !TASK_LIMITS.includes(limit)) {
      throw new ToolError('工具上限只能是 0、1、2、4、8，或者省略。');
    }
    if (ctx.turnFlags) ctx.turnFlags.taskProposed = true;
    return {
      // 别把按钮名写进来：实测本地模型会把「采用 / 修改 / 忽略」原样列在回答里，和卡片重复
      content: '任务提议已作为卡片显示在你的回答下方，卡片自带按钮，由用户自己决定。' +
        '不要在回答里列出按钮或重复步骤，一句话提到即可；不要假定已经采用，继续回答本次提问。' +
        (ctx.localTaskActive ? '用户若采用，会替换当前任务。' : '')
    };
  }
};
