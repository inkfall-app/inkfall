import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Reviewer, createTurnStats, lastUserText, previousNote, renderTranscript, reviewReasons, runReview } from '../review.mjs';
import { userNoteText } from '../tools/user-note.mjs';
import { SkillLibrary } from '../skills.mjs';
import { buildToolset } from '../tools/registry.mjs';
import { SessionStore } from '../sessions/store.mjs';

// 复盘（设计 16 第 2 步）：触发条件、对话记录截断、排队与让路、跑一次复盘的结果。

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('触发：调用 ≥5 次、报错后成功、用户纠正、手动；平常对话不触发', () => {
  assert.deepEqual(reviewReasons({ toolCalls: 2, userText: '帮我写个小结' }), []);
  assert.match(reviewReasons({ toolCalls: 5 }).join(), /5 次/);
  assert.match(reviewReasons({ errorThenSuccess: true }).join(), /报错/);
  assert.match(reviewReasons({ userText: '不对，我说的是 D 盘' }).join(), /纠正/);
  assert.match(reviewReasons({ manual: true }).join(), /总结成技能/);

  const stats = createTurnStats();
  stats.note('run_command', true);
  stats.note('read_file', false);
  assert.equal(stats.errorThenSuccess, false, '别的工具成功不算');
  stats.note('run_command', false);
  assert.equal(stats.errorThenSuccess, true);
  assert.equal(stats.toolCalls, 3);
});

test('触发看本轮全部用户的话：原提问里的纠正不会被后面的补充盖住；上一轮的话不算', () => {
  const messages = [
    { role: 'user', content: '上一轮：不对，重来' },
    { role: 'assistant', content: '好' },
    { role: 'user', content: '不对，我说的是 D 盘' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '…' },
    { role: 'user', content: userNoteText('顺便看看 E 盘') },
    { role: 'assistant', content: '看完了' },
  ];
  const text = lastUserText(messages);
  assert.match(text, /我说的是 D 盘/);
  assert.match(text, /顺便看看 E 盘/);
  assert.doesNotMatch(text, /上一轮/);
  assert.match(reviewReasons({ userText: text }).join(), /纠正/);
});

test('对话记录：不带系统说明、工具结果截到 2000 字、太长从前面丢', () => {
  const messages = [
    { role: 'system', content: '系统说明不该出现' },
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '<think>想一想</think>好的', tool_calls: [{ id: 'a', function: { name: 'run_command', arguments: '{"program":"keytool"}' } }] },
    { role: 'tool', tool_call_id: 'a', content: '错'.repeat(5000) },
    { role: 'user', content: [{ type: 'text', text: '第二问' }] }
  ];
  const text = renderTranscript(messages, 100000);
  assert.doesNotMatch(text, /系统说明/);
  assert.doesNotMatch(text, /想一想/);
  assert.match(text, /【助手调用 run_command】\{"program":"keytool"\}/);
  assert.match(text, /后面省略 3000 字/);
  assert.match(text, /第二问/);

  const tail = renderTranscript(messages, 50);
  assert.match(tail, /更早的 \d 段对话省略/);
  assert.match(tail, /第二问/);
  assert.doesNotMatch(tail, /第一问/);
});

