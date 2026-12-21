import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionStore } from '../sessions/store.mjs';
import { SemanticIndex, normalize } from '../semantic.mjs';
import { buildToolset, executeTool } from '../tools/registry.mjs';
import { pinnedMemoryText } from '../tools/memory.mjs';
import { appendSystem } from '../pipeline.mjs';

const config = (tools = {}, extra = {}) => ({
  tools: { workspace: '', filesOnRemote: false, web: false, archiveResults: true, memoryOnRemote: false, ...tools },
  ...extra
});
const profile = { capabilities: { tools: true }, thinking: {} };
const call = async (toolset, name, args) => executeTool(toolset, name, JSON.stringify(args));

// 假的嵌入：同义词落在同一维度
const CONCEPTS = [['显卡', 'gpu', '4060'], ['学生', 'student', '大学'], ['回答', '中文', 'chinese']];
const fakeEmbed = async (texts) => texts.map((text) => {
  const lower = text.toLowerCase();
  return normalize([...CONCEPTS.map((words) => words.filter((w) => lower.includes(w)).length), 0.05]);
});

test('remember：记下一条、返回编号；重复内容不重复记；不合法的给出原因', async () => {
  const store = new SessionStore(':memory:');
  const toolset = buildToolset({ config: config(), store, route: 'direct', profile, sessionId: 's1' });

  const first = await call(toolset, 'remember', { text: '  用户的显卡是 RTX 4060 Laptop，8 GB 显存  ', kind: 'fact' });
  assert.equal(first.isError, false);
  assert.match(first.content, /^已记下（mem_[0-9a-f]{12}）：用户的显卡是 RTX 4060 Laptop，8 GB 显存$/);
  assert.match(first.memoryId, /^mem_/);
  const [saved] = store.listMemories();
  assert.deepEqual(
    { text: saved.text, kind: saved.kind, createdBy: saved.createdBy, sourceSession: saved.sourceSession, pinned: saved.pinned },
    { text: '用户的显卡是 RTX 4060 Laptop，8 GB 显存', kind: 'fact', createdBy: 'model', sourceSession: 's1', pinned: false }
  );

  const again = await call(toolset, 'remember', { text: '用户的显卡是 RTX 4060 Laptop，8 GB 显存', kind: 'fact' });
  // 先不写，把那条列出来让模型选（2026-12-20 起）
  assert.ok(again.content.includes(`没有写入：已有相近的记忆`) && again.content.includes(`[${first.memoryId}]`));
  assert.equal(again.memoryId, undefined);
  assert.equal(store.listMemories().length, 1);

  assert.match((await call(toolset, 'remember', { text: '随便', kind: 'mood' })).content, /^错误：类别只能是/);
  assert.match((await call(toolset, 'remember', { text: '   ', kind: 'fact' })).content, /^错误：记忆内容不能为空/);
  assert.match((await call(toolset, 'remember', { text: '字'.repeat(501), kind: 'fact' })).content, /^错误：一条记忆最多 500 字/);
  store.close();
});

test('模型写近似记忆先被拦下，用户可手动添加，三条成功写入后本轮停止', async (t) => {
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  const build = () => buildToolset({ config: config(), store, route: 'direct', profile, sessionId: 's1' });
  const original = '本机 Python 装在 D 盘 tools 目录，版本为 3.11';
  const similar = '本机 Python 装在 D 盘 tools 目录，版本是 3.11。';
  const saved = store.addMemory({ text: original, kind: 'environment', createdBy: 'user' });
  const tools = build();
  const remember = (text, kind = 'environment') => call({ ...tools, ctx: { ...tools.ctx } }, 'remember', { text, kind });
  const duplicate = await remember(similar);
  assert.equal(duplicate.isError, true);
  assert.ok(duplicate.content.includes(`[${saved.id}]`) && duplicate.content.includes(original));
  assert.ok(store.addMemory({ text: similar, kind: 'environment', createdBy: 'user' }).id);

  const writes = await Promise.all([
    remember('用户习惯深色主题', 'preference'), remember('用户喜欢短一些的回复', 'preference'),
    remember('本机有日文 OCR 语言包'), remember('终端默认使用 PowerShell')
  ]);
  assert.equal(writes.filter(({ memoryId }) => memoryId).length, 3);
  assert.match(writes[3].content, /本轮记忆写入已达上限（3 条）/);
  assert.equal(store.listMemories().length, 5);
  assert.ok((await call(build(), 'remember', { text: '终端默认使用 PowerShell', kind: 'environment' })).memoryId);
});

test('记忆工具没有改和删：模型只能新增和搜索', () => {
  const store = new SessionStore(':memory:');
  const names = buildToolset({ config: config(), store, route: 'direct', profile }).tools.map((tool) => tool.name);
  assert.ok(names.includes('remember') && names.includes('search_memory'));
  assert.equal(names.some((name) => /forget|delete|update|edit/.test(name)), false);
  store.close();
});

