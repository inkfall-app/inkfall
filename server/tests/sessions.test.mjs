import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore, SessionInputError, searchText } from '../sessions/store.mjs';
import { handleSessionApi, isSessionPath, MAX_FILE_BYTES } from '../sessions/routes.mjs';

const storeUrl = new URL('../sessions/store.mjs', import.meta.url);

function session(id, { title = `会话 ${id}`, updatedAt = 1, files = [] } = {}) {
  return {
    id,
    title,
    createdAt: 1,
    updatedAt,
    messages: [
      { id: 'm1', role: 'user', content: '你好', files: files.map((f) => ({ id: f, name: `${f}.png`, size: 1, isImage: true, mimeType: '', serverId: null })), createdAt: 1 },
      { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '在' }], createdAt: 2, status: 'done' }
    ]
  };
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-sessions-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('增删改查与列表按更新时间排序', () => {
  const store = new SessionStore(':memory:');
  store.saveSession(session('a', { updatedAt: 10 }));
  store.saveSession(session('b', { updatedAt: 20 }));
  assert.deepEqual(store.listSummaries().map((s) => s.id), ['b', 'a']);
  assert.deepEqual(store.listSummaries()[0], { id: 'b', title: '会话 b', createdAt: 1, updatedAt: 20 });

  const changed = session('a', { updatedAt: 30 });
  changed.messages.push({ id: 'm3', role: 'user', content: '再来', files: [], createdAt: 3 });
  store.saveSession(changed);
  assert.deepEqual(store.getSession('a'), changed, '会话 JSON 原样往返');
  assert.equal(store.listSummaries()[0].id, 'a');

  assert.equal(store.renameSession('a', '新标题'), true);
  assert.equal(store.getSession('a').title, '新标题');
  assert.equal(store.listSummaries()[0].title, '新标题');
  assert.equal(store.renameSession('nope', 'x'), false);

  store.deleteSession('a');
  assert.equal(store.getSession('a'), undefined);
  assert.deepEqual(store.listSummaries().map((s) => s.id), ['b']);
  store.close();
});

test('会话外壳校验', () => {
  const store = new SessionStore(':memory:');
  assert.throws(() => store.saveSession(null), SessionInputError);
  assert.throws(() => store.saveSession({ ...session('a'), id: '' }), SessionInputError);
  assert.throws(() => store.saveSession({ ...session('a'), id: 'x\u0000' }), SessionInputError);
  assert.throws(() => store.saveSession({ ...session('a'), id: 'x'.repeat(257) }), SessionInputError);
  assert.throws(() => store.saveSession({ ...session('a'), messages: 'no' }), SessionInputError);
  assert.throws(() => store.saveSession({ ...session('a'), updatedAt: 'no' }), SessionInputError);
  store.close();
});

test('删除会话只删无人引用的原件；编辑后不再引用的原件也删', () => {
  const store = new SessionStore(':memory:');
  store.saveFile('f1', 'image/png', Buffer.from([1]));
  store.saveFile('f2', 'image/png', Buffer.from([2]));
  store.saveFile('f3', 'image/png', Buffer.from([3]));
  store.saveSession(session('a', { files: ['f1', 'f2'] }));
  store.saveSession(session('b', { files: ['f2', 'f3'] }));

  store.deleteSession('a');
  assert.equal(store.loadFile('f1'), undefined, 'f1 只被 a 引用');
  assert.deepEqual(store.loadFile('f2'), { mime: 'image/png', data: Buffer.from([2]) }, 'f2 仍被 b 引用');

  store.saveSession(session('b', { files: ['f2'] }));
  assert.equal(store.loadFile('f3'), undefined, 'b 不再引用 f3');
  assert.ok(store.loadFile('f2'));
  store.close();
});

