import { createHash } from 'node:crypto';

// 语义检索的分块（设计 07）：一条模型回答 + 它所回答的那条用户提问为一块，所有分支都算。
// 不收思考、工具结果、模板答复（和全文索引 searchText 的取舍一致）。
// 每块前面拼「对话：标题（日期）」当背景前缀；太长按段落切开，每段都带前缀。
// 新库记录当前规则版本。已有分块仅随会话显式写入更新，启动不重写旧索引。

export const CHUNK_VERSION = 2;
// 前缀只用于检索。保留原始标题，正文至少有足够的分块空间。
const MAX_TITLE_CHARS = 240;
const MAX_CHARS = 2000;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function answerText(message) {
  if (!Array.isArray(message.blocks)) return '';
  return message.blocks
    .filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string' && !block.isTemplate)
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function noteTexts(message) {
  if (!Array.isArray(message.blocks)) return [];
  return message.blocks
    .filter((block) => isObject(block) && block.type === 'x_user_note' && typeof block.text === 'string' && block.text.trim())
    .map((block) => block.text.trim());
}

function day(timestamp) {
  if (!Number.isFinite(timestamp)) return '';
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
}

// 不把一个代理对拆成两个残缺字符。max=1 时，一个完整的非 BMP 字符仍需两位。
function cutAt(text, max) {
  if (max >= text.length) return text.length;
  const code = text.charCodeAt(max - 1);
  if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(max) >= 0xdc00 && text.charCodeAt(max) <= 0xdfff) {
    return max === 1 ? 2 : max - 1;
  }
  return max;
}

/** 按段落（空行，其次换行，最后硬切）切成不超过 max 字的几段。 */
export function splitText(text, max = MAX_CHARS) {
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError('分块长度必须是正整数');
  if (text.length <= max) return [text];
  const pieces = [];
  let current = '';
  const push = () => {
    if (current.trim() !== '') pieces.push(current.trim());
    current = '';
  };
  for (const paragraph of text.split(/\n{2,}/)) {
    const units = paragraph.length <= max ? [paragraph] : paragraph.split('\n');
    for (let unit of units) {
      while (unit.length > max) {
        push();
        const end = cutAt(unit, max);
        pieces.push(unit.slice(0, end));
        unit = unit.slice(end);
      }
      if (current.length + unit.length + 2 > max) push();
      current += (current === '' ? '' : '\n\n') + unit;
    }
  }
  push();
  return pieces;
}

export function hashText(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** 返回 [{ messageId, part, text, hash }]；认不出的结构直接跳过。 */
export function chunkSession(session) {
  const messages = Array.isArray(session?.messages) ? session.messages.filter(isObject) : [];
  const byId = new Map(messages.map((message) => [message.id, message]));
  const full = typeof session?.title === 'string' && session.title !== '' ? session.title : '（无标题）';
  const title = full.length > MAX_TITLE_CHARS ? full.slice(0, cutAt(full, MAX_TITLE_CHARS)) + '…' : full;
  const chunks = [];
  for (const message of messages) {
    // 快照仍可通过全文搜索找回。只对已结束的回答计算向量，避免每次保存都提交半截答案。
    if (message.role !== 'assistant' || message.status === 'pending' || message.status === 'streaming') continue;
    // 拒答轮不收模型正文，但用户的提问和回答中的补充照收
    const answer = message.stopReason === 'refusal' ? '' : answerText(message);
    const notes = noteTexts(message);
    const parent = byId.get(message.parentId);
    const question = parent?.role === 'user' && typeof parent.content === 'string' ? parent.content.trim() : '';
    if (answer === '' && question === '' && notes.length === 0) continue;
    if (message.stopReason === 'refusal' && notes.length === 0) continue;
    const prefix = `对话：${title}（${day(message.createdAt ?? session.updatedAt)}）`;
    const body = [question && `用户：${question}`, ...notes.map((note) => `用户补充：${note}`), answer && `回答：${answer}`]
      .filter(Boolean).join('\n');
    splitText(body, MAX_CHARS - prefix.length - 1).forEach((piece, part) => {
      const text = `${prefix}\n${piece}`;
      chunks.push({ messageId: String(message.id), part, text, hash: hashText(text) });
    });
  }
  return chunks;
}
