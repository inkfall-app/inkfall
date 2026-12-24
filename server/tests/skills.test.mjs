import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SKILL_MD_MAX, SkillError, SkillLibrary, findOverlaps, parseSkillMd } from '../skills.mjs';
import { skillsSection } from '../context.mjs';
import { buildToolset, executeTool } from '../tools/registry.mjs';
import { SessionStore } from '../sessions/store.mjs';

// 技能库（设计 16）：新建、读后才能改、上限、用户的和锁定的不能改、版本与撤销、读过外部资料不写、索引进系统说明。

function library() {
  const root = mkdtempSync(join(tmpdir(), 'wb-skills-'));
  return { skills: new SkillLibrary(join(root, 'skills')), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const create = (skills, over = {}) => skills.manage({
  action: 'create', name: 'apk-安全检查', description: '分析安卓安装包有没有被加料时用',
  content: '## 步骤\n1. 用 apktool 解包\n2. 看清单里的权限\n', ...over
}, { sessionId: 's1' });

test('新建：写出带开头信息的 SKILL.md，索引里能看到', () => {
  const { skills, cleanup } = library();
  try {
    const { versionId } = create(skills);
    assert.match(versionId, /^skv_/);
    const { meta, body } = parseSkillMd(skills.view('apk-安全检查').text);
    assert.equal(meta.name, 'apk-安全检查');
    assert.equal(meta.owner, 'model');
    assert.equal(meta.pinned, 'false');
    assert.match(body, /apktool/);
    assert.equal(skills.index(), '- apk-安全检查：分析安卓安装包有没有被加料时用');
    assert.throws(() => create(skills), /已经有/);
  } finally {
    cleanup();
  }
});

test('名字、路径、长度、密钥都有检查', () => {
  const { skills, cleanup } = library();
  try {
    assert.throws(() => create(skills, { name: '../x' }), SkillError);
    assert.throws(() => create(skills, { name: 'a' }), SkillError);
    assert.throws(() => create(skills, { description: '' }), /description 必填/);
    assert.throws(() => create(skills, { content: '字'.repeat(SKILL_MD_MAX) }), /超过上限/);
    assert.throws(() => create(skills, { content: '密钥 sk-abcdefghijklmnopqrstuvwxyz123456' }), /密钥/);
    create(skills);
    const reads = new Set();
    assert.throws(() => skills.manage({ action: 'write_file', name: 'apk-安全检查', file_path: '../../x.md', content: 'x' }, { reads }), /file_path/);
    assert.throws(() => skills.manage({ action: 'write_file', name: 'apk-安全检查', file_path: 'notes.md', content: 'x' }, { reads }), /file_path/);
    assert.throws(() => skills.manage({ action: 'write_file', name: 'apk-安全检查', file_path: 'SKILL.md', content: 'x' }, { reads }), /patch/);
  } finally {
    cleanup();
  }
});

test('改之前必须这一轮读过；按原文唯一替换；不能改名字', () => {
  const { skills, cleanup } = library();
  try {
    create(skills);
    const reads = new Set();
    const patch = (over) => skills.manage({ action: 'patch', name: 'apk-安全检查', old_text: '看清单里的权限', new_text: '看清单里的权限和组件', ...over }, { reads });
    assert.throws(() => patch(), /改之前先读/);
    reads.add('apk-安全检查/SKILL.md');
    assert.throws(() => patch({ old_text: '没有这句' }), /找不到/);
    assert.throws(() => patch({ old_text: '用' , new_text: 'x' }), /出现了 \d 次/);
    assert.throws(() => patch({ old_text: 'name: apk-安全检查', new_text: 'name: 别的' }), /name/);
    patch();
    assert.match(skills.view('apk-安全检查').text, /权限和组件/);

    // 新附件不用先读；覆盖已有附件要先读
    skills.manage({ action: 'write_file', name: 'apk-安全检查', file_path: 'references/证书.md', content: '一' }, { reads: new Set() });
    assert.throws(() => skills.manage({ action: 'write_file', name: 'apk-安全检查', file_path: 'references/证书.md', content: '二' }, { reads: new Set() }), /改之前先读/);
    assert.deepEqual(skills.view('apk-安全检查').files, ['references/证书.md']);
  } finally {
    cleanup();
  }
});

test('用户的和锁定的技能，模型改不了', () => {
  const { skills, cleanup } = library();
  try {
    create(skills);
    const reads = new Set(['apk-安全检查/SKILL.md']);
    skills.setMeta('apk-安全检查', { pinned: true });
    assert.throws(() => skills.manage({ action: 'patch', name: 'apk-安全检查', old_text: '解包', new_text: '拆包' }, { reads }), /锁定/);
    skills.setMeta('apk-安全检查', { pinned: false, owner: 'user' });
    assert.throws(() => skills.manage({ action: 'patch', name: 'apk-安全检查', old_text: '解包', new_text: '拆包' }, { reads }), /用户自己的/);
  } finally {
    cleanup();
  }
});

test('撤销：回到改前；文件之后又改过就拒绝；撤销新建等于归档', () => {
  const { skills, cleanup } = library();
  try {
    const created = create(skills).versionId;
    const reads = new Set(['apk-安全检查/SKILL.md']);
    const first = skills.manage({ action: 'patch', name: 'apk-安全检查', old_text: '解包', new_text: '拆包' }, { reads }).versionId;
    const second = skills.manage({ action: 'patch', name: 'apk-安全检查', old_text: '看清单', new_text: '查清单' }, { reads }).versionId;
    assert.throws(() => skills.revert(first), /又改过/);
    skills.revert(second);
    assert.match(skills.view('apk-安全检查').text, /拆包/);
    assert.doesNotMatch(skills.view('apk-安全检查').text, /查清单/);
    skills.revert(first);
    assert.match(skills.view('apk-安全检查').text, /解包/);
    assert.equal(skills.versions({ skill: 'apk-安全检查' })[0].revertOf, first);

    const result = skills.revert(created);
    assert.equal(result.archived, true);
    assert.equal(skills.exists('apk-安全检查'), false);
    assert.equal(skills.list().length, 0);
  } finally {
    cleanup();
  }
});

test('同一毫秒里的多次修改，版本先后不乱', (t) => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const { skills, cleanup } = library();
  try {
    const ids = [create(skills).versionId];
    const reads = new Set(['apk-安全检查/SKILL.md']);
    let text = '解包';
    for (let i = 0; i < 8; i += 1) {
      ids.push(skills.manage({ action: 'patch', name: 'apk-安全检查', old_text: text, new_text: `拆包${i}` }, { reads }).versionId);
      text = `拆包${i}`;
    }
    assert.deepEqual(skills.versions({ skill: 'apk-安全检查' }).map((item) => item.id), ids.reverse());
  } finally {
    cleanup();
  }
});

test('附件删除可撤销', () => {
  const { skills, cleanup } = library();
  try {
    create(skills);
    skills.manage({ action: 'write_file', name: 'apk-安全检查', file_path: 'scripts/列权限.ps1', content: 'Get-Content x' }, {});
    const reads = new Set(['apk-安全检查/scripts/列权限.ps1']);
    const removed = skills.manage({ action: 'remove_file', name: 'apk-安全检查', file_path: 'scripts/列权限.ps1' }, { reads }).versionId;
    assert.deepEqual(skills.view('apk-安全检查').files, []);
    skills.revert(removed);
    assert.equal(skills.view('apk-安全检查', 'scripts/列权限.ps1').text, 'Get-Content x');
  } finally {
    cleanup();
  }
});

test('工具：skill_view 记下读过；读过外部资料的这一轮 skill_manage 拒绝；卡片带版本号', async () => {
  const { skills, cleanup } = library();
  try {
    create(skills);
    const toolset = buildToolset({
      config: { tools: { workspace: '', web: false } }, store: new SessionStore(':memory:'), route: 'direct',
      profile: { id: 'p', capabilities: { tools: true, contextLength: 65536 }, thinking: { toggle: 'none', output: 'native' } },
      skills
    });
    const names = toolset.tools.map((tool) => tool.name);
    assert.ok(names.includes('skill_view') && names.includes('skill_manage'));
    const run = (name, args, ctx = {}) => executeTool({ ...toolset, ctx: { ...toolset.ctx, ...ctx } }, name, JSON.stringify(args));

    const viewed = await run('skill_view', { name: 'apk-安全检查' });
    assert.match(viewed.content, /apktool/);
    assert.equal(skills.usage()['apk-安全检查'].views, 1);

    const patchArgs = { action: 'patch', name: 'apk-安全检查', old_text: '解包', new_text: '拆包' };
    const blocked = await run('skill_manage', patchArgs, { execReading: { outside: ['fetch_url https://example.com'] } });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content, /外部资料/);

    const done = await run('skill_manage', patchArgs, { execReading: { outside: [] } });
    assert.equal(done.isError, false);
    assert.match(done.skillVersionId, /^skv_/);

    // 只读模式没有 skill_manage，说明里也不叫它改
    const readOnly = buildToolset({
      config: { tools: { workspace: '', web: false } }, store: new SessionStore(':memory:'), route: 'direct',
      profile: { id: 'p', capabilities: { tools: true, contextLength: 65536 }, thinking: { toggle: 'none', output: 'native' } },
      skills, readOnly: true
    });
    const roNames = new Set(readOnly.tools.map((tool) => tool.name));
    assert.ok(roNames.has('skill_view') && !roNames.has('skill_manage'));
    const section = skillsSection(skills, roNames);
    assert.match(section, /【技能】/);
    assert.match(section, /apk-安全检查/);
    assert.doesNotMatch(section, /skill_manage/);
    assert.equal(skillsSection(null, roNames), '');
  } finally {
    cleanup();
  }
});