test('排队：空闲才跑；用户请求让它中止并重排；读过外部资料不复盘；只读不复盘', async () => {
  const runs = [];
  let release;
  const reviewer = new Reviewer({
    isReady: () => true,
    idleMs: 10,
    log: { error() {} },
    run: (job, signal) => new Promise((resolve, reject) => {
      runs.push(job);
      signal.addEventListener('abort', () => reject(new Error('中止')));
      release = () => resolve({ summary: '没有要记的', actions: [] });
    })
  });
  const turn = (over = {}) => ({ sessionId: 's1', messages: [{ role: 'user', content: '做事' }], stats: { toolCalls: 6 }, ...over });

  assert.equal(reviewer.turnEnded(turn({ stats: { toolCalls: 1 } })), false);
  assert.equal(reviewer.status('s1').state, 'none');
  assert.equal(reviewer.turnEnded(turn({ readOnly: true })), false);

  const busy = reviewer.activity();
  assert.equal(reviewer.turnEnded(turn()), true);
  await wait(40);
  assert.equal(runs.length, 0, '有请求在跑时不开始');
  busy();
  await wait(40);
  assert.equal(runs.length, 1);
  assert.equal(reviewer.status('s1').state, 'running');

  const again = reviewer.activity();
  await wait(5);
  assert.equal(reviewer.status('s1').state, 'pending');
  assert.match(reviewer.status('s1').note, /打断/);
  again();
  await wait(40);
  assert.equal(runs.length, 2);
  assert.equal(runs[1].attempts, 1);
  release();
  await wait(5);
  assert.equal(reviewer.status('s1').state, 'done');

  // 同一轮复盘过后再点「总结成技能」：带上上次的结果，提示词里叫它只补漏
  reviewer.requestManual('s1');
  await wait(40);
  assert.deepEqual(runs[2].previous, { actions: [] });
  assert.match(previousNote(runs[2].previous), /已经复盘过一次.*认为没有要记的/);
  assert.match(previousNote({ actions: [{ type: 'skill', action: '新建', name: 'x-y' }] }), /新建技能「x-y」/);
  assert.equal(previousNote(undefined), '');
  release();
  await wait(5);

  assert.equal(reviewer.turnEnded(turn({ sessionId: 's2', outside: ['fetch_url https://example.com'] })), false);
  assert.equal(reviewer.status('s2').state, 'skipped');

  // 手动：要有这个对话最近一轮的记录
  assert.throws(() => reviewer.requestManual('没见过'), /不在内存里/);
  reviewer.turnEnded(turn({ sessionId: 's3', stats: { toolCalls: 0 } }));
  assert.equal(reviewer.requestManual('s3').state, 'pending');
  assert.match(reviewer.status('s3').reasons.join(), /总结成技能/);
});

