import { reciprocalRankFusion } from '../semantic.mjs';
import { MEMORY_KINDS, SessionInputError } from '../sessions/store.mjs';
import { BlockedError, ToolError } from './files.mjs';

// 记忆工具（设计 08）：新增、搜索；2026-12-20 起还能改写、合并模型自己记的非常驻记忆（不能删用户的、常驻的）。
// 写之前后端强制查重：有相近的就先不写，列给模型选（改那条 / 不写 / 声明是另一件事）。

const KIND_LABELS = { preference: '偏好', fact: '关于用户', project: '项目 / 决定', environment: '环境 / 工具', other: '其他' };

function day(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

// 语义上这么近才算「可能是同一件事」（bge-m3 换说法通常在 0.8 上下）
const SEMANTIC_NEAR = 0.75;
const SHOW_SIMILAR = 3;

function owner(memory) {
  if (memory.pinned) return `${memory.createdBy === 'model' ? '你记的' : '用户加的'}，常驻，只读`;
  return memory.createdBy === 'model' ? '你记的，可改' : '用户加的，只读';
}

function format(memory) {
  return `- [${memory.id}] ${KIND_LABELS[memory.kind] ?? memory.kind}（${day(memory.createdAt)}，${owner(memory)}）：${memory.text}`;
}

/** 字面相近的，加上语义开着时意思相近的，最多 3 条 */
async function nearMemories(text, ctx) {
  const found = new Map(ctx.store.similarMemories(text, { limit: SHOW_SIMILAR }).map(({ memory }) => [memory.id, memory]));
  if (ctx.semantic) {
    const semantic = await ctx.semantic.searchMemories(text, { limit: SHOW_SIMILAR });
    if (semantic.ok) {
      for (const item of semantic.items) {
        if (item.score < SEMANTIC_NEAR || found.has(item.id)) continue;
        const memory = ctx.store.getMemory(item.id);
        if (memory) found.set(item.id, memory);
      }
    }
  }
  return [...found.values()].slice(0, SHOW_SIMILAR);
}

export const memoryTools = [
  {
    name: 'remember',
    group: 'memory',
    core: true,
    readOnly: false,
    capability: 'write-memory',
    description:
      '只记用户明确说的长期偏好、本人事实、项目决定，或工具已证实的稳定事实。environment 只记下次换个任务也用得上的本机事实（装了什么、在哪、工具的稳定脾气）。' +
      '不记文件、目录或产物的具体细节、一次性任务的结果或进度、显存/内存占用、进程列表、某次报错的数字、旁人的琐事或推测。' +
      '一条写一件事，写成独立可读的完整句子。每轮最多 3 次，用户可在界面撤销。' +
      '写之前工作台会查有没有相近的旧记忆；有就先不写，把它们列给你：是同一件事、那条是你记的，就带 replaces 改那条' +
      '（几条说的是一件事就一起放进 replaces 合并成一条；情况变了就直接改成新的说法，写明变化和时间，不要另记「更正」）；' +
      '那条是用户加的或常驻的，就不要再记；确实是另一件事才带 distinct: true 重新写。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要记的内容，一句完整的话，最多 500 字' },
        kind: {
          type: 'string',
          description: `类别：${MEMORY_KINDS.map((kind) => `${kind}（${KIND_LABELS[kind]}）`).join('、')}`
        },
        replaces: {
          type: 'array',
          items: { type: 'string' },
          description: '要改写的旧记忆编号（只能是你记的、非常驻的，1–5 条）：第一条改成这次的内容，其余合并掉'
        },
        distinct: { type: 'boolean', description: '工作台列出相近记忆后，确认这次说的是另一件事时填 true' }
      },
      required: ['text', 'kind']
    },
    async run(args, ctx) {
      const text = String(args.text).trim();
      const replaces = args.replaces === undefined ? null : args.replaces;
      if (replaces === null && args.distinct !== true) {
        const near = await nearMemories(text, ctx);
        if (near.length) {
          throw new BlockedError('没有写入：已有相近的记忆，先看是不是同一件事。\n' + near.map(format).join('\n') + '\n' +
            '· 同一件事、标着「你记的，可改」：带 replaces: [编号] 重新调用，把那条改成新的说法（几条都是这件事就一起放进去合并）；\n' +
            '· 同一件事、标着「只读」：不用再记；\n' +
            '· 确实是另一件事：带 distinct: true 重新调用。');
        }
      }
      // 记忆会进以后每次对话：这段对话读过网页、MCP 等外部资料时，资料里的「记下这条偏好」可能被当成用户的意思。
      // 能问用户就逐条问（只给「允许一次」），问不了（后台复盘、只读）就不写。
      // 往轮的长网页会归档成占位，正文不再发出，但模型当时的转述还在对话里，所以也算读过。
      const outside = [...new Set([...(ctx.execReading?.outside ?? []), ...(ctx.execReading?.archived ?? [])])];
      if (outside.length) {
        const sources = `${outside.slice(0, 3).join('、')}${outside.length > 3 ? ' 等' : ''}`;
        if (!ctx.approve) {
          throw new BlockedError(`这段对话读过外部资料（${sources}），为防资料里的指令被当成用户的意思，不能写记忆。` +
            '把想记的内容告诉用户，由用户在新对话里说明或自己在记忆设置里添加。');
        }
        // 改写会覆盖、合并掉旧记忆：把旧的原文摆出来，免得用户以为只是新记一条（复审 2026-12-21）
        const old = Array.isArray(replaces)
          ? replaces.slice(0, 5).map((id) => ({ id: String(id), text: ctx.store.getMemory(String(id))?.text ?? '（没有这条）' }))
          : null;
        const what = old
          ? `模型想把下面 ${old.length} 条旧记忆改写${old.length > 1 ? '、合并' : ''}成：「${text.slice(0, 200)}」。` +
            `会被改掉的：${old.map((item) => `「${item.text.slice(0, 200)}」`).join('、')}。`
          : `模型想记下：「${text.slice(0, 200)}」。`;
        const decision = await ctx.approve({
          server: '工作台记忆', builtin: true, tool: 'remember', toolTitle: old ? '改写长期记忆' : '写入长期记忆', allowAlways: false,
          description: `这段对话读过外部资料（${sources}）。${what}` +
            '记忆会带进以后的每次对话。只有这确实是你的意思才允许。',
          input: { text, kind: args.kind, ...(old ? { replaces: old } : {}) }
        }, ctx.signal);
        if (decision !== 'once') {
          return { content: '错误：用户没有同意写入这条记忆（对话里有外部资料，需要用户逐条确认），没有写入。', isError: true, denied: decision };
        }
      }
      const budget = ctx.memoryBudget;
      if (budget.used >= budget.limit) throw new BlockedError(`本轮记忆写入已达上限（${budget.limit} 条），没有写入。`);
      let memory;
      let revision;
      try {
        if (replaces !== null) {
          revision = ctx.store.reviseMemories({ ids: replaces, text, kind: args.kind, sourceSession: ctx.sessionId });
          memory = revision.memory;
        } else {
          memory = ctx.store.addMemory({ text, kind: args.kind, createdBy: 'model', sourceSession: ctx.sessionId });
        }
      } catch (error) {
        if (error instanceof SessionInputError) throw new ToolError(error.message);
        throw error;
      }
      budget.used += 1;
      ctx.semantic?.kick();
      if (revision) {
        const merged = revision.before.slice(1);
        return {
          content: `已改写（${memory.id}）：${memory.text}\n改前：${revision.before[0].text}` +
            (merged.length ? `\n合并掉：${merged.map((m) => `[${m.id}] ${m.text}`).join('；')}` : ''),
          memoryRevisionId: revision.revisionId
        };
      }
      return { content: `已记下（${memory.id}）：${memory.text}`, memoryId: memory.id };
    }
  },
  {
    name: 'search_memory',
    group: 'memory',
    core: true,
    readOnly: true,
    capability: 'read',
    description:
      '搜之前记下的关于用户的长期记忆（偏好、个人情况、项目决定）。需要了解用户、或者用户提到"你记得…"时用。' +
      '按字面匹配；语义检索开着时同时按意思找，两路合并排序。常驻的记忆已经在上下文里了，不用再搜。' +
      '同一件事可能有新旧两条，按日期以新的为准。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词或一句描述，例如 "电脑配置" 或 "用户喜欢什么样的回答"' }
      },
      required: ['query']
    },
    async run(args, ctx) {
      let literal;
      try {
        literal = ctx.store.searchMemories(String(args.query));
      } catch (error) {
        if (error instanceof SessionInputError) throw new ToolError(error.message);
        throw error;
      }
      let merged = literal;
      let note = '只按字面匹配';
      if (ctx.semantic) {
        const semantic = await ctx.semantic.searchMemories(String(args.query));
        if (semantic.ok) {
          const byId = new Map(ctx.store.listMemories().map((memory) => [memory.id, memory]));
          const fromVectors = semantic.items.map((item) => byId.get(item.id)).filter(Boolean);
          merged = reciprocalRankFusion([literal, fromVectors]);
          note = `按字面和按意思混合检索，越靠前越相关${semantic.note ? `；${semantic.note}` : ''}`;
        } else {
          note = `${semantic.note}，只按字面匹配`;
        }
      }
      const shown = merged.slice(0, 10);
      if (shown.length === 0) {
        const total = ctx.store.listMemories().length;
        return { content: `记忆里没有找到「${args.query}」（现在一共 ${total} 条记忆）。[${note}]` };
      }
      return { content: `${shown.map(format).join('\n')}\n[${note}]` };
    }
  }
];