test('search_memory：字面检索；语义开着时按意思也能搜到；常驻的标出来', async () => {
  const store = new SessionStore(':memory:');
  const gpu = store.addMemory({ text: '用户的显卡是 RTX 4060 Laptop', kind: 'fact', createdBy: 'user' });
  store.addMemory({ text: '用户是在读的大学生', kind: 'fact', createdBy: 'model' });
  store.updateMemory(gpu.id, { pinned: true });

  const plain = buildToolset({ config: config(), store, route: 'direct', profile });
  const literal = (await call(plain, 'search_memory', { query: '显卡' })).content;
  assert.match(literal, /^- \[mem_[0-9a-f]+\] 关于用户（\d{4}-\d{2}-\d{2}，用户加的，常驻，只读）：用户的显卡是 RTX 4060 Laptop\n\[只按字面匹配\]$/);
  assert.match((await call(plain, 'search_memory', { query: 'GPU' })).content, /^记忆里没有找到「GPU」（现在一共 2 条记忆）/);

  const manager = { state: 'running' };
  const semantic = new SemanticIndex({ store, manager, embed: fakeEmbed, model: 'fake', pauseMs: 0 });
  await semantic.kick();
  assert.deepEqual(semantic.status().memories, { total: 2, done: 2 });
  const withSemantic = buildToolset({ config: config(), store, route: 'direct', profile, semantic });
  const found = (await call(withSemantic, 'search_memory', { query: 'GPU' })).content;
  assert.match(found, /用户的显卡是 RTX 4060 Laptop/);
  assert.doesNotMatch(found, /大学生/);
  assert.match(found, /\[按字面和按意思混合检索，越靠前越相关\]$/);

  manager.state = 'stopped';
  assert.match((await call(withSemantic, 'search_memory', { query: '显卡' })).content, /\[语义检索没开（嵌入模型没在运行），只按字面匹配\]$/);
  store.close();
});

test('用户改记忆：改文字后向量作废；只能改 text / kind / pinned', async () => {
  const store = new SessionStore(':memory:');
  const memory = store.addMemory({ text: '用户的显卡是 4060', kind: 'fact', createdBy: 'user' });
  const semantic = new SemanticIndex({ store, manager: { state: 'running' }, embed: fakeEmbed, model: 'fake', pauseMs: 0 });
  await semantic.kick();
  assert.deepEqual(store.memoryStats('fake'), { total: 1, done: 1 });

  store.updateMemory(memory.id, { pinned: true });
  assert.deepEqual(store.memoryStats('fake'), { total: 1, done: 1 }, '只改常驻不影响向量');
  const updated = store.updateMemory(memory.id, { text: '用户换了 5070 显卡', kind: 'fact' });
  assert.equal(updated.text, '用户换了 5070 显卡');
  assert.deepEqual(store.memoryStats('fake'), { total: 1, done: 0 }, '改了文字要重算');

  assert.throws(() => store.updateMemory(memory.id, { createdBy: 'user' }), /不能改 createdBy/);
  assert.throws(() => store.updateMemory(memory.id, { pinned: 'yes' }), /pinned 必须是/);
  assert.equal(store.updateMemory('mem_none', { pinned: true }), undefined);
  assert.equal(store.deleteMemory(memory.id), true);
  assert.equal(store.deleteMemory(memory.id), false);
  store.close();
});

test('常驻记忆：只放常驻的，按时间排；超过上限只放最近的并注明', () => {
  const at = (day) => Date.UTC(2026, 10, day);
  const memories = [
    { text: '新的', pinned: true, createdAt: at(17) },
    { text: '旧的', pinned: true, createdAt: at(1) },
    { text: '没常驻', pinned: false, createdAt: at(10) }
  ];
  assert.equal(
    pinnedMemoryText(memories),
    '【常驻记忆：用户设为常驻的几条，不是全部记忆（用户确认过；同一件事有新旧两条时以新的为准）。' +
    '这里没有的事不代表没记过，要用 search_memory 搜；没搜过不要说"查过了"或"没有记过"】\n- 旧的（2026-11-01）\n- 新的（2026-11-17）'
  );
  assert.equal(pinnedMemoryText([{ text: 'x', pinned: false, createdAt: 0 }]), '');

  const many = Array.from({ length: 30 }, (_, i) => ({ text: `第 ${i} 条${'字'.repeat(90)}`, pinned: true, createdAt: at(1) + i }));
  const text = pinnedMemoryText(many);
  assert.ok(text.length < 2300);
  assert.match(text, /第 29 条/);
  assert.doesNotMatch(text, /第 0 条/);
  assert.match(text, /（还有 \d+ 条较早的常驻记忆没放进来，可以用 search_memory 搜）$/);
});

test('appendSystem：加在 system 末尾，字符串、数组、没有都行', () => {
  const a = { system: '自我介绍' };
  appendSystem(a, '记忆');
  assert.equal(a.system, '自我介绍\n\n记忆');
  const b = { system: [{ type: 'text', text: '自我介绍' }] };
  appendSystem(b, '记忆');
  assert.deepEqual(b.system, [{ type: 'text', text: '自我介绍' }, { type: 'text', text: '记忆' }]);
  const c = {};
  appendSystem(c, '记忆');
  assert.equal(c.system, '记忆');
});