test('跨窗口保存期间重启，保留尚未关联的原件', () => {
  const { dir, cleanup } = tempDir();
  try {
    const path = join(dir, 'w.db');
    let store = new SessionStore(path);
    store.saveFile('kept', 'image/png', Buffer.from([1]));
    store.saveFile('orphan', 'image/png', Buffer.from([2]));
    store.saveSession(session('a', { files: ['kept'] }));
    store.close();
    store = new SessionStore(path);
    assert.ok(store.loadFile('kept'));
    assert.deepEqual(store.loadFile('orphan').data, Buffer.from([2]));
    store.close();
  } finally {
    cleanup();
  }
});

test('导入：暂存 → 回填 MIME → 一次替换', () => {
  const store = new SessionStore(':memory:');
  store.saveFile('old', 'image/png', Buffer.from([9]));
  store.saveSession(session('old', { files: ['old'] }));

  store.clearStaging();
  store.addStagingSession(session('n1', { updatedAt: 5, files: ['img'] }));
  store.addStagingSession(session('n2', { updatedAt: 6 }));
  assert.throws(() => store.addStagingSession(session('n2')), (e) => e.statusCode === 409);
  store.saveStagingFile('img', 'image/jpeg', Buffer.from([7]));
  store.updateStagingFileTypes({ img: 'image/jpeg' });

  assert.ok(store.getSession('old'), '提交前正式数据不变');
  const summaries = store.commitStaging();
  assert.deepEqual(summaries.map((s) => s.id), ['n2', 'n1']);
  assert.equal(store.getSession('old'), undefined);
  assert.equal(store.loadFile('old'), undefined);
  assert.equal(store.getSession('n1').messages[0].files[0].mimeType, 'image/jpeg');
  assert.deepEqual(store.loadFile('img'), { mime: 'image/jpeg', data: Buffer.from([7]) });

  // 暂存已清空：再提交一次等于清空全部历史
  assert.deepEqual(store.commitStaging(), []);
  store.close();
});

test('导入提交中途出错整体回滚，正式数据不变', () => {
  const store = new SessionStore(':memory:');
  store.saveSession(session('keep'));
  store.clearStaging();
  store.addStagingSession(session('n1'));
  // 直接写坏一条暂存，模拟提交时解析失败
  store.db.prepare('INSERT INTO sessions_staging (id, body) VALUES (?, ?)').run('bad', '{not json');
  assert.throws(() => store.commitStaging());
  assert.deepEqual(store.listSummaries().map((s) => s.id), ['keep']);
  store.close();
});

test('写入中被强制杀进程，重开后数据完整（写之前或写之后）', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const path = join(dir, 'w.db');
    const seed = new SessionStore(path);
    seed.saveSession(session('stable', { title: '稳定' }));
    seed.close();

    // 子进程不停覆盖写同一条大会话；父进程在写的过程中 SIGKILL
    const script = `
      const { SessionStore } = await import(${JSON.stringify(storeUrl.href)});
      const store = new SessionStore(${JSON.stringify(path)});
      const big = 'x'.repeat(200000);
      process.stdout.write('ready\\n');
      for (let i = 0; ; i++) {
        store.saveSession({ id: 'busy', title: 't' + i, createdAt: 1, updatedAt: i,
          messages: [{ id: 'm', role: 'user', content: big + i, files: [], createdAt: 1 }] });
      }`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit']
    });
    await new Promise((resolve) => child.stdout.once('data', resolve));
    await new Promise((resolve) => setTimeout(resolve, 300));
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));

    const store = new SessionStore(path);
    assert.equal(store.getSession('stable').title, '稳定');
    const busy = store.getSession('busy');
    if (busy) {
      // 标题与正文来自同一次提交
      assert.equal(busy.title, 't' + busy.updatedAt);
      assert.ok(busy.messages[0].content.endsWith(String(busy.updatedAt)));
    }
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    store.close();
  } finally {
    cleanup();
  }
});

// ---- 搜索 ----

