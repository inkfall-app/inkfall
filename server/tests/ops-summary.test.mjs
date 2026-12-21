import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpsLog, OPS_ANNOTATION, summarizeOps } from '../tools/ops-summary.mjs';

// 本轮操作摘要（设计 out/inkfall-frontend/2026-12-19-本轮操作摘要-design.md）
const write = (path) => ({ tool: 'write_file', input: { path } });
const edit = (path) => ({ tool: 'edit_file', input: { name: 'edit_file', arguments: { path } } });
const cmd = (program) => ({ tool: 'run_command', input: { program, argCount: 1 } });

test('没有改动类操作时不出摘要', () => {
  assert.equal(OPS_ANNOTATION, 'inkfall.ops');
  assert.equal(summarizeOps(createOpsLog(), []), null);
});

test('成功照抄回执，拒绝、超时、取消、报错写明没做以及原因', () => {
  const log = createOpsLog();
  log.note(write('a.md'), '已新建 a.md（+3 −0）', false);
  log.note(write('b.md'), '用户拒绝', true);
  log.note(edit('c.md'), '审批超时', true);
  log.note(write('d.md'), '操作已取消', true);
  log.note(write('e.md'), '工具返回错误（详情已省略）', true, '路径超出工作区\n详细说明……');
  const lines = summarizeOps(log, []);
  assert.deepEqual(lines, [
    '已新建 a.md（+3 −0）',
    'b.md 未写入：你拒绝了授权',
    'c.md 未修改：审批超时，没有执行',
    'd.md 未写入：已取消',
    'e.md 未写入：路径超出工作区',
    '需要时可用「撤销文件改动」撤回。',
  ]);
});

test('同一目标多次尝试并成一行，以最后一次为准，失败后成功写明第几次', () => {
  const log = createOpsLog();
  log.note(write('a.md'), '工具返回错误（详情已省略）', true, '父目录不存在');
  log.note(write('a.md'), '已新建 a.md（+1 −0）', false);
  log.note(write('b.md'), '已新建 b.md（+1 −0）', false);
  log.note(write('b.md'), '工具返回错误（详情已省略）', true, '文件已存在，不能覆盖');
  assert.deepEqual(summarizeOps(log, []).slice(0, 2), [
    '已新建 a.md（+1 −0） · 第 2 次尝试成功',
    'b.md 未写入：文件已存在，不能覆盖',
  ]);
});

test('命令退出码 0 标产物未核验，其余照写状态', () => {
  const log = createOpsLog();
  log.note(cmd('npm'), '已退出（退出码 0），1200 ms\n改动 2 项\nsrc/a.js · 已修改\nout/b.txt · 已新增', false);
  log.note(cmd('pytest'), '已退出（退出码 1），800 ms', true);
  log.note(cmd('git'), '用户拒绝', true);
  assert.deepEqual(summarizeOps(log, []).slice(0, 5), [
    '运行 npm：已退出（退出码 0），改动 2 项 · 产物未核验',
    '　src/a.js · 已修改',
    '　out/b.txt · 已新增',
    '运行 pytest：已退出（退出码 1）',
    'git 未运行：你拒绝了授权',
  ]);
  const many = createOpsLog();
  const changes = Array.from({ length: 8 }, (_, i) => `f${i}.txt · 已新增`).join('\n');
  many.note(cmd('make'), `已退出（退出码 0），10 ms\n改动 8 项\n${changes}`, false);
  const lines = summarizeOps(many, []);
  assert.ok(lines.includes('　f4.txt · 已新增') && !lines.includes('　f5.txt · 已新增'));
  assert.ok(lines.includes('　其余 3 项见工具卡'));
});

test('放手自动批准的标在对应行后，匹配不上的另起一行，不丢', () => {
  const log = createOpsLog();
  log.note(write('notes\\a.md'), '已新建 notes\\a.md（+1 −0）', false);
  const lines = summarizeOps(log, ['write_file notes/a.md', '导回 out/x.txt']);
  assert.equal(lines[0], '已新建 notes\\a.md（+1 −0） · 放手自动批准');
  assert.ok(lines.includes('放手自动批准：导回 out/x.txt'));
});

