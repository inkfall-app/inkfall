import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolset } from '../tools/registry.mjs';
import { proposeTaskTool } from '../tools/local-task.mjs';

// 模型提议固定任务（设计 out/inkfall-frontend/2026-12-19-模型提议固定任务-design.md 乙）
const profile = { id: 'fixture', capabilities: { tools: true, contextLength: 65536 },
  thinking: { toggle: 'none', output: 'native' } };
const build = (route, sessionId = 'propose-demo') => buildToolset({
  config: { route, llama: { host: '127.0.0.1' }, tools: { workspace: '', web: false } },
  store: {}, route, sessionId, profile
});
const names = (toolset) => toolset.tools.map((tool) => tool.name);
const good = { goal: '核对两份清单的库存差异', steps: ['查两份清单的原始行', '逐项核对数量', '汇总差异'],
  stop: '找到所有差异行就回答', limit: 4 };
const run = (args, ctx = {}) => proposeTaskTool.run(args, ctx);

test('只在本机直连且有会话时提供 propose_task', () => {
  assert.ok(names(build('direct')).includes('propose_task'));
  const remote = build('remote');
  assert.ok(!names(remote).includes('propose_task'));
  assert.match(remote.unavailable.find((item) => item.name === 'propose_task').reason, /固定任务仅本机直连可用/);
  assert.ok(!names(build('direct', null)).includes('propose_task'));
});

test('参数按任务格式校验，错误要说清哪里不对', async () => {
  const bad = async (args, pattern) => assert.rejects(() => run({ ...good, ...args }), pattern);
  await bad({ goal: '' }, /目标/);
  await bad({ goal: 'x'.repeat(97) }, /目标/);
  await bad({ steps: [] }, /1–6 步/);
  await bad({ steps: Array(7).fill('一步') }, /1–6 步/);
  await bad({ steps: ['一步', ' '] }, /第 2 步/);
  await bad({ steps: ['一步', 'y'.repeat(61)] }, /第 2 步/);
  await bad({ steps: ['含\n换行'] }, /第 1 步/);
  await bad({ stop: 'z'.repeat(81) }, /停止/);
  await bad({ confirmed: 'c'.repeat(121) }, /依据/);
  await bad({ limit: 3 }, /上限/);
  const minimal = await run({ goal: '只要目标', steps: ['一步'] });
  assert.match(minimal.content, /任务提议已作为卡片显示/);
});

test('每轮只能提一次；本轮已有任务时说明会替换', async () => {
  const ctx = { turnFlags: {} };
  const first = await run(good, ctx);
  assert.match(first.content, /任务提议已作为卡片显示在你的回答下方，卡片自带按钮/);
  assert.match(first.content, /不要在回答里列出按钮或重复步骤/);
  assert.match(first.content, /不要假定已经采用/);
  assert.doesNotMatch(first.content, /采用、修改或忽略/, '列出按钮名会让模型照抄一遍');
  assert.doesNotMatch(first.content, /替换/);
  await assert.rejects(() => run(good, ctx), /本轮已经提议过任务/);
  const active = await run(good, { localTaskActive: true });
  assert.match(active.content, /若采用，会替换当前任务/);
});