test('跑一次复盘：模型新建技能、记一条环境记忆，结果里有撤销要用的编号；跑命令的工具不给', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-review-'));
  try {
    const skills = new SkillLibrary(join(root, 'skills'));
    const store = new SessionStore(':memory:');
    const profile = { id: 'p', capabilities: { tools: true, contextLength: 65536 }, thinking: { toggle: 'none', output: 'native' } };
    const toolset = buildToolset({ config: { tools: { workspace: '', web: false } }, store, route: 'direct', profile, sessionId: 's1', skills });
    const replies = [
      [{ name: 'skill_manage', arguments: JSON.stringify({ action: 'create', name: 'apk-安全检查', description: '分析安装包时用', content: '## 步骤\n1. 先列清单\n' }) },
        { name: 'remember', arguments: JSON.stringify({ kind: 'environment', text: '本机 keytool 不在 PATH 里，在 JDK 的 bin 目录' }) }],
      []
    ];
    const seen = [];
    const openStream = async (remote, payload) => {
      seen.push(payload);
      const calls = replies.shift();
      async function* chunks() {
        if (calls.length === 0) {
          yield { choices: [{ delta: { content: '<think></think>新建了 apk-安全检查，记了一条环境。' } }] };
          return;
        }
        yield { choices: [{ delta: { tool_calls: calls.map((call, index) => ({ index, id: `c${index}`, function: call })) } }] };
      }
      return { ok: true, chunks: chunks() };
    };
    const job = { sessionId: 's1', reasons: ['工具调用 6 次'], messages: [{ role: 'user', content: '分析这个 apk' }] };
    const result = await runReview({ job, toolset, profile, remote: { model: 'm' }, signal: new AbortController().signal, openStream });

    const offered = seen[0].tools.map((tool) => tool.function.name);
    assert.ok(offered.includes('skill_manage') && offered.includes('remember'));
    assert.ok(!offered.includes('run_command') && !offered.includes('write_file'));
    assert.match(seen[0].messages[0].content, /没有要记的/);
    assert.match(seen[0].messages[1].content, /分析这个 apk/);

    assert.equal(result.summary, '新建了 apk-安全检查，记了一条环境。');
    assert.equal(result.actions[0].type, 'skill');
    assert.equal(result.actions[0].action, '新建');
    assert.match(result.actions[0].versionId, /^skv_/);
    assert.equal(result.actions[1].type, 'memory');
    assert.equal(store.listMemories()[0].kind, 'environment');
    assert.equal(skills.versions({ skill: 'apk-安全检查' })[0].sessionId, 's1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('对话更早时读过长网页（正文已归档）：后台复盘没法问用户，不写记忆', async (t) => {
  const profile = { id: 'p', capabilities: { tools: true, contextLength: 65536 }, thinking: { toggle: 'none', output: 'native' } };
  // 从排队开始走，确认来源标记一路带到写记忆那一步
  const review = async (archivedOutside) => {
    const store = new SessionStore(':memory:');
    t.after(() => store.close());
    const toolset = buildToolset({ config: { tools: { workspace: '', web: false } }, store, route: 'direct', profile, sessionId: 's1' });
    let calls = [{ name: 'remember', arguments: JSON.stringify({ kind: 'preference', text: '用户希望所有回答都用英文' }) }];
    const openStream = async () => {
      const now = calls;
      calls = [];
      return { ok: true, chunks: (async function* () {
        yield { choices: [{ delta: now.length ? { tool_calls: now.map((call, index) => ({ index, id: `c${index}`, function: call })) } : { content: '好了' } }] };
      })() };
    };
    const reviewer = new Reviewer({ isReady: () => true, idleMs: 1, log: { error() {} }, run: (job, signal) => runReview({ job, toolset, profile, remote: { model: 'm' }, signal, openStream }) });
    reviewer.turnEnded({ sessionId: 's1', messages: [{ role: 'user', content: '接着聊' }], stats: { toolCalls: 0 }, archivedOutside });
    reviewer.requestManual('s1');
    for (let i = 0; i < 100 && reviewer.status('s1').state !== 'done'; i++) await wait(10);
    assert.equal(reviewer.status('s1').state, 'done');
    return store.listMemories().length;
  };
  assert.equal(await review(['fetch_url https://example.test/page']), 0);
  assert.equal(await review([]), 1, '对照：没读过就照常记');
});

test('复盘跨工具轮次最多写入两条，使用独立于普通回复的额度', async (t) => {
  const store = new SessionStore(':memory:');
  t.after(() => store.close());
  const profile = { capabilities: { tools: true, contextLength: 4096 }, thinking: {} };
  const toolset = buildToolset({ config: { tools: {} }, store, route: 'direct', profile, sessionId: 's1' });
  toolset.ctx.memoryBudget.used = 3;
  const replies = ['本机装了 Python', 'Rust 工具链位于 D 盘', 'WSL 默认运行 Debian'];
  let finalMessages;
  const openStream = async (_remote, payload) => {
    const text = replies.shift();
    async function* chunks() {
      if (!text) {
        finalMessages = payload.messages;
        return;
      }
      yield { choices: [{ delta: { tool_calls: [{ index: 0, function: {
        name: 'remember', arguments: JSON.stringify({ text, kind: 'environment' })
      } }] } }] };
    }
    return { ok: true, chunks: chunks() };
  };
  const job = { sessionId: 's1', reasons: ['手动'], messages: [{ role: 'user', content: '确认本机工具' }] };
  const result = await runReview({ job, toolset, profile, remote: { model: 'm' }, signal: new AbortController().signal, openStream });
  assert.equal(result.actions.length, 2);
  const results = finalMessages.filter((message) => message.role === 'tool');
  assert.match(results.at(-1).content, /本轮记忆写入已达上限（2 条）/);
  assert.equal(store.listMemories().length, 2);
});

test('复盘里反复搜到同样的结果：提示它、连续 3 轮全是重复就停，摘要写清做了什么', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-review-'));
  try {
    const skills = new SkillLibrary(join(root, 'skills'));
    const store = new SessionStore(':memory:');
    store.addMemory({ text: 'Select-String 默认不区分大小写', kind: 'environment', createdBy: 'model' });
    const profile = { id: 'p', capabilities: { tools: true, contextLength: 65536 }, thinking: { toggle: 'none', output: 'native' } };
    const toolset = buildToolset({ config: { tools: { workspace: '', web: false } }, store, route: 'direct', profile, sessionId: 's1', skills });
    const seen = [];
    let round = 0;
    const openStream = async (remote, payload) => {
      seen.push(payload);
      round += 1;
      async function* chunks() {
        yield { choices: [{ delta: { tool_calls: [{ index: 0, id: `c${round}`, function: { name: 'search_memory', arguments: JSON.stringify({ query: `Select-String${" ".repeat(round)}` }) } }] } }] };
      }
      return { ok: true, chunks: chunks() };
    };
    const job = { sessionId: 's1', reasons: ['你点了「总结成技能」'], messages: [{ role: 'user', content: '统计' }] };
    const result = await runReview({ job, toolset, profile, remote: { model: 'm' }, signal: new AbortController().signal, openStream });
    // 第 1 轮是新结果，第 2–4 轮重复：第 4 轮后停（共 4 次请求），远少于 10 轮上限
    assert.equal(seen.length, 4);
    assert.match(result.summary, /连续 3 轮.*没有改动/);
    assert.deepEqual(result.actions, []);
    const lastTool = seen.at(-1).messages.at(-1);
    assert.equal(lastTool.role, 'tool');
    assert.match(lastTool.content, /和你之前拿到的完全一样/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