test('归档不删：目录移到 .archive', () => {
  const { skills, cleanup } = library();
  try {
    create(skills);
    const target = skills.archive('apk-安全检查');
    assert.ok(existsSync(join(target, 'SKILL.md')));
    assert.match(readFileSync(join(target, 'SKILL.md'), 'utf8'), /apktool/);
    assert.equal(skills.list().length, 0);
  } finally {
    cleanup();
  }
});

// ---- 整理员（设计 16 第 3 步）：假时钟模拟 30 / 90 天 ----

const DAY = 24 * 60 * 60 * 1000;

function clockLibrary() {
  const root = mkdtempSync(join(tmpdir(), 'wb-curator-'));
  let offset = 0;
  const skills = new SkillLibrary(join(root, 'skills'), { now: () => Date.now() + offset });
  return { skills, advance: (days) => { offset += days * DAY; }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const userSkill = (name) => `---\nname: ${name}\ndescription: "用户自己写的"\nowner: user\npinned: false\n---\n\n## 步骤\n1. 照做\n`;

test('整理员：30 天没用变冷、索引只列名字；90 天没用归档；用户的和锁定的不动；读一次就回到活跃', () => {
  const { skills, advance, cleanup } = clockLibrary();
  try {
    create(skills);
    create(skills, { name: '锁定的技能', description: '锁着的' });
    skills.setMeta('锁定的技能', { pinned: true });
    skills.saveByUser('用户的技能', userSkill('用户的技能'));

    advance(31);
    const states = Object.fromEntries(skills.list().map((skill) => [skill.name, skill.state]));
    assert.deepEqual(states, { 'apk-安全检查': 'cold', '锁定的技能': 'active', '用户的技能': 'active' });
    assert.match(skills.index(), /很久没用的（只列名字，相关时照样 skill_view）：apk-安全检查/);
    assert.doesNotMatch(skills.index(), /分析安卓安装包/);
    assert.equal(skills.curate().archived.length, 0, '冷的不归档');

    skills.noteView('apk-安全检查');
    assert.equal(skills.list().find((skill) => skill.name === 'apk-安全检查').state, 'active');

    advance(91);
    assert.equal(skills.curatorDue(), true);
    const result = skills.curate();
    assert.deepEqual(result.archived.map((item) => item.name), ['apk-安全检查']);
    assert.deepEqual(skills.list().map((skill) => skill.name).sort(), ['用户的技能', '锁定的技能'].sort());
    assert.equal(skills.curatorDue(), false, '同一天不再跑');
    assert.equal(skills.curatorStatus().archived[0].name, 'apk-安全检查');
    advance(1);
    assert.equal(skills.curatorDue(), true);

    // 恢复：回到列表，算一次使用，第二天不会又被归档
    const [item] = skills.archived();
    assert.equal(item.name, 'apk-安全检查');
    skills.restore(item.id);
    assert.equal(skills.list().find((skill) => skill.name === 'apk-安全检查').state, 'active');
    assert.equal(skills.curate().archived.length, 0);
    assert.equal(skills.archived().length, 0);
  } finally {
    cleanup();
  }
});

test('恢复时同名技能已存在就拒绝；保留名字不能用', () => {
  const { skills, cleanup } = clockLibrary();
  try {
    create(skills);
    skills.archive('apk-安全检查');
    create(skills);
    assert.throws(() => skills.restore(skills.archived()[0].id), /已经有叫/);
    assert.throws(() => create(skills, { name: 'versions' }), /保留名字/);
    assert.throws(() => create(skills, { name: 'Review' }), /保留名字/);
  } finally {
    cleanup();
  }
});

test('合并：正文接到后面、附件搬过去、被并的归档；有版本；同名附件拒绝', () => {
  const { skills, cleanup } = clockLibrary();
  try {
    create(skills, { name: 'log-行数统计', description: '用 PowerShell 统计日志文件中特定前缀的行数', content: '## 步骤\n1. Select-String 加 -CaseSensitive\n' });
    create(skills, { name: '日志-错误统计', description: '统计日志文件里错误行的数量，按文件汇总', content: '## 坑\n- 工作目录用相对路径\n' });
    skills.manage({ action: 'write_file', name: '日志-错误统计', file_path: 'references/样例.md', content: '样例' }, {});

    const overlaps = findOverlaps(skills.list());
    assert.deepEqual([overlaps[0].a, overlaps[0].b].sort(), ['log-行数统计', '日志-错误统计'].sort());

    const result = skills.merge('日志-错误统计', 'log-行数统计');
    const text = skills.view('log-行数统计').text;
    // 并进来的标题降一级
    assert.match(text, /-CaseSensitive[\s\S]*## 从「日志-错误统计」合并来的\n\n### 坑\n- 工作目录用相对路径/);
    assert.equal(skills.view('log-行数统计', 'references/样例.md').text, '样例');
    assert.equal(skills.exists('日志-错误统计'), false);
    assert.equal(skills.archived()[0].name, '日志-错误统计');
    assert.equal(result.versionIds.length, 2);
    assert.equal(skills.version(result.versionIds[0]).mergeFrom, '日志-错误统计');

    // 撤销合并：恢复被并的、撤销正文那次改动
    skills.restore(skills.archived()[0].id);
    skills.revert(result.versionIds[0]);
    assert.doesNotMatch(skills.view('log-行数统计').text, /合并来的/);

    assert.throws(() => skills.merge('日志-错误统计', 'log-行数统计'), /同名附件/);
    assert.throws(() => skills.merge('log-行数统计', 'log-行数统计'), /自己/);
  } finally {
    cleanup();
  }
});

test('重叠提示：同类的配对，不相干的不配', () => {
  const pairs = findOverlaps([
    { name: '工作小结', description: '用户要在工作区写工作小结、日报、进度总结时用' },
    { name: '周报-撰写', description: '用户要写周报、工作总结时用' },
    { name: 'apk-安全检查', description: '分析安卓安装包有没有被加料时用' },
    { name: 'wincc-画面组态', description: '在 WinCC 里建画面、绑定变量时用' }
  ]);
  assert.deepEqual(pairs.map((pair) => [pair.a, pair.b]), [['工作小结', '周报-撰写']]);
});
