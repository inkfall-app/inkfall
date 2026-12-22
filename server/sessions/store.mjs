import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { CHUNK_VERSION, chunkSession, hashText } from './chunks.mjs';

// 会话存储。设计见 docs/design/02-会话存储.md。
// 所有 SQL 只写在本文件；node:sqlite 是实验性 API，将来改名只改这里。
// 会话 JSON 原样保存，只读取 id / title / createdAt / updatedAt 和用户消息里的附件 id。

const require = createRequire(import.meta.url);

function loadSqlite() {
  // 屏蔽 node:sqlite 的“实验性功能”提示，只屏蔽这一条。
  const original = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const text = typeof warning === 'string' ? warning : warning?.message;
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (type === 'ExperimentalWarning' && /SQLite/i.test(text ?? '')) return;
    return original.call(process, warning, ...rest);
  };
  try {
    return require('node:sqlite');
  } catch (error) {
    throw new Error(
      `当前 Node ${process.version} 不能使用内置 SQLite，会话存储需要 Node 22.13 或更高版本：${error.message}`
    );
  } finally {
    process.emitWarning = original;
  }
}

export class SessionInputError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const MAX_ID_LENGTH = 256;
export const sessionTag = (body) => '"' + hashText(body) + '"';

export function validId(id) {
  // 只拒绝空、过长和控制字符；SQL 全部参数化，不拼路径。
  return typeof id === 'string' &&
    id.length > 0 &&
    id.length <= MAX_ID_LENGTH &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(id);
}

