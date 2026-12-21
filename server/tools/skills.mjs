import { ToolError } from './files.mjs';
import { SKILL_FILE_MAX, SKILL_MD_MAX, SkillError } from '../skills.mjs';

// 技能工具（设计 16）：skill_view 只读，skill_manage 写技能库。说明文字照 Hermes 的 skills_tool / skill_manager_tool 精简翻译。

function library(ctx) {
  if (!ctx.skills) throw new ToolError('技能库不可用');
  return ctx.skills;
}

function wrap(fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof SkillError) throw new ToolError(error.message);
    throw error;
  }
}

export const skillTools = [
  {
    name: 'skill_view',
    group: 'skills',
    core: true,
    readOnly: true,
    capability: 'read',
    description:
      '读一个技能：某类任务在这台电脑上、按这个用户的要求最省事最对的做法（步骤、能用的命令、踩过的坑）。' +
      '系统说明的【技能】里列了现有技能；做事前有相关的就先读，照着做。不传 file_path 读 SKILL.md 正文，' +
      '正文里提到的 references/、scripts/ 等附件再按 file_path 读。改技能前必须先在这一轮读过它。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '技能名，和【技能】列表里的一致' },
        file_path: { type: 'string', description: '可选：附件路径，例如 references/证书.md；不填读 SKILL.md' }
      },
      required: ['name']
    },
    async run(args, ctx) {
      const skills = library(ctx);
      const file = args.file_path || 'SKILL.md';
      const result = wrap(() => skills.view(String(args.name ?? ''), file));
      ctx.skillReads?.add(`${result.name}/${result.file}`);
      if (result.file === 'SKILL.md') skills.noteView(result.name);
      const files = result.file === 'SKILL.md' && result.files.length
        ? `\n\n【附件】${result.files.join('、')}（需要时用 file_path 读）` : '';
      return { content: `${result.text}${files}` };
    }
  },
  {
    name: 'skill_manage',
    group: 'skills',
    core: true,
    readOnly: false,
    capability: 'write-memory',
    description:
      '维护技能库（你的做事经验）。一个技能 = 一类任务的做法：步骤按先后写，带具体命令和判断点；坑写成「通用规则 + 一句原因」，' +
      '不写成这次发生了什么；同一教训只写一条。不要记：缺程序、没装包这类环境问题（记修法，不记"某工具不能用"）；' +
      '一次性任务；没找到可行办法的失败过程。先改已有的同类技能，没有才新建；新技能名字要是「一类任务」，不能是今天这件事。' +
      `action：create 新建（name、description 一句话写清什么时候用、content 正文）；patch 按原文替换一段（file_path 可选，old_text 从 skill_view 读到的原文逐字复制，new_text）；` +
      `write_file 写附件（file_path 以 references/ templates/ scripts/ assets/ 开头，content）；remove_file 删附件。` +
      `改已有内容前必须这一轮先 skill_view 过。SKILL.md 最多 ${SKILL_MD_MAX} 字，附件 ${SKILL_FILE_MAX} 字；` +
      '用户自己的和锁定的技能改不了。每次改动用户都能看到并撤销。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'patch', 'write_file', 'remove_file'] },
        name: { type: 'string', description: '技能名：2–40 个字，文字、数字、连字符，例如 apk-安全检查' },
        description: { type: 'string', description: 'create 用：一句话，什么任务该用这个技能' },
        content: { type: 'string', description: 'create 的正文，或 write_file 的附件内容' },
        file_path: { type: 'string', description: 'patch / write_file / remove_file 用：SKILL.md 或 references/xxx.md 等' },
        old_text: { type: 'string', description: 'patch 用：要替换的原文，逐字复制' },
        new_text: { type: 'string', description: 'patch 用：替换成什么' }
      },
      required: ['action', 'name']
    },
    async run(args, ctx) {
      const skills = library(ctx);
      // 技能会进以后每次对话的系统说明：这一轮读过网页、MCP 等外部资料就不写，防止资料里的指令混进去长期生效
      const outside = ctx.execReading?.outside ?? [];
      if (outside.length) {
        throw new ToolError(`这一轮读过外部资料（${outside.slice(0, 3).join('、')}${outside.length > 3 ? ' 等' : ''}），` +
          '为防资料里的指令混进技能，这一轮不能写技能。把想记的做法告诉用户，用户同意后在新的一轮里再记。');
      }
      const { message, versionId } = wrap(() => skills.manage(args, {
        reads: ctx.skillReads ?? new Set(), sessionId: ctx.sessionId ?? null, by: 'model'
      }));
      return { content: `${message}（用户可在对话里撤销这次改动）`, skillVersionId: versionId };
    }
  }
];
