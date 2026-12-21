import { randomBytes } from 'node:crypto';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
/** 纯文本附件（代码、Markdown、CSV…）的上限：内容会整段放进消息，太大没有意义 */
export const MAX_TEXT_BYTES = 5 * 1024 * 1024;
export const UNSUPPORTED_MESSAGE = '暂时只支持图片（JPEG / PNG / GIF / WebP）和纯文本文件（代码、Markdown、CSV 等）；PDF、Word、Excel、PPT 还不支持';
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;
const FILES_PATH = /^\/llm\/anthropic\/v1\/files(?:\/([^/]+))?$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS upload_files (
  id         TEXT PRIMARY KEY,
  filename   TEXT NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  data       BLOB NOT NULL,
  created_at TEXT NOT NULL
);
`;

export function sniffImageType(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  const gif = buffer.toString('latin1', 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// 对话里引用了哪些上传图片：前端把上传编号存在用户消息的 files[].serverId 里（会话正文是 JSON）
const REFERENCED = `
SELECT json_extract(f.value, '$.serverId') FROM sessions s, json_each(s.body, '$.messages') m, json_each(m.value, '$.files') f
WHERE json_extract(m.value, '$.role') = 'user' AND json_type(f.value, '$.serverId') = 'text'`;

/** 没被任何对话引用的上传，过了这么久才清：草稿里的附件已经上传、但对话还没保存 */
export const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

/** 按内容判断是不是纯文本：合法 UTF-8、没有 NUL 字节（二进制文件几乎都有）。扩展名不管。 */
export function isPlainText(buffer) {
  if (buffer.length === 0 || buffer.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function toFileObject({ id, filename, mime, size, created_at }) {
  return { id, type: 'file', filename, mime_type: mime, size_bytes: size, created_at };
}

export class UploadStore {
  constructor(db) {
    db.exec(SCHEMA);
    this.sql = {
      save: db.prepare('INSERT INTO upload_files (id, filename, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
      get: db.prepare('SELECT id, filename, mime, size, created_at FROM upload_files WHERE id = ?'),
      load: db.prepare('SELECT id, filename, mime, size, data, created_at FROM upload_files WHERE id = ?'),
      delete: db.prepare('DELETE FROM upload_files WHERE id = ?'),
      refsOf: db.prepare(`${REFERENCED} AND s.id = ?`),
      deleteIfUnreferenced: db.prepare(`DELETE FROM upload_files WHERE id = ? AND id NOT IN (${REFERENCED})`),
      sweep: db.prepare(`DELETE FROM upload_files WHERE created_at < ? AND id NOT IN (${REFERENCED})`)
    };
  }

  /** 这个对话引用的上传编号（删对话之前取） */
  referencedBy(sessionId) {
    return [...new Set(this.sql.refsOf.all(sessionId).map((row) => Object.values(row)[0]))];
  }

  /** 删对话之后：它引用过的图片，别的对话也不用了就马上删。返回删掉几张。 */
  forget(ids) {
    let removed = 0;
    for (const id of ids) removed += Number(this.sql.deleteIfUnreferenced.run(id).changes);
    return removed;
  }

  /** 定期清理：没有对话引用、上传超过 graceMs 的图片。返回删掉几张。 */
  sweep({ graceMs = ORPHAN_GRACE_MS, now = Date.now() } = {}) {
    return Number(this.sql.sweep.run(new Date(now - graceMs).toISOString()).changes);
  }

  save({ filename, mime, data }) {
    const id = 'file_' + randomBytes(12).toString('hex');
    const created_at = new Date().toISOString();
    const size = data.length;
    this.sql.save.run(id, filename, mime, size, data, created_at);
    return toFileObject({ id, filename, mime, size, created_at });
  }

  get(id) {
    const row = this.sql.get.get(id);
    return row ? toFileObject(row) : null;
  }

  load(id) {
    const row = this.sql.load.get(id);
    return row ? { ...toFileObject(row), data: Buffer.from(row.data) } : null;
  }

  delete(id) {
    return this.sql.delete.run(id).changes > 0;
  }
}

export function isFilesPath(rawPath) {
  return FILES_PATH.test(rawPath);
}

async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) return null;
  const chunks = [];
  let bytes = 0;
  // 超限时停止读取，保留连接以发出 413；响应发完后关闭连接。
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function send(res, status, value, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  res.writeHead(status, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store'
  });
  res.end(body);
}

function sendError(res, status, type, message, headers) {
  send(res, status, { type: 'error', error: { type, message } }, headers);
}

async function upload(req, res, store, maxBytes) {
  const contentType = req.headers['content-type'];
  if (!/^multipart\/form-data\s*(?:;|$)/i.test(contentType ?? '')) {
    req.resume();
    return sendError(res, 400, 'invalid_request_error', '请用 multipart/form-data 上传');
  }

  let file;
  try {
    const body = await readBody(req, maxBytes + MULTIPART_OVERHEAD_BYTES);
    if (body === null) {
      return sendError(res, 413, 'request_too_large', '上传请求体过大', { connection: 'close' });
    }
    const form = await new Response(body, { headers: { 'content-type': contentType } }).formData();
    file = form.get('file');
  } catch {
    return sendError(res, 400, 'invalid_request_error', '无法读取上传表单');
  }

  if (!(file instanceof Blob)) return sendError(res, 400, 'invalid_request_error', '缺少文件字段 file');
  if (file.size > maxBytes) return sendError(res, 413, 'request_too_large', '上传文件过大');
  const data = Buffer.from(await file.arrayBuffer());
  let mime = sniffImageType(data);
  if (mime === null && isPlainText(data)) {
    if (data.length > MAX_TEXT_BYTES) return sendError(res, 413, 'request_too_large', '文本文件最大 5 MB');
    mime = 'text/plain';
  }
  if (mime === null) return sendError(res, 415, 'invalid_request_error', UNSUPPORTED_MESSAGE);
  const filename = file.name?.replace(/\p{Cc}/gu, '').trim().slice(0, 255).toWellFormed() || 'image';
  return send(res, 200, store.save({ filename, mime, data }));
}

export async function handleFilesApi(req, res, rawPath, store, { maxBytes = MAX_UPLOAD_BYTES } = {}) {
  const match = FILES_PATH.exec(rawPath);
  try {
    if (match && !match[1] && req.method === 'POST') return await upload(req, res, store, maxBytes);
    req.resume();
    if (!match) return sendError(res, 404, 'not_found_error', '找不到文件');

    if (match[1]) {
      let id;
      try {
        id = decodeURIComponent(match[1]);
      } catch {
        return sendError(res, 404, 'not_found_error', '找不到文件');
      }
      if (req.method === 'GET' || req.method === 'DELETE') {
        const result = req.method === 'GET'
          ? store.get(id)
          : store.delete(id) && { id, type: 'file_deleted' };
        if (result) return send(res, 200, result);
        return sendError(res, 404, 'not_found_error', '找不到文件');
      }
    }

    const allow = match[1] ? 'GET, DELETE' : 'POST';
    return sendError(res, 405, 'invalid_request_error', '此方法不受支持', { allow });
  } catch {
    return sendError(res, 500, 'api_error', '处理文件失败');
  }
}
