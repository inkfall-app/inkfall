// 请求里的图片（设计 11）：前端发来的是 Files API 的引用 { type: 'image', source: { type: 'file', file_id } }。
// - 模型能看图（档案 vision: true）：换成 base64 图片块；
// - 不能看图：换成文字，告诉模型图片编号和可用的图片工具。
// document 块：纯文本文件把内容整段放进消息（太长截断）；找不到的给说明。

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sizeText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `约 ${Math.round(bytes / 1024)} KB`;
  return `约 ${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 文件名进提示词前去掉方括号和换行，免得假装成占位的结尾 */
function safeName(name) {
  return String(name ?? '').replace(/[[\]\r\n]/g, ' ').trim().slice(0, 80) || '图片';
}

export function imagePlaceholder(file) {
  return `[用户附了一张图片，编号 ${file.id}（${safeName(file.filename)}，${sizeText(file.size_bytes)}）。` +
    '你看不到图片本身。文字截图、表格和聊天记录优先用 read_image_text；要理解物体、版面或颜色时用 look_at_image。]';
}

const GONE = '[用户附过一张图片，但它已经不在了]';

/** 文本附件放进消息的最多字数（约一两万 token） */
export const MAX_DOCUMENT_CHARS = 40_000;

function documentText(block, uploads) {
  const id = typeof block.source?.file_id === 'string' ? block.source.file_id : '';
  const file = block.source?.type === 'file' && id ? uploads.load(id) : null;
  const name = safeName(block.title ?? file?.filename ?? '');
  if (!file || !file.mime_type.startsWith('text/')) {
    return `[用户附过一个文件「${name}」，但现在读不到它（不在了，或者不是纯文本文件）]`;
  }
  let text = file.data.toString('utf8').replace(/^﻿/, '');
  let note = '';
  if (text.length > MAX_DOCUMENT_CHARS) {
    note = `\n……（文件太长，后面还有 ${text.length - MAX_DOCUMENT_CHARS} 字没放进来）`;
    text = text.slice(0, MAX_DOCUMENT_CHARS);
  }
  // 实测（2026-11-22）：不说"内容就在这里"，35B 会先去 tool_search 找读 CSV 的工具
  return `[用户附了一个文件「${name}」，完整内容就在下面，直接用，不需要再找工具读取]\n${text}${note}\n[文件「${name}」结束]`;
}

/**
 * 就地换掉 body.messages 里的文件引用。uploads：UploadStore（get / load）。
 * 返回这次请求里出现的、找得到的图片 [{ id, filename, mime, size }]，按出现顺序、不重复。
 */
export function resolveImages(body, { uploads, vision }) {
  const images = new Map();
  if (!Array.isArray(body?.messages)) return [];
  for (const message of body.messages) {
    if (!isObject(message) || message.role !== 'user' || !Array.isArray(message.content)) continue;
    message.content = message.content.map((block) => {
      if (!isObject(block)) return block;
      if (block.type === 'document') return { type: 'text', text: documentText(block, uploads) };
      if (block.type !== 'image' || block.source?.type !== 'file') return block;
      const id = typeof block.source.file_id === 'string' ? block.source.file_id : '';
      if (vision) {
        const file = id ? uploads.load(id) : null;
        if (!file) return { type: 'text', text: GONE };
        return { type: 'image', source: { type: 'base64', media_type: file.mime_type, data: file.data.toString('base64') } };
      }
      const file = id ? uploads.get(id) : null;
      if (!file) return { type: 'text', text: GONE };
      if (!images.has(file.id)) images.set(file.id, { id: file.id, filename: file.filename, mime: file.mime_type, size: file.size_bytes });
      return { type: 'text', text: imagePlaceholder(file) };
    });
  }
  return [...images.values()];
}