function chat(id, question, answer, { updatedAt = 1, title = `会话 ${id}`, thinking = '' } = {}) {
  return {
    id, title, createdAt: 1, updatedAt,
    messages: [
      { id: 'u', role: 'user', content: question, files: [], createdAt: 1 },
      { id: 'a', role: 'assistant', parentId: 'u', createdAt: 2, model: null, prefix: true, status: 'done',
        blocks: [
          ...(thinking ? [{ type: 'thinking', thinking }] : []),
          { type: 'text', text: answer },
          { type: 'text', text: '模板提示', isTemplate: true }
        ] }
    ]
  };
}

const ids = (results) => results.map((r) => r.id);

test('searchText 只收提问和回答正文，不收思考和模板', () => {
  const text = searchText(chat('a', '问题', '回答', { thinking: '内心独白' }));
  assert.equal(text, '问题\n回答');
  assert.equal(searchText({ messages: [null, 1, { role: 'assistant', blocks: 'x' }] }), '');
});

test('searchText 收回答中用户补充的话，拒答轮也收（那是用户说的）', () => {
  const note = { type: 'x_user_note', id: 'n1', text: '改查鹈鹕目录', createdAt: 0 };
  const done = { role: 'assistant', blocks: [{ type: 'text', text: '前' }, note, { type: 'text', text: '后' }] };
  assert.equal(searchText({ messages: [{ role: 'user', content: '问' }, done] }), '问\n前\n改查鹈鹕目录\n后');
  const refused = { role: 'assistant', stopReason: 'refusal', blocks: [note] };
  assert.equal(searchText({ messages: [{ role: 'user', content: '问' }, refused] }), '问\n改查鹈鹕目录');
});

test('搜索：两字中文、单字、英文大小写、多词同时命中、按更新时间倒序', () => {
  const store = new SessionStore(':memory:');
  store.saveSession(chat('a', '今天天气怎么样', '晴天，适合出门', { updatedAt: 1 }));
  store.saveSession(chat('b', '写一个 Python 脚本', '好的，下面是代码', { updatedAt: 3 }));
  store.saveSession(chat('c', '天气和 python 有关吗', '没有关系', { updatedAt: 2, title: '杂问' }));

  assert.deepEqual(ids(store.searchSessions('天气')), ['c', 'a'], '两字词也能搜到');
  assert.deepEqual(ids(store.searchSessions('晴')), ['a'], '单字');
  assert.deepEqual(ids(store.searchSessions('PYTHON')), ['b', 'c'], '英文不分大小写');
  assert.deepEqual(ids(store.searchSessions('天气 python')), ['c'], '多个词都要命中');
  assert.deepEqual(ids(store.searchSessions('杂问')), ['c'], '标题也搜');
  assert.deepEqual(store.searchSessions('   '), []);
  assert.deepEqual(store.searchSessions('不存在的词'), []);
  assert.throws(() => store.searchSessions('x'.repeat(101)), SessionInputError);

  const [hit] = store.searchSessions('适合');
  assert.deepEqual(hit, { id: 'a', title: '会话 a', createdAt: 1, updatedAt: 1, snippet: '今天天气怎么样 晴天，适合出门' });
  store.close();
});

test('搜索：不搜思考；% _ 按字面匹配；片段截断', () => {
  const store = new SessionStore(':memory:');
  store.saveSession(chat('a', '进度 100% 了', '变量 my_var', { thinking: '秘密想法' }));
  store.saveSession(chat('b', '进度 1000 了', '变量 myXvar'));
  store.saveSession(chat('long', 'x'.repeat(100) + '关键词' + 'y'.repeat(100), '答'));
  assert.deepEqual(ids(store.searchSessions('秘密')), []);
  assert.deepEqual(ids(store.searchSessions('100%')), ['a']);
  assert.deepEqual(ids(store.searchSessions('my_var')), ['a']);
  const snippet = store.searchSessions('关键词')[0].snippet;
  assert.ok(snippet.startsWith('…') && snippet.endsWith('…') && snippet.includes('关键词'), snippet);
  assert.ok(snippet.length < 100);
  store.close();
});

