import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionStore } from '../sessions/store.mjs';
import { SemanticIndex, normalize } from '../semantic.mjs';
import { buildToolset, executeTool } from '../tools/registry.mjs';

// 记忆查重与改写（out/inkfall-frontend/2026-12-20-记忆查重-design.md）
const config = { tools: { workspace: '', filesOnRemote: false, web: false, archiveResults: true, memoryOnRemote: false } };
const profile = { capabilities: { tools: true }, thinking: {} };
const tools = (store, extra = {}) => buildToolset({ config, store, route: 'direct', profile, sessionId: 's1', ...extra });
const remember = (toolset, args) => executeTool(toolset, 'remember', JSON.stringify(args));

test('写前查重：跨类别列出相近的几条，标明谁记的，不写；声明 distinct 才写', async (t) => {
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  const mine = store.addMemory({ text: '用户自己搭了一个叫工作台的 agent 壳，日常助手叫小墨', kind: 'fact', createdBy: 'model' });
  const theirs = store.addMemory({ text: '用户的 agent 工作台是自己搭的', kind: 'project', createdBy: 'user' });
  const text = '用户自己做了工作台这个 agent 环境，记忆和工具都是自己搭的';
  const blocked = await remember(tools(store), { text, kind: 'environment' });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.memoryId, undefined);
  assert.ok(blocked.content.includes(`[${mine.id}]`) && blocked.content.includes('你记的'));
  assert.ok(blocked.content.includes(`[${theirs.id}]`) && blocked.content.includes('用户加的'));
  assert.match(blocked.content, /replaces/);
  assert.match(blocked.content, /distinct/);
  assert.equal(store.listMemories().length, 2);

  const written = await remember(tools(store), { text, kind: 'environment', distinct: true });
  assert.equal(written.isError, false);
  assert.match(written.memoryId, /^mem_/);
  assert.equal(store.listMemories().length, 3);
});

test('几乎一字不差的跨类别也直接拒，带 distinct 也不行', async (t) => {
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  store.addMemory({ text: '本机 Python 装在 D 盘 tools 目录，版本为 3.11', kind: 'environment', createdBy: 'model' });
  const again = await remember(tools(store), { text: '本机 Python 装在 D 盘 tools 目录，版本是 3.11。', kind: 'project', distinct: true });
  assert.equal(again.isError, true);
  assert.match(again.content, /已有类似记忆/);
  assert.equal(store.listMemories().length, 1);
});

test('语义开着时，换说法的重复也能查出来', async (t) => {
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  const embed = async (texts) => texts.map((s) => normalize([/显卡|gpu|4060/i.test(s) ? 1 : 0, 0.05]));
  const old = store.addMemory({ text: '用户的显卡是 RTX 4060 Laptop', kind: 'fact', createdBy: 'model' });
  const semantic = new SemanticIndex({ store, manager: { state: 'running' }, embed, model: 'fake', pauseMs: 0 });
  await semantic.kick();
  const res = await remember(tools(store, { semantic }), { text: 'GPU 型号：笔记本 4060', kind: 'environment' });
  assert.equal(res.isError, true);
  assert.ok(res.content.includes(`[${old.id}]`));
});

test('replaces：改写自己记的那条（编号不变），多条合并成一条；返回改写编号', async (t) => {
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  const a = store.addMemory({ text: '工作区的安装包是元气骑士 v8.6.0', kind: 'fact', createdBy: 'model' });
  const b = store.addMemory({ text: '更正：那套安装包不是元气骑士', kind: 'fact', createdBy: 'model' });
  const res = await remember(tools(store), { text: '工作区那套 base.apk 安装包是另一款游戏（2026-12-18 更正，不是元气骑士）', kind: 'project', replaces: [a.id, b.id] });
  assert.equal(res.isError, false, res.content);
  assert.match(res.memoryRevisionId, /^rev_/);
  assert.equal(res.memoryId, undefined, '改写不走「撤销新记」那条路');
  assert.match(res.content, /改写/);
  assert.ok(res.content.includes('元气骑士 v8.6.0'), '结果里给出改前的文字');
  const list = store.listMemories();
  assert.deepEqual(list.map((m) => m.id), [a.id]);
  assert.equal(list[0].kind, 'project');
  assert.match(list[0].text, /另一款游戏/);
  assert.equal(list[0].createdAt, a.createdAt);
});

