// MCP 资源和提示模板的正文。二进制内容只显示占位文字。

import { isObject } from './jsonrpc.mjs';

const MAX_TEXT_CHARS = 40_000;

export function stringFields(value, keys) {
  return Object.fromEntries(keys.filter((key) => typeof value[key] === 'string').map((key) => [key, value[key]]));
}

export function checkResourceContent(raw) {
  if (!isObject(raw) || typeof raw.uri !== 'string' || !raw.uri) return null;
  const fields = stringFields(raw, ['uri', 'mimeType']);
  if (typeof raw.text === 'string') return { ...fields, text: raw.text };
  if (typeof raw.blob === 'string') return { ...fields, blob: raw.blob };
  return null;
}

export function checkPromptMessage(raw) {
  if (!isObject(raw) || (raw.role !== 'user' && raw.role !== 'assistant') || !isObject(raw.content)) return null;
  const { type, text, mimeType, data, uri, resource } = raw.content;
  let content;
  switch (type) {
    case 'text':
      if (typeof text === 'string') content = { type, text };
      break;
    case 'image':
      if (typeof mimeType === 'string' && typeof data === 'string') content = { type, mimeType, data };
      break;
    case 'resource': {
      const checked = checkResourceContent(resource);
      if (checked) content = { type, resource: checked };
      break;
    }
    case 'resource_link':
      if (typeof uri === 'string' && uri) content = { type, ...stringFields(raw.content, ['uri', 'name', 'title', 'description']) };
      break;
  }
  return content ? { role: raw.role, content } : null;
}

export const kb = (base64) => Math.max(1, Math.round((String(base64 ?? '').length * 3) / 4 / 1024));

export function imageText(item) {
  return `[图片 ${item.mimeType ?? ''} 约 ${kb(item.data)} KB，当前模型看不了]`;
}

export function resourceLinkText(item) {
  return `[资源链接] ${item.title ?? item.name ?? ''} ${item.uri ?? ''}${item.description ? `：${item.description}` : ''}`.trim();
}

function resourcePart(item) {
  return typeof item.text === 'string' ? item.text : `[二进制资源 ${item.mimeType || 'application/octet-stream'} 约 ${kb(item.blob)} KB：${item.uri}]`;
}

function capText(text, limit, separateNotes) {
  if (text.length <= limit) return { text, truncated: false };
  if (separateNotes) return {
    text: text.slice(0, limit).toWellFormed(), truncated: true,
    notes: [`资源有 ${text.length} 字，只给出前 ${limit} 字`]
  };
  let end = limit;
  let note = '';
  do {
    note = `\n……（后面还有 ${text.length - end} 字没放进来）`;
    if (end + note.length === limit) break;
    end = limit - note.length;
  } while (true);
  return { text: text.slice(0, end) + note, truncated: true };
}

export function resourceToText(contents, limit = MAX_TEXT_CHARS, { separateNotes = false } = {}) {
  const parts = contents.map(checkResourceContent).filter(Boolean).map(resourcePart);
  return capText(parts.join('\n'), limit, separateNotes);
}

export function promptToText(result) {
  const blocks = result.messages.map(checkPromptMessage).filter(Boolean).map(({ role, content }) => {
    const text = content.type === 'text' ? content.text
      : content.type === 'image' ? imageText(content)
        : content.type === 'resource_link' ? resourceLinkText(content)
          : resourcePart(content.resource);
    return role === 'assistant' ? `（示例回答）\n${text}` : text;
  });
  return capText(blocks.join('\n\n'), MAX_TEXT_CHARS);
}
