import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../sessions/store.mjs';
import { CHUNK_VERSION, chunkSession, splitText } from '../sessions/chunks.mjs';
import {
  SemanticIndex, createEmbedClient, reciprocalRankFusion, normalize, toBlob, fromBlob, dot
} from '../semantic.mjs';
import { buildToolset, executeTool } from '../tools/registry.mjs';

// 假的嵌入：同义的词落在同一个维度上，用来模拟"按意思能搜到"，不需要真模型
const CONCEPTS = [['鹈鹕', 'pelican'], ['显存', 'vram'], ['天气', 'weather'], ['会话', 'session']];
function fakeVector(text) {
  const lower = text.toLowerCase();
  const values = CONCEPTS.map((words) => words.reduce((n, word) => n + lower.split(word).length - 1, 0));
  values.push(0.05); // 兜底维度，避免全零
  return normalize(values);
}
function fakeEmbed(calls = []) {
  return async (texts) => {
    calls.push(texts.length);
    return texts.map(fakeVector);
  };
}
const running = { state: 'running' };

function session(id, title, turns, updatedAt = Date.UTC(2026, 10, 17)) {
  const messages = [];
  turns.forEach(([question, answer, extra = {}], i) => {
    messages.push({ id: `${id}-u${i}`, role: 'user', content: question, files: [], createdAt: updatedAt, parentId: i === 0 ? null : `${id}-a${i - 1}` });
    messages.push({
      id: `${id}-a${i}`, role: 'assistant', createdAt: updatedAt, parentId: `${id}-u${i}`,
      blocks: [
        { type: 'thinking', thinking: '思考里写了鹈鹕也不算' },
        { type: 'text', text: answer },
        ...(extra.blocks ?? [])
      ]
    });
  });
  return { id, title, createdAt: updatedAt, updatedAt, messages };
}

test('分块：一问一答一块，带标题和日期前缀；不收思考、工具块、模板答复', () => {
  const s = session('s1', '画画', [
    ['画一只鹈鹕骑自行车', '好的，这是鹈鹕', { blocks: [{ type: 'tool_use', name: 'x', input: { q: 'pelican' } }, { type: 'text', text: '模板', isTemplate: true }] }],
    ['再画一只', '又画了一只']
  ]);
  const chunks = chunkSession(s);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].text, '对话：画画（2026-11-17）\n用户：画一只鹈鹕骑自行车\n回答：好的，这是鹈鹕');
  assert.equal(chunks[0].messageId, 's1-a0');
  assert.doesNotMatch(chunks.map((c) => c.text).join(''), /思考里|pelican|模板/);
  assert.equal(chunks[1].text, '对话：画画（2026-11-17）\n用户：再画一只\n回答：又画了一只');
});

test('分块：回答中用户补充的话算用户说的；拒答轮也留下提问和补充', () => {
  const note = { type: 'x_user_note', id: 'n1', text: '只看 A 目录', createdAt: 0 };
  const s = session('s9', '目录', [['列目录', '看完了', { blocks: [note] }]]);
  assert.match(chunkSession(s)[0].text, /用户：列目录\n用户补充：只看 A 目录\n回答：/);
  s.messages[1].stopReason = 'refusal';
  s.messages[1].blocks = [note];
  const refused = chunkSession(s);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].text, '对话：目录（2026-11-17）\n用户：列目录\n用户补充：只看 A 目录');
});

test('分块：太长按段落切开，每段都带前缀、都不超过上限', () => {
  const long = Array.from({ length: 30 }, (_, i) => `第 ${i} 段：${'字'.repeat(150)}`).join('\n\n');
  const chunks = chunkSession(session('s2', '长文', [['写长文', long]]));
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.text.startsWith('对话：长文（2026-11-17）\n'));
    assert.ok(chunk.text.length <= 2000, `块长 ${chunk.text.length}`);
  }
  assert.deepEqual(chunks.map((c) => c.part), chunks.map((_, i) => i));
  // 没有段落的超长文字硬切
  assert.ok(splitText('字'.repeat(4500), 2000).every((piece) => piece.length <= 2000));
});

