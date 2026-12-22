import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// 语义检索（设计 07）：调嵌入服务算向量、后台补算、按余弦找相近的对话。
// 向量一律归一化后以 float32 小端存，余弦 = 点积。

const BATCH = 16;
const PAUSE_MS = 200;
const MIN_SCORE = 0.40;
const TIMEOUT_MS = 60_000;

/** 嵌入模型的标识：模型文件名。换了文件就视为换了模型，向量重算。 */
export function embedModelId(config) {
  return basename(config.embed.model);
}

export function normalize(values) {
  const vector = Float32Array.from(values);
  let sum = 0;
  for (const value of vector) sum += value * value;
  const length = Math.sqrt(sum);
  if (!Number.isFinite(length) || length === 0) throw new Error('嵌入服务返回了全零或非法的向量');
  for (let i = 0; i < vector.length; i++) vector[i] /= length;
  return vector;
}

export function toBlob(vector) {
  const buffer = Buffer.alloc(vector.length * 4);
  vector.forEach((value, i) => buffer.writeFloatLE(value, i * 4));
  return buffer;
}

export function fromBlob(buffer) {
  const vector = new Float32Array(buffer.length / 4);
  for (let i = 0; i < vector.length; i++) vector[i] = buffer.readFloatLE(i * 4);
  return vector;
}