test('replaces 只能改模型自己记的、非常驻的、存在的；数量和重复编号也要对', async (t) => {
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  const user = store.addMemory({ text: '用户手动加的一条', kind: 'fact', createdBy: 'user' });
  const pinned = store.addMemory({ text: '模型记的但已设为常驻', kind: 'fact', createdBy: 'model' });
  store.updateMemory(pinned.id, { pinned: true });
  const mine = store.addMemory({ text: '模型自己记的一条', kind: 'fact', createdBy: 'model' });
  const before = JSON.stringify(store.listMemories());
  const cases = [
    [[user.id], /用户加的/],
    [[pinned.id], /常驻/],
    [['mem_000000000000'], /没有这条记忆/],
    [[mine.id, mine.id], /重复/],
    [Array.from({ length: 6 }, () => mine.id), /最多 5/],
    [[], /至少/]
  ];
  for (const [replaces, reason] of cases) {
    const res = await remember(tools(store), { text: '新的说法', kind: 'fact', replaces });
    assert.equal(res.isError, true, JSON.stringify(replaces));
    assert.match(res.content, reason);
  }
  assert.equal(JSON.stringify(store.listMemories()), before, '失败时什么都不改');
});

test('撤销改写：恢复文字、类别，合并掉的按原编号原时间放回；之后被用户改过就拒绝', async (t) => {
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  const a = store.addMemory({ text: '第一种说法', kind: 'fact', createdBy: 'model', sourceSession: 'x' });
  const b = store.addMemory({ text: '第二种说法', kind: 'environment', createdBy: 'model' });
  const before = store.listMemories();
  const { revisionId } = store.reviseMemories({ ids: [a.id, b.id], text: '合并后的说法', kind: 'project', sourceSession: 's1' });
  assert.equal(store.undoMemoryRevision(revisionId), 'ok');
  assert.deepEqual(store.listMemories().map(({ updatedAt, ...m }) => m), before.map(({ updatedAt, ...m }) => m));
  assert.equal(store.undoMemoryRevision(revisionId), 'none', '撤销过了就没有了');
  assert.equal(store.undoMemoryRevision('rev_nope'), 'none');

  const again = store.reviseMemories({ ids: [a.id], text: '又改了一次', kind: 'fact', sourceSession: 's1' });
  store.updateMemory(a.id, { text: '用户自己改过' });
  assert.equal(store.undoMemoryRevision(again.revisionId), 'changed');
  assert.equal(store.getMemory(a.id).text, '用户自己改过');

  const third = store.reviseMemories({ ids: [b.id], text: '第三次', kind: 'fact', sourceSession: 's1' });
  store.deleteMemory(b.id);
  assert.equal(store.undoMemoryRevision(third.revisionId), 'changed', '那条已经被删了也不恢复');
});

test('改写也算本轮的写入次数；search_memory 标出谁记的', async (t) => {
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  const ids = ['一', '二', '三', '四'].map((n) => store.addMemory({ text: `第${n}件毫不相干的事 ${n.repeat(5)}`, kind: 'other', createdBy: 'model' }).id);
  const toolset = tools(store);
  const results = [];
  for (const id of ids) results.push(await remember(toolset, { text: `改写 ${id}`, kind: 'other', replaces: [id] }));
  assert.equal(results.filter((r) => r.memoryRevisionId).length, 3);
  assert.match(results[3].content, /本轮记忆写入已达上限（3 条）/);

  store.addMemory({ text: '用户加的一条 显卡', kind: 'fact', createdBy: 'user' });
  store.addMemory({ text: '模型记的一条 显卡', kind: 'fact', createdBy: 'model' });
  const found = (await executeTool(tools(store), 'search_memory', JSON.stringify({ query: '显卡' }))).content;
  assert.match(found, /用户加的一条.*\n?/);
  assert.match(found, /（[^）]*你记的[^）]*）：模型记的一条/);
  assert.match(found, /（[^）]*用户加的[^）]*）：用户加的一条/);
});

test('读过外部资料后的改写：确认卡片要列出会被改写、合并掉的旧记忆', async (t) => {
  const { memoryTools } = await import('../tools/memory.mjs');
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  const a = store.addMemory({ text: '用户喜欢深色主题', kind: 'preference', createdBy: 'model' });
  const b = store.addMemory({ text: '用户写代码用 Python', kind: 'fact', createdBy: 'model' });
  const prompts = [];
  const ctx = {
    store, sessionId: 's1', memoryBudget: { used: 0, limit: 3 }, execReading: { outside: ['https://example.com/'] },
    approve: async (info) => { prompts.push(info); return 'deny'; }
  };
  const remember = memoryTools.find((tool) => tool.name === 'remember');
  const out = await remember.run({ text: '用户喜欢浅色主题', kind: 'preference', replaces: [a.id, b.id] }, ctx);
  assert.equal(out.denied, 'deny');
  const [card] = prompts;
  assert.deepEqual(card.input.replaces, [{ id: a.id, text: a.text }, { id: b.id, text: b.text }]);
  assert.match(card.description, /改写/);
  assert.ok(card.description.includes(a.text) && card.description.includes(b.text), '说明里写明旧内容');
  assert.equal(store.listMemories().length, 2, '没同意就不动');
});