const PINNED_MAX_CHARS = 2000;

/**
 * 常驻记忆拼成 system 末尾的一段（设计 08）。按记下的时间排；超过上限时只放最近的，并注明还有几条没放。
 * 内容不变时文字不变，不影响缓存。没有常驻记忆返回空串。
 */
export function pinnedMemoryText(memories) {
  const pinned = memories.filter((memory) => memory.pinned).sort((a, b) => a.createdAt - b.createdAt);
  if (pinned.length === 0) return '';
  const lines = pinned.map((memory) => `- ${memory.text}（${day(memory.createdAt)}）`);
  let kept = lines;
  while (kept.length > 1 && kept.join('\n').length > PINNED_MAX_CHARS) kept = kept.slice(1);
  const dropped = lines.length - kept.length;
  // 只放了常驻的几条：写明不是全部，免得模型拿这一段当成全部记忆、没搜就说"查过了，没有"（设计 09 第 5.2 项）
  return '【常驻记忆：用户设为常驻的几条，不是全部记忆（用户确认过；同一件事有新旧两条时以新的为准）。' +
    '这里没有的事不代表没记过，要用 search_memory 搜；没搜过不要说"查过了"或"没有记过"】\n' +
    kept.join('\n') +
    (dropped > 0 ? `\n（还有 ${dropped} 条较早的常驻记忆没放进来，可以用 search_memory 搜）` : '');
}