test('存储：保存时分块；文字没变的块保留向量，改了的、改了标题的要重算；删除一并删块', () => {
  const store = new SessionStore(':memory:');
  const s = session('s1', '画画', [['画鹈鹕', '好的'], ['再画', '又画了']]);
  store.saveSession(s);
  assert.deepEqual(store.chunkStats('m1'), { total: 2, done: 0 });
  for (const chunk of store.pendingChunks('m1', 10)) {
    assert.equal(store.putChunkVector(chunk.id, chunk.hash, 'm1', toBlob(fakeVector(chunk.text))), true);
  }
  assert.deepEqual(store.chunkStats('m1'), { total: 2, done: 2 });

  // 只改第二个回答：第一块的向量留着
  s.messages[3].blocks[1].text = '改过的回答';
  store.saveSession(s);
  assert.deepEqual(store.chunkStats('m1'), { total: 2, done: 1 });
  assert.match(store.pendingChunks('m1', 10)[0].text, /改过的回答/);

  // 换了嵌入模型：全部视为没算
  assert.deepEqual(store.chunkStats('m2'), { total: 2, done: 0 });

  // 块在算的过程中被改写：写回时哈希对不上，什么也不做
  const [stale] = store.pendingChunks('m1', 10);
  s.messages[3].blocks[1].text = '又改了一次';
  store.saveSession(s);
  assert.equal(store.putChunkVector(stale.id, stale.hash, 'm1', toBlob(fakeVector('x'))), false);

  // 改标题：前缀变了，都要重算
  store.renameSession('s1', '新标题');
  assert.deepEqual(store.chunkStats('m1'), { total: 2, done: 0 });

  store.deleteSession('s1');
  assert.deepEqual(store.chunkStats('m1'), { total: 0, done: 0 });
  store.close();
});

test('后台补算：服务在跑才算，分批；算完能按意思搜到，排除当前对话', async () => {
  const store = new SessionStore(':memory:');
  store.saveSession(session('old', '画画', [['画一只鹈鹕骑自行车', '好的']], Date.UTC(2026, 10, 16)));
  store.saveSession(session('vram', '显卡', [['显存不够怎么办', '换小模型']], Date.UTC(2026, 10, 15)));
  store.saveSession(session('now', '当前', [['搜搜 pelican', '我来搜']], Date.UTC(2026, 10, 17)));
  const manager = { state: 'stopped' };
  const calls = [];
  const index = new SemanticIndex({ store, manager, embed: fakeEmbed(calls), model: 'fake', pauseMs: 0, batch: 2 });

  assert.equal(index.kick(), null, '服务没在跑不算');
  assert.deepEqual((await index.search('pelican')).ok, false);

  manager.state = 'running';
  await index.kick();
  assert.deepEqual(calls, [2, 1], '分两批');
  assert.deepEqual(index.status(), { total: 3, done: 3, memories: { total: 0, done: 0 }, indexing: false, lastError: null });

  const found = await index.search('pelican', { excludeId: 'now' });
  assert.equal(found.ok, true);
  assert.deepEqual(found.sessions.map((s) => s.id), ['old'], '中文写的鹈鹕能被英文搜到；当前对话和不相关的被排除');
  assert.equal(found.sessions[0].snippet, '用户：画一只鹈鹕骑自行车 回答：好的');
  assert.equal((await index.search('VRAM')).sessions[0].id, 'vram');
  store.close();
});

test('后台补算：嵌入服务出错就停下，记下原因，不反复重试', async () => {
  const store = new SessionStore(':memory:');
  store.saveSession(session('a', '标题', [['问', '答']]));
  let attempts = 0;
  const index = new SemanticIndex({
    store, manager: running, model: 'fake', pauseMs: 0,
    embed: async () => {
      attempts++;
      throw new Error('嵌入服务返回 500');
    }
  });
  await index.kick();
  assert.equal(attempts, 1);
  assert.equal(index.status().lastError, '嵌入服务返回 500');
  assert.equal(index.status().done, 0);
  store.close();
});

test('search_sessions：语义检索开着时字面和语义按排名合并；没开时照旧并说明', async () => {
  const store = new SessionStore(':memory:');
  store.saveSession(session('old', '画画', [['画一只鹈鹕骑自行车', '好的']], Date.UTC(2026, 10, 16)));
  store.saveSession(session('wiki', '维基', [['读 pelican 的维基', '有 8 种']], Date.UTC(2026, 10, 15)));
  store.saveSession(session('now', '当前', [['聊过鹈鹕没有', '我来搜']], Date.UTC(2026, 10, 17)));
  const config = { tools: { workspace: '', filesOnRemote: false, web: false, archiveResults: true } };
  const profile = { capabilities: { tools: true }, thinking: {} };

  const manager = { state: 'running' };
  const semantic = new SemanticIndex({ store, manager, embed: fakeEmbed(), model: 'fake', pauseMs: 0 });
  await semantic.kick();
  const toolset = buildToolset({ config, store, route: 'direct', profile, sessionId: 'now', semantic });

  // 单个英文词：字面只能找到 wiki，语义还能找到只写了中文的 old
  const mixed = (await executeTool(toolset, 'search_sessions', JSON.stringify({ query: 'pelican' }))).content;
  assert.match(mixed, /^- 维基（2026-11-15）\n {2}…?读 pelican 的维基/);
  assert.match(mixed, /\n- 画画（2026-11-16）\n {2}用户：画一只鹈鹕骑自行车 回答：好的\n/);
  assert.match(mixed, /\[按字面和按意思混合检索，越靠前越相关\]$/);
  assert.doesNotMatch(mixed, /当前/);

  manager.state = 'stopped';
  const literal = (await executeTool(toolset, 'search_sessions', JSON.stringify({ query: 'pelican' }))).content;
  assert.match(literal, /^- 维基/);
  assert.doesNotMatch(literal, /画画/);
  assert.match(literal, /\n\[语义检索没开（嵌入模型没在运行），只按字面匹配\]$/);

  // 不传 semantic（旧调用方式）：和以前一字不差
  const plain = buildToolset({ config, store, route: 'direct', profile, sessionId: 'now' });
  assert.doesNotMatch((await executeTool(plain, 'search_sessions', JSON.stringify({ query: 'pelican' }))).content, /语义/);
  store.close();
});

