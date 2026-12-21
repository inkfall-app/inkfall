import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { SessionStore } from '../sessions/store.mjs';
import { handleSessionApi } from '../sessions/routes.mjs';
import { chunkSession, splitText } from '../sessions/chunks.mjs';

const example = (title, text = '明天继续') => ({
  id: 's', title, createdAt: 100, updatedAt: 200,
  messages: [
    { id: 'q', role: 'user', content: '计划', files: [] },
    { id: 'a', role: 'assistant', parentId: 'q', blocks: [{ type: 'text', text }] }
  ]
});

async function send(store, method, body, headers = {}) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  Object.assign(req, { url: '/api/sessions/s', method, headers, complete: true });
  const res = {
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(bytes) { this.body = bytes ? JSON.parse(bytes) : undefined; }
  };
  await handleSessionApi(req, res, req.url, store);
  return res;
}

test('标题再长也不挤掉正文，原始标题与全文索引保留', (t) => {
  const db = new SessionStore(':memory:');
  t.after(() => db.close());
  const title = '字'.repeat(239) + '📚'.repeat(2500) + '标题末尾';
  const data = example(title, '🌧'.repeat(3500) + '正文末尾');
  const chunks = chunkSession(data);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(({ text }) => text.length <= 2000 && text.isWellFormed()));
  assert.ok(chunks.at(-1).text.includes('正文末尾'));
  db.saveSession(data);
  assert.equal(db.getSession('s').title, title);
  assert.equal(db.searchSessions('标题末尾 正文末尾').length, 1);
});

test('流式快照能全文搜索，不重复读写已有向量，结束后才提交新回答', (t) => {
  const db = new SessionStore(':memory:');
  t.after(() => db.close());
  const data = example('日程');
  db.saveSession(data);
  const [first] = db.pendingChunks('sample', 10);
  db.db.exec("CREATE TEMP TRIGGER guard_chunks BEFORE DELETE ON chunks BEGIN SELECT RAISE(ABORT, 'unexpected rewrite'); END");
  const answer = { id: 'a2', role: 'assistant', parentId: 'q', status: 'pending', blocks: [] };
  data.messages.push(answer);
  db.saveSession(data);
  answer.status = 'streaming';
  answer.blocks = [{ type: 'text', text: '未完成正文' }];
  db.saveSession(data);
  assert.equal(db.searchSessions('未完成正文').length, 1);
  assert.deepEqual(db.pendingChunks('sample', 10), [first]);
  db.db.exec('DROP TRIGGER guard_chunks');
  answer.status = 'done';
  db.saveSession(data);
  assert.equal(db.pendingChunks('sample', 10).length, 2);
  answer.stopReason = 'refusal';
  db.saveSession(data);
  assert.equal(db.searchSessions('未完成正文').length, 0);
  assert.equal(db.pendingChunks('sample', 10).length, 1);
});

test('非法分块长度立即拒绝，代理对完整，时间戳越界可处理', () => {
  for (const n of [0, -1, 0.5, Infinity, NaN]) assert.throws(() => splitText('a', n), RangeError);
  for (const n of [1, 2, 3, 4, 8, 17]) {
    const text = '知🌧行📔'.repeat(30);
    const pieces = splitText(text, n);
    assert.equal(pieces.join(''), text);
    assert.ok(pieces.every(str => str.isWellFormed() && str.length <= Math.max(n, 2)));
  }
  assert.ok(chunkSession({ ...example('日期'), updatedAt: 1e20 }).length);
});

test('正文片段不从表情中间截断', (t) => {
  const db = new SessionStore(':memory:');
  t.after(() => db.close());
  db.saveSession(example('片段', '📔' + '甲'.repeat(19) + '关键词' + '乙'.repeat(59) + '🌧'));
  const [{ snippet }] = db.searchSessions('关键词');
  assert.ok(snippet.isWellFormed());
  assert.match(snippet, /📔.*关键词.*🌧/u);
});

test('列表版本按需返回，随改名、删除和整库替换更新', (t) => {
  const db = new SessionStore(':memory:');
  t.after(() => db.close());
  const etag = db.saveSession(example('标题'));
  assert.equal(Object.hasOwn(db.listSummaries()[0], 'etag'), false);
  assert.equal(db.listSummaries(true)[0].etag, etag);
  db.renameSession('s', '新标题');
  const renamed = db.listSummaries(true)[0].etag;
  assert.notEqual(renamed, etag);
  db.addStagingSession(example('从备份恢复'));
  const imported = db.commitStaging(true);
  assert.notEqual(imported[0].etag, renamed);
  assert.deepEqual(db.listSummaries(true), imported);
  db.deleteSession('s', { ifMatch: imported[0].etag });
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM session_tags').get().n, 0);
});

test('两个窗口的旧快照不能覆盖、改名或删除新版本，丢失回执后重试相同内容安全', async (t) => {
  const db = new SessionStore(':memory:');
  t.after(() => db.close());
  const v1 = example('第一版');
  const v2 = example('第二版');
  const creation = await send(db, 'PUT', v1, { 'if-none-match': '*' });
  assert.equal(creation.status, 204);
  const old = (await send(db, 'GET')).headers.etag;
  assert.ok(old && old === creation.headers.etag);
  const head = await send(db, 'PUT', v2, { 'if-match': old });
  assert.equal(head.status, 204);
  assert.notEqual(head.headers.etag, old);
  assert.equal((await send(db, 'PUT', v2, { 'if-match': old })).status, 204);
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    assert.equal((await send(db, method, v1, { 'if-match': old })).status, 412);
  }
  assert.equal((await send(db, 'PUT', v1, { 'if-none-match': '*' })).status, 412);
  assert.deepEqual(db.getSession('s'), v2);
  assert.equal(db.searchSessions('第二版').length, 1);
  const renamed = await send(db, 'PATCH', { title: '改名' }, { 'if-match': head.headers.etag });
  assert.equal(renamed.status, 204);
  assert.equal((await send(db, 'GET')).headers.etag, renamed.headers.etag);
  assert.equal((await send(db, 'DELETE', null, { 'if-match': renamed.headers.etag })).status, 204);
  assert.equal((await send(db, 'PUT', v2, { 'if-match': head.headers.etag })).status, 412);
  assert.equal((await send(db, 'GET')).status, 404);
  assert.equal((await send(db, 'PUT', v1)).status, 204);
});