function requireId(id, what = '会话 id') {
  if (!validId(id)) throw new SessionInputError(`${what}不合法`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 校验会话外壳（不校验消息内容），返回会话里引用的附件 id。 */
export function checkSession(session) {
  if (!isObject(session)) throw new SessionInputError('会话必须是对象');
  requireId(session.id);
  if (typeof session.title !== 'string') throw new SessionInputError('会话标题必须是字符串');
  for (const key of ['createdAt', 'updatedAt']) {
    if (!Number.isFinite(session[key])) throw new SessionInputError(`会话 ${key} 必须是数字`);
  }
  if (!Array.isArray(session.messages)) throw new SessionInputError('会话 messages 必须是数组');

  const fileIds = new Set();
  for (const message of session.messages) {
    if (!isObject(message) || message.role !== 'user' || !Array.isArray(message.files)) continue;
    for (const file of message.files) {
      if (isObject(file) && validId(file.id)) fileIds.add(file.id);
    }
  }
  return [...fileIds];
}

const TOOL_LOG_KEEP = 1000;
const TOOL_LOG_CHARS = 2000;

// environment：本机环境与工具情况（装了什么、路径、哪个工具有什么脾气），设计 16 照 Hermes v0.23.6 分出来
export const MEMORY_KINDS = ['preference', 'fact', 'project', 'environment', 'other'];
const MAX_MEMORY_CHARS = 500;
// 记忆查重（2026-12-20 设计）：字面相近到这个程度就列给模型看；一次改写最多合并几条；改写快照留多少次
const MEMORY_NEAR = 0.2;
const MAX_REVISE_IDS = 5;
const MAX_MEMORY_REVISIONS = 200;
const MEMORY_SIMILARITY = 0.6;

function memoryBigrams(text) {
  const chars = Array.from(text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, ''));
  if (chars.length < 2) return new Set([chars.join('')]);
  return new Set(chars.slice(1).map((char, i) => chars[i] + char));
}

function similarity(left, right) {
  let common = 0;
  for (const pair of left) if (right.has(pair)) common += 1;
  return common / (left.size + right.size - common);
}

function checkMemoryText(text) {
  if (typeof text !== 'string') throw new SessionInputError('记忆内容必须是文字');
  const clean = text.trim();
  if (clean === '') throw new SessionInputError('记忆内容不能为空');
  if (clean.length > MAX_MEMORY_CHARS) {
    throw new SessionInputError(`一条记忆最多 ${MAX_MEMORY_CHARS} 字（现在 ${clean.length} 字）；拆成几条，一条一件事`);
  }
  return clean;
}

function checkMemoryKind(kind) {
  if (!MEMORY_KINDS.includes(kind)) {
    throw new SessionInputError(`类别只能是 ${MEMORY_KINDS.join(' / ')}`);
  }
}

function toMemory(row) {
  return {
    id: row.id,
    text: row.text,
    kind: row.kind,
    pinned: row.pinned === 1,
    createdBy: row.created_by,
    sourceSession: row.source_session,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function toSummary(row) {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * 搜索用的纯文本：用户提问 + 回答正文，所有分支都算。
 * 不收思考（会把模型自言自语也搜出来）、不收工具块；认不出的结构直接跳过。
 * 改了提取规则就把 SEARCH_INDEX_VERSION 加一，启动时会重建索引。
 */
export function searchText(session) {
  const parts = [];
  for (const message of Array.isArray(session?.messages) ? session.messages : []) {
    if (!isObject(message)) continue;
    if (message.role === 'user' && typeof message.content === 'string') {
      parts.push(message.content);
    } else if (message.role === 'assistant' && Array.isArray(message.blocks)) {
      for (const block of message.blocks) {
        // 回答中用户补充的话是用户说的，拒答轮也收；模型正文拒答时不收
        if (isObject(block) && block.type === 'x_user_note' && typeof block.text === 'string') {
          parts.push(block.text);
        } else if (isObject(block) && block.type === 'text' && typeof block.text === 'string' && !block.isTemplate &&
            message.stopReason !== 'refusal') {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join('\n');
}

const MAX_TERMS = 5;
const MAX_TERM_LENGTH = 100;
const SEARCH_LIMIT = 50;

const escapeLike = (term) => term.replace(/[\\%_]/g, (c) => `\\${c}`);

/** 第一个命中词前后各截一段，空白压成一个空格。 */
function makeSnippet(text, terms) {
  const lower = text.toLowerCase();
  let at = -1;
  let length = 0;
  for (const term of terms) {
    const index = lower.indexOf(term.toLowerCase());
    if (index !== -1 && (at === -1 || index < at)) {
      at = index;
      length = term.length;
    }
  }
  if (at === -1) return '';
  let start = Math.max(0, at - 20);
  let end = Math.min(text.length, at + length + 60);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end++;
  return (start > 0 ? '…' : '') +
    text.slice(start, end).replace(/\s+/g, ' ').trim() +
    (end < text.length ? '…' : '');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  body       TEXT NOT NULL
);
-- 列表也要能保护未打开的会话，标签随正文在同一事务中更新，列表不必读取所有消息。
CREATE TABLE IF NOT EXISTS session_tags (
  session_id TEXT PRIMARY KEY,
  etag       TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS clear_session_tag AFTER DELETE ON sessions BEGIN
  DELETE FROM session_tags WHERE session_id = OLD.id;
END;
-- 回退到不写版本标签的旧客户端后，不能把旧标签当成最新版本。
CREATE TRIGGER IF NOT EXISTS invalidate_session_tag AFTER UPDATE OF body ON sessions BEGIN
  DELETE FROM session_tags WHERE session_id = OLD.id;
END;
CREATE TABLE IF NOT EXISTS files (
  id   TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS session_files (
  session_id TEXT NOT NULL,
  file_id    TEXT NOT NULL,
  PRIMARY KEY (session_id, file_id)
);
CREATE INDEX IF NOT EXISTS session_files_file ON session_files (file_id);
CREATE TABLE IF NOT EXISTS sessions_staging (
  id   TEXT PRIMARY KEY,
  body TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS sessions_search USING fts5 (
  session_id UNINDEXED,
  title,
  body,
  tokenize = 'trigram'
);
CREATE TABLE IF NOT EXISTS files_staging (
  id   TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  data BLOB NOT NULL
);
-- 后端自己的设置（界面上改的工具开关等），值是 JSON
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- 语义检索的分块和向量（设计 07）：文字从会话派生，向量从文字派生，都可以重算。
-- model 记下算向量用的嵌入模型；和当前模型对不上的视为没算过。
CREATE TABLE IF NOT EXISTS chunks (
  id         INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  part       INTEGER NOT NULL,
  text       TEXT NOT NULL,
  hash       TEXT NOT NULL,
  model      TEXT,
  vector     BLOB
);
CREATE INDEX IF NOT EXISTS chunks_session ON chunks (session_id);
-- 记忆（设计 08）：text 是本体；hash / model / vector 和 chunks 一样是派生的。
-- 模型能新增，也能改写、合并自己记的非常驻记忆（2026-12-20 定）；用户的和常驻的只由用户改删
CREATE TABLE IF NOT EXISTS memories (
  id             TEXT PRIMARY KEY,
  text           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  created_by     TEXT NOT NULL,
  source_session TEXT,
  created_at     REAL NOT NULL,
  updated_at     REAL NOT NULL,
  hash           TEXT NOT NULL,
  model          TEXT,
  vector         BLOB
);
-- 模型改写记忆前的快照：撤销用。before 是改前那几条的完整行（JSON），written_hash 是这次写下的文字
CREATE TABLE IF NOT EXISTS memory_revisions (
  id           TEXT PRIMARY KEY,
  memory_id    TEXT NOT NULL,
  written_hash TEXT NOT NULL,
  before       TEXT NOT NULL,
  created_at   REAL NOT NULL
);
-- 工具调用日志（设计 05 第 5 步）：每次调用一行；kind = 'stop' 是工作台掐断工具循环的记录。只留最近 1000 行
CREATE TABLE IF NOT EXISTS tool_calls (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         REAL NOT NULL,
  session_id TEXT,
  kind       TEXT NOT NULL,
  name       TEXT NOT NULL,
  args       TEXT,
  is_error   INTEGER NOT NULL,
  elapsed_ms REAL,
  result     TEXT
);
-- 界面素材（自选壁纸等）：不属于任何会话，不参与"无人引用就清理"，导入历史时也不动
CREATE TABLE IF NOT EXISTS assets (
  name       TEXT PRIMARY KEY,
  mime       TEXT NOT NULL,
  data       BLOB NOT NULL,
  updated_at REAL NOT NULL
);
`;

export class SessionStore {
  /** @param {string} path 数据库文件路径；':memory:' 用于测试 */
  constructor(path) {
    const { DatabaseSync } = loadSqlite();
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL');
    // 每次提交都真正落盘：宁可慢一点，蓝屏 / 断电也只丢未提交的那次。
    this.db.exec('PRAGMA synchronous = FULL');
    this.db.exec('PRAGMA foreign_keys = OFF');
    this.db.exec(SCHEMA);
    this.#prepare();
    this.#ensureDerivedRows();
  }

  #prepare() {
    const p = (sql) => this.db.prepare(sql);
    this.sql = {
      list: p('SELECT id, title, created_at, updated_at FROM sessions ORDER BY updated_at DESC, id'),
      listVersions: p(`SELECT s.id, s.title, s.created_at, s.updated_at, t.etag FROM sessions s
                       LEFT JOIN session_tags t ON t.session_id = s.id ORDER BY s.updated_at DESC, s.id`),
      putTag: p('INSERT OR REPLACE INTO session_tags (session_id, etag) VALUES (?, ?)'),
      get: p('SELECT body FROM sessions WHERE id = ?'),
      upsert: p(`INSERT INTO sessions (id, title, created_at, updated_at, body) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET title = excluded.title, created_at = excluded.created_at,
                 updated_at = excluded.updated_at, body = excluded.body`),
      del: p('DELETE FROM sessions WHERE id = ?'),
      refs: p('SELECT file_id FROM session_files WHERE session_id = ?'),
      delRefs: p('DELETE FROM session_files WHERE session_id = ?'),
      addRef: p('INSERT OR IGNORE INTO session_files (session_id, file_id) VALUES (?, ?)'),
      refCount: p('SELECT COUNT(*) AS n FROM session_files WHERE file_id = ?'),
      putFile: p('INSERT OR REPLACE INTO files (id, mime, data) VALUES (?, ?, ?)'),
      getFile: p('SELECT mime, data FROM files WHERE id = ?'),
      delFile: p('DELETE FROM files WHERE id = ?'),
      addStagingSession: p('INSERT INTO sessions_staging (id, body) VALUES (?, ?)'),
      putStagingFile: p('INSERT OR REPLACE INTO files_staging (id, mime, data) VALUES (?, ?, ?)'),
      stagingSessions: p('SELECT id, body FROM sessions_staging ORDER BY rowid'),
      updateStagingSession: p('UPDATE sessions_staging SET body = ? WHERE id = ?'),
      delSearch: p('DELETE FROM sessions_search WHERE session_id = ?'),
      addSearch: p('INSERT INTO sessions_search (session_id, title, body) VALUES (?, ?, ?)'),
      putAsset: p('INSERT OR REPLACE INTO assets (name, mime, data, updated_at) VALUES (?, ?, ?, ?)'),
      getAsset: p('SELECT mime, data, updated_at FROM assets WHERE name = ?'),
      assetInfo: p('SELECT mime, length(data) AS size, updated_at FROM assets WHERE name = ?'),
      delAsset: p('DELETE FROM assets WHERE name = ?'),
      chunkKeys: p('SELECT message_id, part, hash FROM chunks WHERE session_id = ? ORDER BY id'),
      chunksOf: p('SELECT hash, model, vector FROM chunks WHERE session_id = ? AND vector IS NOT NULL'),
      delChunks: p('DELETE FROM chunks WHERE session_id = ?'),
      addChunk: p(`INSERT INTO chunks (session_id, message_id, part, text, hash, model, vector)
                   VALUES (?, ?, ?, ?, ?, ?, ?)`),
      pendingChunks: p('SELECT id, hash, text FROM chunks WHERE vector IS NULL OR model IS NOT ? ORDER BY id LIMIT ?'),
      putVector: p('UPDATE chunks SET model = ?, vector = ? WHERE id = ? AND hash = ?'),
      vectorKeys: p(`SELECT c.id, c.hash, c.session_id
                     FROM chunks c JOIN sessions s ON s.id = c.session_id
                     WHERE c.model = ? AND c.vector IS NOT NULL`),
      vectorOf: p('SELECT vector FROM chunks WHERE id = ? AND hash = ? AND model = ? AND vector IS NOT NULL'),
      chunkHit: p(`SELECT c.text, s.title, s.updated_at
                   FROM chunks c JOIN sessions s ON s.id = c.session_id WHERE c.id = ?`),
      chunkStats: p(`SELECT COUNT(*) AS total,
                     COALESCE(SUM(CASE WHEN model = ? AND vector IS NOT NULL THEN 1 ELSE 0 END), 0) AS done
                     FROM chunks`),
      memories: p(`SELECT id, text, kind, pinned, created_by, source_session, created_at, updated_at
                   FROM memories ORDER BY created_at, id`),
      memory: p(`SELECT id, text, kind, pinned, created_by, source_session, created_at, updated_at
                 FROM memories WHERE id = ?`),
      memoryTexts: p('SELECT id, text FROM memories ORDER BY created_at DESC, id'),
      memoryRow: p('SELECT * FROM memories WHERE id = ?'),
      addRevision: p('INSERT INTO memory_revisions (id, memory_id, written_hash, before, created_at) VALUES (?, ?, ?, ?, ?)'),
      revision: p('SELECT id, memory_id, written_hash, before FROM memory_revisions WHERE id = ?'),
      delRevision: p('DELETE FROM memory_revisions WHERE id = ?'),
      pruneRevisions: p(`DELETE FROM memory_revisions WHERE id NOT IN
                         (SELECT id FROM memory_revisions ORDER BY created_at DESC, id DESC LIMIT ?)`),
      addMemory: p(`INSERT INTO memories (id, text, kind, pinned, created_by, source_session, created_at, updated_at, hash)
                    VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`),
      delMemory: p('DELETE FROM memories WHERE id = ?'),
      pendingMemories: p('SELECT id, hash, text FROM memories WHERE vector IS NULL OR model IS NOT ? ORDER BY created_at LIMIT ?'),
      putMemoryVector: p('UPDATE memories SET model = ?, vector = ? WHERE id = ? AND hash = ?'),
      memoryVectors: p('SELECT id, vector FROM memories WHERE model = ? AND vector IS NOT NULL'),
      memoryStats: p(`SELECT COUNT(*) AS total,
                      COALESCE(SUM(CASE WHEN model = ? AND vector IS NOT NULL THEN 1 ELSE 0 END), 0) AS done
                      FROM memories`),
      addToolCall: p(`INSERT INTO tool_calls (at, session_id, kind, name, args, is_error, elapsed_ms, result)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      pruneToolCalls: p('DELETE FROM tool_calls WHERE id <= (SELECT MAX(id) FROM tool_calls) - ?'),
      recentToolCalls: p(`SELECT id, at, session_id, kind, name, args, is_error, elapsed_ms, result
                          FROM tool_calls ORDER BY id DESC LIMIT ?`),
      getSetting: p('SELECT value FROM settings WHERE key = ?'),
      putSetting: p('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    };
  }

  #transaction(run) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // 升级只补缺项。旧版索引和向量留到用户保存该会话时再按新规则刷新。
  // 不清除未引用的附件，它可能属于中断的上传，或正在另一窗口保存。
  #ensureDerivedRows() {
    this.#transaction(() => {
      const missing = this.db.prepare(`SELECT id, body FROM sessions
        WHERE NOT EXISTS (SELECT 1 FROM session_tags WHERE session_id = sessions.id)`);
      for (const row of missing.iterate()) this.sql.putTag.run(row.id, sessionTag(row.body));

      const unindexed = this.db.prepare(`SELECT id, title, body FROM sessions
        WHERE id NOT IN (SELECT session_id FROM sessions_search WHERE session_id IS NOT NULL)`);
      for (const row of unindexed.iterate()) {
        this.sql.addSearch.run(row.id, row.title, searchText(JSON.parse(row.body)));
      }
      if (!this.sql.getSetting.get('chunkVersion')) {
        for (const row of this.db.prepare('SELECT id, body FROM sessions').iterate()) {
          const seen = new Set(this.sql.chunkKeys.all(row.id).map(c => JSON.stringify([c.message_id, c.part])));
          for (const c of chunkSession(JSON.parse(row.body))) {
            if (!seen.has(JSON.stringify([c.messageId, c.part]))) {
              this.sql.addChunk.run(row.id, c.messageId, c.part, c.text, c.hash, null, null);
            }
          }
        }
        this.setSetting('chunkVersion', CHUNK_VERSION);
      }
    });
  }

  #writeChunks(session) {
    const chunks = chunkSession(session);
    const keys = this.sql.chunkKeys.all(session.id);
    // 快照、切换分支等没有改变已结束的回答时，保留行号和在途计算，避免来回读写向量。
    if (keys.length === chunks.length && keys.every((key, index) =>
      key.message_id === chunks[index].messageId && key.part === chunks[index].part &&
      key.hash === chunks[index].hash)) return;
    const kept = new Map();
    for (const row of this.sql.chunksOf.all(session.id)) {
      if (row.vector) kept.set(row.hash, row);
    }
    this.sql.delChunks.run(session.id);
    for (const chunk of chunks) {
      const previous = kept.get(chunk.hash);
      this.sql.addChunk.run(
        session.id, chunk.messageId, chunk.part, chunk.text, chunk.hash,
        previous?.model ?? null, previous?.vector ?? null
      );
    }
  }

  #writeSession(session, fileIds, body = JSON.stringify(session)) {
    const etag = sessionTag(body);
    this.sql.upsert.run(
      session.id,
      session.title,
      session.createdAt,
      session.updatedAt,
      body
    );
    this.sql.putTag.run(session.id, etag);
    this.sql.delRefs.run(session.id);
    for (const fileId of fileIds) this.sql.addRef.run(session.id, fileId);
    this.sql.delSearch.run(session.id);
    this.sql.addSearch.run(session.id, session.title, searchText(session));
    this.#writeChunks(session);
    return etag;
  }

  /**
   * 按空格拆成多个词，每个词都要在标题或正文里出现（不区分英文大小写）。
   * 用 LIKE 而不是 MATCH：trigram 的 MATCH 至少要 3 个字，「天气」这种两字词搜不到；
   * LIKE 在 3 字以上走索引，1–2 字退化为扫表，个人记录量下够快。
   * 返回按更新时间倒序的前 50 条：摘要 + 正文片段（只命中标题时为空）。
   */
  searchSessions(query) {
    if (typeof query !== 'string') throw new SessionInputError('搜索词必须是字符串');
    const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, MAX_TERMS);
    if (terms.length === 0) return [];
    if (terms.some((term) => term.length > MAX_TERM_LENGTH)) {
      throw new SessionInputError(`单个搜索词不能超过 ${MAX_TERM_LENGTH} 个字`);
    }
    const where = terms
      .map(() => "(f.title LIKE ? ESCAPE '\\' OR f.body LIKE ? ESCAPE '\\')")
      .join(' AND ');
    const params = terms.flatMap((term) => {
      const pattern = `%${escapeLike(term)}%`;
      return [pattern, pattern];
    });
    const rows = this.db.prepare(
      `SELECT s.id, s.title, s.created_at, s.updated_at, f.body AS text
       FROM sessions_search f JOIN sessions s ON s.id = f.session_id
       WHERE ${where}
       ORDER BY s.updated_at DESC, s.id
       LIMIT ${SEARCH_LIMIT}`
    ).all(...params);
    return rows.map((row) => ({ ...toSummary(row), snippet: makeSnippet(row.text, terms) }));
  }

  listSummaries(withVersions = false) {
    if (!withVersions) return this.sql.list.all().map(toSummary);
    return this.sql.listVersions.all().map((row) => ({
      ...toSummary(row),
      etag: row.etag ?? sessionTag(this.sql.get.get(row.id).body)
    }));
  }

  getSession(id) {
    requireId(id);
    const row = this.sql.get.get(id);
    return row ? JSON.parse(row.body) : undefined;
  }

  // 版本跟随内容，兼容旧数据库。校验和更新必须共用同一个写事务。
  #checkVersion(id, { ifMatch, ifNoneMatch }, nextBody) {
    if (!ifMatch && !ifNoneMatch) return;
    const row = this.sql.get.get(id);
    if (row && nextBody !== undefined && row.body === nextBody) return;
    if ((ifMatch && (!row || (ifMatch !== '*' && ifMatch !== sessionTag(row.body)))) ||
        (ifNoneMatch === '*' && row)) {
      throw new SessionInputError('其他窗口已更改或删除这段对话，本次操作未覆盖已有记录', 412);
    }
  }

  saveSession(session, conditions = {}) {
    const fileIds = checkSession(session);
    const body = JSON.stringify(session);
    return this.#transaction(() => {
      this.#checkVersion(session.id, conditions, body);
      const before = new Set(this.sql.refs.all(session.id).map((row) => row.file_id));
      const etag = this.#writeSession(session, fileIds, body);
      // 编辑后不再被引用的原件同样清理
      for (const fileId of before) {
        if (!fileIds.includes(fileId) && this.sql.refCount.get(fileId).n === 0) {
          this.sql.delFile.run(fileId);
        }
      }
      return etag;
    });
  }

  /** 只读取该会话、原子更新标题；会话不存在时什么也不做，返回 false。 */
  renameSession(id, title, conditions = {}) {
    requireId(id);
    if (typeof title !== 'string') throw new SessionInputError('标题必须是字符串');
    return this.#transaction(() => {
      this.#checkVersion(id, conditions);
      const row = this.sql.get.get(id);
      if (!row) return false;
      const session = JSON.parse(row.body);
      session.title = title;
      this.#writeSession(session, this.sql.refs.all(id).map((r) => r.file_id));
      return true;
    });
  }

  /** 删除会话，只清理已无会话引用的原件。 */
  deleteSession(id, conditions = {}) {
    requireId(id);
    this.#transaction(() => {
      this.#checkVersion(id, conditions);
      const fileIds = this.sql.refs.all(id).map((row) => row.file_id);
      this.sql.del.run(id);
      this.sql.delRefs.run(id);
      this.sql.delSearch.run(id);
      this.sql.delChunks.run(id);
      for (const fileId of fileIds) {
        if (this.sql.refCount.get(fileId).n === 0) this.sql.delFile.run(fileId);
      }
    });
  }

  saveFile(id, mime, data) {
    requireId(id, '文件 id ');
    this.sql.putFile.run(id, String(mime ?? ''), data);
  }

  loadFile(id) {
    requireId(id, '文件 id ');
    const row = this.sql.getFile.get(id);
    return row ? { mime: row.mime, data: Buffer.from(row.data) } : undefined;
  }

  // ---- 历史导入暂存：与前端 db.ts 原来的 IndexedDB 暂存语义一致 ----

  clearStaging() {
    this.#transaction(() => {
      this.db.exec('DELETE FROM sessions_staging');
      this.db.exec('DELETE FROM files_staging');
    });
  }

  addStagingSession(session) {
    checkSession(session);
    try {
      this.sql.addStagingSession.run(session.id, JSON.stringify(session));
    } catch (error) {
      if (/UNIQUE/i.test(error.message)) {
        throw new SessionInputError(`导入的会话 id 重复：${session.id}`, 409);
      }
      throw error;
    }
  }

  saveStagingFile(id, mime, data) {
    requireId(id, '文件 id ');
    this.sql.putStagingFile.run(id, String(mime ?? ''), data);
  }

  /** 图片位于会话 JSON 之后；全部读完后回填用户消息附件的具体 MIME。 */
  updateStagingFileTypes(types) {
    if (!isObject(types)) throw new SessionInputError('types 必须是 { 文件id: MIME } 对象');
    this.#transaction(() => {
      for (const row of this.sql.stagingSessions.all()) {
        const session = JSON.parse(row.body);
        let changed = false;
        for (const message of session.messages) {
          if (!isObject(message) || message.role !== 'user' || !Array.isArray(message.files)) continue;
          for (const file of message.files) {
            if (!isObject(file)) continue;
            const type = typeof types[file.id] === 'string' ? types[file.id] : '';
            if (file.mimeType !== type) {
              file.mimeType = type;
              changed = true;
            }
          }
        }
        if (changed) this.sql.updateStagingSession.run(JSON.stringify(session), row.id);
      }
    });
  }

  /** 一个事务内用暂存替换全部正式会话与原件并清空暂存；失败整体回滚。返回新列表。 */
  commitStaging(withVersions = false) {
    return this.#transaction(() => {
      this.db.exec('DELETE FROM sessions');
      this.db.exec('DELETE FROM session_files');
      this.db.exec('DELETE FROM sessions_search');
      this.db.exec('DELETE FROM chunks');
      this.db.exec('DELETE FROM files');
      for (const row of this.sql.stagingSessions.all()) {
        const session = JSON.parse(row.body);
        this.#writeSession(session, checkSession(session));
      }
      this.db.exec('INSERT INTO files (id, mime, data) SELECT id, mime, data FROM files_staging');
      this.db.exec('DELETE FROM sessions_staging');
      this.db.exec('DELETE FROM files_staging');
      return this.listSummaries(withVersions);
    });
  }

  // ---- 语义检索的向量（设计 07）----

  /** 还没用 model 算过向量的块，最多 limit 条：[{ id, hash, text }] */
  pendingChunks(model, limit) {
    return this.sql.pendingChunks.all(model, limit).map((row) => ({ id: row.id, hash: row.hash, text: row.text }));
  }

  /** 写回一块的向量；块在这期间被改写过（hash 对不上）就什么也不做，返回 false。 */
  putChunkVector(id, hash, model, vector) {
    return this.sql.putVector.run(model, vector, id, hash).changes > 0;
  }

  /** 用 model 算好向量的块，只有编号和指纹，不读向量：[{ id, hash, sessionId }] */
  chunkVectorKeys(model) {
    return this.sql.vectorKeys.all(model).map((row) => ({ id: row.id, hash: row.hash, sessionId: row.session_id }));
  }

  /** 一块的向量（Buffer）；块已被改写或删掉时返回 null */
  chunkVector(id, hash, model) {
    const row = this.sql.vectorOf.get(id, hash, model);
    return row ? Buffer.from(row.vector) : null;
  }

  /** 搜索命中的那块：{ text, title, updatedAt } */
  chunkHit(id) {
    const row = this.sql.chunkHit.get(id);
    return row ? { text: row.text, title: row.title, updatedAt: row.updated_at } : null;
  }

  chunkStats(model) {
    const row = this.sql.chunkStats.get(model);
    return { total: row.total, done: row.done };
  }

  // ---- 记忆（设计 08）----

  listMemories() {
    return this.sql.memories.all().map(toMemory);
  }

  getMemory(id) {
    requireId(id, '记忆 id ');
    const row = this.sql.memory.get(id);
    return row ? toMemory(row) : undefined;
  }

  /** 新增一条。createdBy：'model' 或 'user'。返回新记忆。 */
  addMemory({ text, kind, createdBy, sourceSession = null }) {
    const clean = checkMemoryText(text);
    checkMemoryKind(kind);
    if (createdBy !== 'model' && createdBy !== 'user') throw new SessionInputError('createdBy 只能是 model 或 user');
    const id = `mem_${randomBytes(6).toString('hex')}`;
    const now = Date.now();
    return this.#transaction(() => {
      if (createdBy === 'model') {
        const pairs = memoryBigrams(clean);
        let nearest;
        let best = 0;
        // 跨类别比：同一件事换个类别再记一遍也算重复
        for (const row of this.sql.memoryTexts.iterate()) {
          const score = similarity(pairs, memoryBigrams(row.text));
          if (score > best) {
            nearest = row;
            best = score;
          }
          if (best === 1) break;
        }
        if (best >= MEMORY_SIMILARITY) {
          const preview = Array.from(nearest.text).slice(0, 40).join('');
          throw new SessionInputError(`已有类似记忆 ${nearest.id}：${preview}`);
        }
      }
      this.sql.addMemory.run(id, clean, kind, createdBy, sourceSession ?? null, now, now, hashText(clean));
      return this.getMemory(id);
    });
  }

  /** 用户改记忆：只接受 text / kind / pinned。文字改了向量就作废、等补算。不存在返回 undefined。 */
  updateMemory(id, patch) {
    requireId(id, '记忆 id ');
    if (!isObject(patch)) throw new SessionInputError('请求体必须是对象');
    for (const key of Object.keys(patch)) {
      if (!['text', 'kind', 'pinned'].includes(key)) throw new SessionInputError(`不能改 ${key}`);
    }
    return this.#transaction(() => {
      const row = this.sql.memory.get(id);
      if (!row) return undefined;
      const sets = ['updated_at = ?'];
      const values = [Date.now()];
      if (Object.hasOwn(patch, 'text')) {
        const clean = checkMemoryText(patch.text);
        sets.push('text = ?', 'hash = ?', 'model = NULL', 'vector = NULL');
        values.push(clean, hashText(clean));
      }
      if (Object.hasOwn(patch, 'kind')) {
        checkMemoryKind(patch.kind);
        sets.push('kind = ?');
        values.push(patch.kind);
      }
      if (Object.hasOwn(patch, 'pinned')) {
        if (typeof patch.pinned !== 'boolean') throw new SessionInputError('pinned 必须是 true 或 false');
        sets.push('pinned = ?');
        values.push(patch.pinned ? 1 : 0);
      }
      this.db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
      return toMemory(this.sql.memory.get(id));
    });
  }

  deleteMemory(id) {
    requireId(id, '记忆 id ');
    return this.sql.delMemory.run(id).changes > 0;
  }

  /** 字面相近的记忆（不分类别），最像的在前：[{ memory, score }]。exclude 里的编号不算 */
  similarMemories(text, { limit = 3, min = MEMORY_NEAR, exclude = [] } = {}) {
    const pairs = memoryBigrams(String(text));
    const skip = new Set(exclude);
    const scored = [];
    for (const row of this.sql.memoryTexts.iterate()) {
      if (skip.has(row.id)) continue;
      const score = similarity(pairs, memoryBigrams(row.text));
      if (score >= min) scored.push({ id: row.id, score });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit)
      .map(({ id, score }) => ({ memory: this.getMemory(id), score }));
  }

  /**
   * 模型改写自己记的记忆：ids 第一条改成新文字和类别（编号、记下的时间不变），其余删掉。
   * 只认模型记的、非常驻的、存在的；1–5 条、不重复。改前存快照，返回 { memory, revisionId, before }。
   */
  reviseMemories({ ids, text, kind, sourceSession = null }) {
    if (!Array.isArray(ids) || ids.length === 0) throw new SessionInputError('replaces 至少要有一个记忆编号');
    if (ids.length > MAX_REVISE_IDS) throw new SessionInputError(`replaces 一次最多 ${MAX_REVISE_IDS} 条`);
    if (ids.some((id) => typeof id !== 'string')) throw new SessionInputError('replaces 里要放记忆编号');
    if (new Set(ids).size !== ids.length) throw new SessionInputError('replaces 里有重复的编号');
    const clean = checkMemoryText(text);
    checkMemoryKind(kind);
    return this.#transaction(() => {
      const rows = ids.map((id) => {
        const row = this.sql.memoryRow.get(id);
        if (!row) throw new SessionInputError(`没有这条记忆：${id}`);
        if (row.created_by !== 'model') throw new SessionInputError(`${id} 是用户加的，只有用户能改`);
        if (row.pinned) throw new SessionInputError(`${id} 是常驻记忆（用户确认过），只有用户能改`);
        return row;
      });
      const before = rows.map(({ model, vector, ...row }) => row);
      const [target] = ids;
      const now = Date.now();
      const hash = hashText(clean);
      this.db.prepare(`UPDATE memories SET text = ?, kind = ?, hash = ?, model = NULL, vector = NULL,
                       updated_at = ?, source_session = COALESCE(?, source_session) WHERE id = ?`)
        .run(clean, kind, hash, now, sourceSession, target);
      for (const id of ids.slice(1)) this.sql.delMemory.run(id);
      const revisionId = `rev_${randomBytes(6).toString('hex')}`;
      this.sql.addRevision.run(revisionId, target, hash, JSON.stringify(before), now);
      this.sql.pruneRevisions.run(MAX_MEMORY_REVISIONS);
      return { memory: this.getMemory(target), revisionId, before: before.map(toMemory) };
    });
  }

  /**
   * 撤销一次改写：'ok' 已恢复；'none' 没有这次改写（或撤销过）；
   * 'changed' 之后那条又被改过或删了、合并掉的编号被占了：都不动，免得覆盖用户的改动。
   */
  undoMemoryRevision(revisionId) {
    if (typeof revisionId !== 'string' || !revisionId) return 'none';
    return this.#transaction(() => {
      const revision = this.sql.revision.get(revisionId);
      if (!revision) return 'none';
      const current = this.sql.memoryRow.get(revision.memory_id);
      const before = JSON.parse(revision.before);
      if (!current || current.hash !== revision.written_hash) return 'changed';
      if (before.slice(1).some((row) => this.sql.memoryRow.get(row.id))) return 'changed';
      const [target, ...merged] = before;
      this.db.prepare(`UPDATE memories SET text = ?, kind = ?, hash = ?, model = NULL, vector = NULL,
                       updated_at = ?, source_session = ? WHERE id = ?`)
        .run(target.text, target.kind, target.hash, Date.now(), target.source_session, target.id);
      for (const row of merged) {
        this.db.prepare(`INSERT INTO memories (id, text, kind, pinned, created_by, source_session, created_at, updated_at, hash)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(row.id, row.text, row.kind, row.pinned, row.created_by, row.source_session, row.created_at, row.updated_at, row.hash);
      }
      this.sql.delRevision.run(revisionId);
      return 'ok';
    });
  }

  /** 字面检索：每个词都要出现（不区分英文大小写），按时间倒序，最多 50 条。 */
  searchMemories(query) {
    if (typeof query !== 'string') throw new SessionInputError('搜索词必须是字符串');
    const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, MAX_TERMS);
    if (terms.length === 0) return [];
    const where = terms.map(() => "text LIKE ? ESCAPE '\\'").join(' AND ');
    return this.db.prepare(
      `SELECT id, text, kind, pinned, created_by, source_session, created_at, updated_at
       FROM memories WHERE ${where} ORDER BY created_at DESC LIMIT ${SEARCH_LIMIT}`
    ).all(...terms.map((term) => `%${escapeLike(term)}%`)).map(toMemory);
  }

  pendingMemories(model, limit) {
    return this.sql.pendingMemories.all(model, limit).map((row) => ({ id: row.id, hash: row.hash, text: row.text }));
  }

  putMemoryVector(id, hash, model, vector) {
    return this.sql.putMemoryVector.run(model, vector, id, hash).changes > 0;
  }

  /** [{ id, vector(Buffer) }] */
  memoryVectors(model) {
    return this.sql.memoryVectors.all(model).map((row) => ({ id: row.id, vector: Buffer.from(row.vector) }));
  }

  memoryStats(model) {
    const row = this.sql.memoryStats.get(model);
    return { total: row.total, done: row.done };
  }

  // ---- 工具调用日志（设计 05 第 5 步）----

  /** kind：'call' 工具调用，'stop' 工具循环停止，'hook' 插件钩子，'auto-approved' 会话自动审批。 */
  logToolCall({ kind = 'call', name, args = null, isError = false, elapsedMs = null, result = '', sessionId = null }) {
    const text = String(result ?? '');
    this.sql.addToolCall.run(
      Date.now(), sessionId, kind, String(name), args === null ? null : JSON.stringify(args),
      isError ? 1 : 0, elapsedMs, text.length > TOOL_LOG_CHARS ? `${text.slice(0, TOOL_LOG_CHARS)}…[日志截断]` : text
    );
    this.sql.pruneToolCalls.run(TOOL_LOG_KEEP);
  }

  /** 最近的记录，新的在前。 */
  recentToolCalls(limit = 100) {
    return this.sql.recentToolCalls.all(Math.min(Math.max(1, limit), 500)).map((row) => {
      let args = row.args;
      try {
        args = row.args === null ? null : JSON.parse(row.args);
      } catch {
        // 原样返回
      }
      return {
        id: row.id,
        at: row.at,
        sessionId: row.session_id,
        kind: row.kind,
        name: row.name,
        args,
        isError: row.is_error === 1,
        elapsedMs: row.elapsed_ms,
        result: row.result
      };
    });
  }

  // ---- 后端设置 ----

  /** 读一项设置；没有或内容损坏时返回 undefined。 */
  getSetting(key) {
    const row = this.sql.getSetting.get(key);
    if (!row) return undefined;
    try {
      return JSON.parse(row.value);
    } catch {
      return undefined;
    }
  }

  setSetting(key, value) {
    this.sql.putSetting.run(key, JSON.stringify(value));
  }

  // ---- 界面素材（目前只有自选壁纸）----

  saveAsset(name, mime, data, updatedAt = Date.now()) {
    this.sql.putAsset.run(name, String(mime ?? ''), data, updatedAt);
    return updatedAt;
  }

  loadAsset(name) {
    const row = this.sql.getAsset.get(name);
    return row ? { mime: row.mime, data: Buffer.from(row.data), updatedAt: row.updated_at } : undefined;
  }

  /** 只要元信息，不读图片本体 */
  assetInfo(name) {
    const row = this.sql.assetInfo.get(name);
    return row ? { mime: row.mime, size: row.size, updatedAt: row.updated_at } : undefined;
  }

  deleteAsset(name) {
    this.sql.delAsset.run(name);
  }

  close() {
    this.db.close();
  }
}