test('超过 30 行只列前 30 行并写明另有几项', () => {
  const log = createOpsLog();
  for (let i = 0; i < 35; i++) log.note(write(`f${i}.md`), `已新建 f${i}.md（+1 −0）`, false);
  const lines = summarizeOps(log, []);
  assert.ok(lines.includes('已新建 f29.md（+1 −0）') && !lines.some((l) => l.startsWith('已新建 f30.md')));
  assert.ok(lines.includes('另有 5 项'));
});

test('同一个程序跑了多次：每次单独一行，前面那次被拒绝不会被后面的成功盖掉', () => {
  const log = createOpsLog();
  log.note(cmd('python'), '用户拒绝', true);
  log.note(cmd('python'), '已退出（退出码 0），10 ms', false);
  const lines = summarizeOps(log, []);
  assert.ok(lines.includes('python 未运行：你拒绝了授权'));
  assert.ok(lines.includes('运行 python：已退出（退出码 0） · 产物未核验'));
});

test('撤销提示只在确实有改动时给：命令失败且没报改动、只读命令都不给', () => {
  const failed = createOpsLog();
  failed.note(cmd('pytest'), '已退出（退出码 1），800 ms', true);
  assert.ok(!summarizeOps(failed, []).some((line) => line.includes('撤销')));
  const failedButChanged = createOpsLog();
  failedButChanged.note(cmd('make'), '已退出（退出码 2），9 ms\n改动 1 项\nout/x.o · 已新增', true);
  assert.ok(summarizeOps(failedButChanged, []).some((line) => line.includes('撤销')));
});

test('摘要放不下时，拒绝和失败排在前面，不会被截掉', () => {
  const log = createOpsLog();
  for (let i = 0; i < 40; i++) log.note(write(`ok${i}.md`), `已新建 ok${i}.md（+1 −0）`, false);
  log.note(write('secret.md'), '用户拒绝', true);
  const lines = summarizeOps(log, []);
  assert.equal(lines[0], 'secret.md 未写入：你拒绝了授权');
  assert.ok(lines.some((line) => /^另有 \d+ 项$/.test(line)));
});

test('英文界面：每类行都换成英文，原因表外的报错原样保留', () => {
  const log = createOpsLog();
  log.note(write('a.md'), '工具返回错误（详情已省略）', true, '父目录不存在');
  log.note(write('a.md'), '已新建 a.md（+1 −0）', false);
  log.note(edit('b.md'), '已修改 b.md（+2 −1）', false);
  log.note(edit('c.md'), '内容未变化 c.md', false);
  log.note(edit('d.md'), '审批超时', true);
  log.note(write('e.md'), '操作已取消', true);
  log.note(write('f.md'), '工具返回错误（详情已省略）', true, '路径超出工作区');
  log.note(cmd('npm'), '已退出（退出码 0），120 ms\n改动 2 项\nsrc/x.js · 已导回修改\nsrc/y.js · 已新增', false);
  log.note(cmd('python'), '已退出（退出码 1），80 ms', false);
  log.note(cmd('node'), '运行超时，30000 ms', false);
  log.note(cmd('git'), '用户拒绝', true);
  assert.deepEqual(summarizeOps(log, ['run_command cargo build'], 'en-US'), [
    'Created a.md (+1 −0) · succeeded on attempt 2',
    'Modified b.md (+2 −1)',
    'Unchanged c.md',
    'd.md not modified: approval timed out, not run',
    'e.md not written: cancelled',
    'f.md not written: 路径超出工作区',
    'Ran npm: exited (code 0), 2 changes · output not verified',
    '　src/x.js · imported (modified)',
    '　src/y.js · added',
    'Ran python: exited (code 1)',
    'Ran node: timed out',
    'git did not run: you denied it',
    'Auto-approved (hands-off): run_command cargo build',
    'Use “Undo this turn’s changes” if you need to roll back.',
  ]);
  // 中文界面不受影响
  assert.equal(summarizeOps(log, [], 'zh-CN')[0], '已新建 a.md（+1 −0） · 第 2 次尝试成功');
});