test('RRF：只看排名；两路都靠前的排最前；同一项保留第一路的内容', () => {
  const merged = reciprocalRankFusion([
    [{ id: 'a', from: 'literal' }, { id: 'b', from: 'literal' }],
    [{ id: 'b', from: 'semantic' }, { id: 'c', from: 'semantic' }]
  ]);
  assert.deepEqual(merged.map((item) => item.id), ['b', 'a', 'c']);
  assert.equal(merged[0].from, 'literal');
});

test('向量工具函数：归一化、存取、点积', () => {
  const v = normalize([3, 4]);
  assert.ok(Math.abs(v[0] - 0.6) < 1e-6 && Math.abs(v[1] - 0.8) < 1e-6);
  assert.deepEqual(Array.from(fromBlob(toBlob(v))), Array.from(v));
  assert.ok(Math.abs(dot(v, v) - 1) < 1e-6);
  assert.equal(dot(v, normalize([1, 2, 3])), -1, '维度不同不比');
  assert.throws(() => normalize([0, 0]), /全零/);
});

test('嵌入客户端：按 index 对回顺序、归一化；出错时带上状态码', async () => {
  const seen = [];
  const embed = createEmbedClient({ host: '127.0.0.1', port: 8094 }, async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [3, 0] }] }), { status: 200 });
  });
  const vectors = await embed(['甲', '乙']);
  assert.deepEqual(seen, [{ url: 'http://127.0.0.1:8094/v1/embeddings', body: { input: ['甲', '乙'] } }]);
  assert.deepEqual(vectors.map((v) => Array.from(v)), [[1, 0], [0, 1]]);

  const failing = createEmbedClient({ host: '127.0.0.1', port: 8094 }, async () => new Response('boom', { status: 500 }));
  await assert.rejects(failing(['x']), /嵌入服务返回 500：boom/);
  const short = createEmbedClient({ host: '127.0.0.1', port: 8094 }, async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
  await assert.rejects(short(['x']), /返回了 0 个向量，应为 1 个/);
});

test('旧库升级：重新打开时给已有会话补上分块，已算好的向量保留', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-chunks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'workbench.db');

  const first = new SessionStore(path);
  first.saveSession(session('a', '标题', [['问一', '答一'], ['问二', '答二']]));
  const [chunk] = first.pendingChunks('m', 1);
  first.putChunkVector(chunk.id, chunk.hash, 'm', toBlob(fakeVector(chunk.text)));
  // 模拟升级前的库：分块版本没记下（第二块也删掉，看能不能补回来）
  first.db.exec(`DELETE FROM chunks WHERE id != ${chunk.id}`);
  first.db.exec("DELETE FROM settings WHERE key = 'chunkVersion'");
  first.close();

  const reopened = new SessionStore(path);
  assert.deepEqual(reopened.chunkStats('m'), { total: 2, done: 1 });
  assert.equal(reopened.getSetting('chunkVersion'), CHUNK_VERSION);
  reopened.close();
});

test('向量缓存：第二次搜索不再读向量；改过的块重读，删掉的对话搜不到', async () => {
  const store = new SessionStore(':memory:');
  const index = new SemanticIndex({ store, manager: running, embed: fakeEmbed(), model: 'm', pauseMs: 0 });
  store.saveSession(session('s1', '画画', [['画一只鹈鹕', '好']]));
  store.saveSession(session('s2', '硬件', [['显存多大', '8G']]));
  await index.kick();
  let reads = 0;
  const read = store.chunkVector.bind(store);
  store.chunkVector = (...args) => { reads += 1; return read(...args); };
  const ids = async (query) => (await index.search(query)).sessions.map((item) => item.id);
  assert.deepEqual(await ids('pelican'), ['s1']);
  assert.equal(reads, 2);
  assert.deepEqual(await ids('vram'), ['s2']);
  assert.equal(reads, 2);

  store.saveSession(session('s1', '画画', [['明天天气怎么样', '晴']], Date.UTC(2026, 10, 18)));
  await index.kick();
  assert.deepEqual(await ids('pelican'), []);
  assert.deepEqual(await ids('weather'), ['s1']);
  assert.equal(reads, 3);

  store.deleteSession('s1');
  assert.deepEqual(await ids('weather'), []);
  assert.equal(index.vectors.size, 1);
  store.close?.();
});