export function dot(a, b) {
  if (a.length !== b.length) return -1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/** 调 llama-server 的 OpenAI 兼容嵌入端点，返回归一化的向量，顺序和 texts 一致。 */
export function createEmbedClient({ host, port, apiKey = '' }, fetchImpl = fetch) {
  return async function embed(texts, signal) {
    const response = await fetchImpl(`http://${host}:${port}/v1/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify({ input: texts }),
      signal: signal ?? AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`嵌入服务返回 ${response.status}${detail ? `：${detail}` : ''}`);
    }
    const body = await response.json();
    const items = Array.isArray(body?.data) ? body.data : [];
    if (items.length !== texts.length) throw new Error(`嵌入服务返回了 ${items.length} 个向量，应为 ${texts.length} 个`);
    const vectors = new Array(texts.length);
    items.forEach((item, position) => {
      const index = Number.isInteger(item?.index) ? item.index : position;
      if (!Array.isArray(item?.embedding)) throw new Error('嵌入服务返回的格式不对');
      vectors[index] = normalize(item.embedding);
    });
    return vectors;
  };
}

/**
 * 后台补算 + 检索。manager 只用来看嵌入服务在不在跑（state === 'running'）。
 * embed(texts) => Promise<Float32Array[]>；测试里换成假的。
 */
export class SemanticIndex {
  constructor({ store, manager, embed, model, pauseMs = PAUSE_MS, batch = BATCH, minScore = MIN_SCORE }) {
    this.store = store;
    this.manager = manager;
    this.embed = embed;
    this.model = model;
    this.pauseMs = pauseMs;
    this.batch = batch;
    this.minScore = minScore;
    this.running = null;
    this.lastError = null;
    // 解码好的向量：块 id → { hash, vector }。1 万块 1024 维约 40 MB
    this.vectors = new Map();
  }

  get available() {
    return this.manager.state === 'running';
  }

  status() {
    const chunks = this.store.chunkStats(this.model);
    const memories = this.store.memoryStats(this.model);
    return {
      total: chunks.total,
      done: chunks.done,
      memories,
      indexing: this.running !== null,
      lastError: this.lastError
    };
  }

  /** 有没算的块且服务在跑就开始补算；已经在算就不重复开。返回本轮补算的 Promise（测试用）。 */
  kick() {
    if (this.running || !this.available) return this.running;
    this.running = this.#drain().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async #drain() {
    // 先算记忆（条数少、模型马上可能要搜），再算聊天记录的块
    const sources = [
      { pending: (n) => this.store.pendingMemories(this.model, n), put: (item, blob) => this.store.putMemoryVector(item.id, item.hash, this.model, blob) },
      { pending: (n) => this.store.pendingChunks(this.model, n), put: (item, blob) => this.store.putChunkVector(item.id, item.hash, this.model, blob) }
    ];
    while (this.available) {
      const source = sources.find((candidate) => candidate.pending(1).length > 0);
      if (!source) return;
      const pending = source.pending(this.batch);
      let vectors;
      try {
        vectors = await this.embed(pending.map((item) => item.text));
      } catch (error) {
        // 出错就停下，等下次保存对话或重新启动服务时再试；不在这里反复重试
        this.lastError = error.message;
        return;
      }
      this.lastError = null;
      pending.forEach((item, i) => source.put(item, toBlob(vectors[i])));
      if (this.pauseMs > 0) await delay(this.pauseMs);
    }
  }

  /**
   * 按意思找相近的记忆。返回 { ok, note, items: [{ id, score }] }，从高到低。
   * 刚记下、向量还没算的那几条只能靠字面检索找到，note 里说明。
   */
  async searchMemories(query, { limit = 10 } = {}) {
    if (!this.available) return { ok: false, note: '语义检索没开（嵌入模型没在运行）', items: [] };
    const { total, done } = this.store.memoryStats(this.model);
    let queryVector;
    try {
      [queryVector] = await this.embed([query]);
    } catch (error) {
      return { ok: false, note: `语义检索出错：${error.message}`, items: [] };
    }
    const items = this.store.memoryVectors(this.model)
      .map((row) => ({ id: row.id, score: dot(queryVector, fromBlob(row.vector)) }))
      .filter((item) => item.score >= this.minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    const missing = total - done;
    return { ok: true, note: missing > 0 ? `还有 ${missing} 条记忆没算完向量，这部分只按字面匹配` : '', items };
  }

  /** 全部块的向量。只从库里读新增或改过的，已删的顺手丢掉，所以不用在各个写入点通知失效。 */
  #chunkVectors() {
    const next = new Map();
    const out = [];
    for (const { id, hash, sessionId } of this.store.chunkVectorKeys(this.model)) {
      let entry = this.vectors.get(id);
      if (!entry || entry.hash !== hash) {
        const blob = this.store.chunkVector(id, hash, this.model);
        if (!blob) continue;
        entry = { hash, vector: fromBlob(blob) };
      }
      next.set(id, entry);
      out.push({ id, sessionId, vector: entry.vector });
    }
    this.vectors = next;
    return out;
  }

  /**
   * 按意思找相近的对话：每个对话取最相近那块的分数，从高到低，最多 limit 个。
   * 返回 { ok, note, sessions: [{ id, title, updatedAt, score, snippet }] }；不能用时 ok 为 false，note 说明原因。
   */
  async search(query, { excludeId = null, limit = 20 } = {}) {
    if (!this.available) return { ok: false, note: '语义检索没开（嵌入模型没在运行）', sessions: [] };
    const { total, done } = this.store.chunkStats(this.model);
    let queryVector;
    try {
      [queryVector] = await this.embed([query]);
    } catch (error) {
      return { ok: false, note: `语义检索出错：${error.message}`, sessions: [] };
    }
    const best = new Map();
    for (const { id, sessionId, vector } of this.#chunkVectors()) {
      if (sessionId === excludeId) continue;
      const score = dot(queryVector, vector);
      if (score < this.minScore) continue;
      const current = best.get(sessionId);
      if (!current || score > current.score) best.set(sessionId, { chunk: id, sessionId, score });
    }
    const sessions = [...best.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ chunk, sessionId, score }) => {
        const { text, title, updatedAt } = this.store.chunkHit(chunk);
        return { id: sessionId, title, updatedAt, score, snippet: snippetOf(text) };
      });
    const missing = total - done;
    return {
      ok: true,
      note: missing > 0 ? `还有 ${missing} 块没算完向量，这部分只按字面匹配` : '',
      sessions
    };
  }
}

/** 向量命中那块的片段：去掉第一行的「对话：…」前缀，空白压成一个空格，截 80 字。 */
function snippetOf(text) {
  const body = text.split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim();
  return body.length > 80 ? `${body.slice(0, 80)}…` : body;
}

/** 倒数排名融合（RRF）：只看排名，不比两路的分数。lists 里每项要有 id。 */
export function reciprocalRankFusion(lists, k = 60) {
  const scores = new Map();
  for (const list of lists) {
    list.forEach((item, rank) => {
      const entry = scores.get(item.id) ?? { score: 0, item };
      entry.score += 1 / (k + rank + 1);
      scores.set(item.id, entry);
    });
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).map((entry) => entry.item);
}