test('搜索索引跟着改名、覆盖写、删除、导入替换走', () => {
  const store = new SessionStore(':memory:');
  store.saveSession(chat('a', '苹果', '香蕉'));
  store.renameSession('a', '水果清单');
  assert.deepEqual(ids(store.searchSessions('水果')), ['a']);
  assert.deepEqual(ids(store.searchSessions('香蕉')), ['a'], '改名不丢正文索引');
  store.saveSession(chat('a', '橘子', '葡萄', { title: '水果清单' }));
  assert.deepEqual(ids(store.searchSessions('苹果')), []);
  assert.deepEqual(ids(store.searchSessions('葡萄')), ['a']);
  store.deleteSession('a');
  assert.deepEqual(ids(store.searchSessions('葡萄')), []);

  store.saveSession(chat('old', '旧的', '旧的'));
  store.clearStaging();
  store.addStagingSession(chat('new', '新的', '新的'));
  store.commitStaging();
  assert.deepEqual(ids(store.searchSessions('旧的')), []);
  assert.deepEqual(ids(store.searchSessions('新的')), ['new']);
  store.close();
});

test('老库（没有搜索索引）打开时自动补建', () => {
  const { dir, cleanup } = tempDir();
  try {
    const path = join(dir, 'w.db');
    let store = new SessionStore(path);
    store.saveSession(chat('a', '补建索引', '好'));
    // 模拟上一版的库：清空索引、版本号归零
    store.db.exec('DELETE FROM sessions_search');
    store.db.exec('PRAGMA user_version = 0');
    assert.deepEqual(store.searchSessions('补建'), []);
    store.close();
    store = new SessionStore(path);
    assert.deepEqual(ids(store.searchSessions('补建')), ['a']);
    store.close();
  } finally {
    cleanup();
  }
});

// ---- HTTP 接口 ----

async function withServer(run) {
  const store = new SessionStore(':memory:');
  const server = http.createServer((req, res) => {
    const path = req.url.split('?', 1)[0];
    if (isSessionPath(path)) void handleSessionApi(req, res, path, store);
    else { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base, store);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
  }
}

const json = (value) => ({
  body: JSON.stringify(value),
  headers: { 'content-type': 'application/json' }
});

test('isSessionPath 只认会话存储前缀', () => {
  assert.ok(isSessionPath('/api/sessions'));
  assert.ok(isSessionPath('/api/sessions/abc'));
  assert.ok(isSessionPath('/api/files/x'));
  assert.ok(isSessionPath('/api/staging/commit'));
  assert.ok(!isSessionPath('/api/sessionsx'));
  assert.ok(isSessionPath('/api/search'));
  assert.ok(isSessionPath('/api/wallpaper'));
  assert.ok(isSessionPath('/api/wallpaper/info'));
  assert.ok(!isSessionPath('/api/status'));
});

test('HTTP：会话增删改查', async () => {
  await withServer(async (base) => {
    let r = await fetch(`${base}/api/sessions`);
    assert.deepEqual(await r.json(), []);

    const id = 'a/b c';
    const url = `${base}/api/sessions/${encodeURIComponent(id)}`;
    r = await fetch(url, { method: 'PUT', ...json(session(id)) });
    assert.equal(r.status, 204);
    r = await fetch(url);
    assert.deepEqual(await r.json(), session(id));

    r = await fetch(url, { method: 'PATCH', ...json({ title: '改名' }) });
    assert.equal(r.status, 204);
    assert.equal((await (await fetch(`${base}/api/sessions`)).json())[0].title, '改名');

    r = await fetch(`${base}/api/sessions/nope`, { method: 'PATCH', ...json({ title: 'x' }) });
    assert.equal(r.status, 404);

    r = await fetch(`${base}/api/sessions/other`, { method: 'PUT', ...json(session(id)) });
    assert.equal(r.status, 400, '路径 id 与会话 id 不一致');
    r = await fetch(`${base}/api/sessions/x`, { method: 'PUT', body: '{bad', headers: {} });
    assert.equal(r.status, 400);

    r = await fetch(url, { method: 'DELETE' });
    assert.equal(r.status, 204);
    assert.equal((await fetch(url)).status, 404);
    assert.equal((await fetch(`${base}/api/sessions`, { method: 'POST' })).status, 405);
  });
});

test('HTTP：附件原件往返；超限 413', async () => {
  await withServer(async (base) => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
    let r = await fetch(`${base}/api/files/f1`, {
      method: 'PUT', body: bytes, headers: { 'content-type': 'image/png' }
    });
    assert.equal(r.status, 204);
    await fetch(`${base}/api/sessions/s`, { method: 'PUT', ...json(session('s', { files: ['f1'] })) });
    r = await fetch(`${base}/api/files/f1`);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
    assert.equal((await fetch(`${base}/api/files/none`)).status, 404);

    r = await fetch(`${base}/api/files/big`, {
      method: 'PUT', body: Buffer.alloc(MAX_FILE_BYTES + 1), headers: { 'content-type': 'image/png' }
    }).catch(() => null);
    // 服务端可能在读完前关闭连接，fetch 报错也算拒绝
    if (r) assert.equal(r.status, 413);
    assert.equal((await fetch(`${base}/api/files/big`)).status, 404);
  });
});

test('HTTP：搜索', async () => {
  await withServer(async (base, store) => {
    store.saveSession(chat('a', '今天天气', '晴'));
    let r = await fetch(`${base}/api/search?q=${encodeURIComponent('天气')}`);
    assert.equal(r.status, 200);
    assert.deepEqual(ids(await r.json()), ['a']);
    r = await fetch(`${base}/api/search`);
    assert.deepEqual(await r.json(), []);
    assert.equal((await fetch(`${base}/api/search`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${base}/api/search?q=${'x'.repeat(101)}`)).status, 400);
  });
});

test('HTTP：自选壁纸上传、读取、替换、删除；不受清理和导入影响', async () => {
  await withServer(async (base, store) => {
    assert.equal((await fetch(`${base}/api/wallpaper`)).status, 404);
    assert.deepEqual(await (await fetch(`${base}/api/wallpaper/info`)).json(), { wallpaper: null });

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    let r = await fetch(`${base}/api/wallpaper`, { method: 'PUT', body: png, headers: { 'content-type': 'image/png' } });
    assert.equal(r.status, 200);
    const first = (await r.json()).wallpaper;
    assert.equal(first.mime, 'image/png');
    assert.equal(first.size, 7);
    assert.ok(first.updatedAt > 0);

    r = await fetch(`${base}/api/wallpaper?v=${first.updatedAt}`);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.match(r.headers.get('cache-control'), /immutable/);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
    assert.deepEqual((await (await fetch(`${base}/api/wallpaper/info`)).json()).wallpaper, first);

    // 类型不对、空文件
    assert.equal((await fetch(`${base}/api/wallpaper`, { method: 'PUT', body: '<svg/>', headers: { 'content-type': 'image/svg+xml' } })).status, 415);
    assert.equal((await fetch(`${base}/api/wallpaper`, { method: 'PUT', body: 'x', headers: { 'content-type': 'text/html' } })).status, 415);
    assert.equal((await fetch(`${base}/api/wallpaper`, { method: 'PUT', body: Buffer.alloc(0), headers: { 'content-type': 'image/png' } })).status, 400);
    assert.deepEqual(Buffer.from(await (await fetch(`${base}/api/wallpaper`)).arrayBuffer()), png, '失败的上传不影响已有壁纸');

    // 清空全部历史（导入空归档）后壁纸还在
    store.clearStaging();
    store.commitStaging();
    assert.equal((await fetch(`${base}/api/wallpaper`)).status, 200);

    // 替换
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 9]);
    r = await fetch(`${base}/api/wallpaper`, { method: 'PUT', body: jpg, headers: { 'content-type': 'image/jpeg; charset=binary' } });
    assert.equal((await r.json()).wallpaper.mime, 'image/jpeg');
    assert.deepEqual(Buffer.from(await (await fetch(`${base}/api/wallpaper`)).arrayBuffer()), jpg);

    assert.equal((await fetch(`${base}/api/wallpaper`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(`${base}/api/wallpaper`)).status, 404);
    assert.equal((await fetch(`${base}/api/wallpaper`, { method: 'POST' })).status, 405);
  });
});

test('重启保留壁纸与尚未关联的附件', () => {
  const { dir, cleanup } = tempDir();
  try {
    const path = join(dir, 'w.db');
    let store = new SessionStore(path);
    store.saveAsset('wallpaper', 'image/png', Buffer.from([1, 2, 3]));
    store.saveFile('orphan', 'image/png', Buffer.from([9]));
    store.close();
    store = new SessionStore(path);
    assert.deepEqual(store.loadAsset('wallpaper').data, Buffer.from([1, 2, 3]));
    assert.deepEqual(store.loadFile('orphan').data, Buffer.from([9]));
    store.close();
  } finally {
    cleanup();
  }
});

test('HTTP：导入暂存流程', async () => {
  await withServer(async (base) => {
    await fetch(`${base}/api/sessions/old`, { method: 'PUT', ...json(session('old')) });
    assert.equal((await fetch(`${base}/api/staging`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(`${base}/api/staging/sessions`, { method: 'POST', ...json(session('n', { files: ['i'] })) })).status, 204);
    assert.equal((await fetch(`${base}/api/staging/sessions`, { method: 'POST', ...json(session('n')) })).status, 409);
    assert.equal((await fetch(`${base}/api/staging/files/i`, { method: 'PUT', body: Buffer.from([1]), headers: { 'content-type': 'image/gif' } })).status, 204);
    assert.equal((await fetch(`${base}/api/staging/file-types`, { method: 'POST', ...json({ i: 'image/gif' }) })).status, 204);
    const r = await fetch(`${base}/api/staging/commit`, { method: 'POST' });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).map((s) => s.id), ['n']);
    assert.equal((await fetch(`${base}/api/sessions/old`)).status, 404);
    assert.equal((await (await fetch(`${base}/api/sessions/n`)).json()).messages[0].files[0].mimeType, 'image/gif');
    assert.equal((await fetch(`${base}/api/files/i`)).headers.get('content-type'), 'image/gif');
  });
});


test('升级只增加标签，旧索引、版本、附件和既有分块保持原值；旧端保存后标签失效', () => {
  const { dir, cleanup } = tempDir();
  const path = join(dir, 'legacy.db');
  let store = new SessionStore(path);
  try {
    const value = chat('a', '原始标题', '原始回答');
    store.saveSession(value);
    store.db.exec(`DROP TRIGGER clear_session_tag;
      DROP TRIGGER invalidate_session_tag;
      DROP TABLE session_tags;
      PRAGMA user_version = 1;
      UPDATE sessions_search SET body = '既有索引';
      UPDATE chunks SET id = id + 100, text = '既有分块';
      UPDATE settings SET value = '1' WHERE key = 'chunkVersion'`);
    const snapshot = () => ['sessions', 'sessions_search', 'chunks', 'settings'].map(name =>
      store.db.prepare('SELECT rowid, * FROM ' + name).all());
    const before = snapshot();
    assert.ok(before[2].length > 0);
    store.close();
    store = new SessionStore(path);
    assert.deepEqual(snapshot(), before);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
    const [version] = store.listSummaries(true);
    assert.ok(version.etag);
    store.db.prepare('UPDATE sessions SET body = ? WHERE id = ?').run(
      JSON.stringify({ ...value, title: '旧端修改' }), value.id);
    assert.notEqual(store.listSummaries(true)[0].etag, version.etag);
    assert.throws(() => store.saveSession(value, { ifMatch: version.etag }), { statusCode: 412 });
  } finally {
    store.close();
    cleanup();
  }
});
