import { randomBytes } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

// 技能库（设计 16）：一类任务一个目录 <root>/<名字>/SKILL.md，可带 references/ templates/ scripts/ assets/。
// 结构和规则照 Hermes（MIT，NousResearch/hermes-agent v0.23.6 的 skill_manager_tool / skills_tool）精简移植。
// 每次写入都记一条版本（改前、改后），界面可以撤销；owner 为 user 或 pinned 的技能，模型写不进去。

export const SKILL_MD_MAX = 6000;
export const SKILL_FILE_MAX = 20000;
export const INDEX_MAX = 1500;
const VERSION_KEEP = 500;
const SUPPORT_DIRS = ['references', 'templates', 'scripts', 'assets'];
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}-]{1,39}$/u;
// 和 /api/skills/<子路径> 撞名的不能当技能名
const RESERVED = new Set(['versions', 'review', 'archive', 'curate', 'merge']);

// 整理员（设计 16 第 3 步，照 Hermes agent/curator.py 精简）：只看模型自己的技能，用户的和锁定的不碰
const DAY = 24 * 60 * 60 * 1000;
export const COLD_DAYS = 30;
export const ARCHIVE_DAYS = 90;
const CURATOR_LOG_KEEP = 50;
// 名字 + 描述的字二元组重合度（交集 / 较小的一方）超过这个值，提示可能重叠。
// 试过的样例：同类的 0.26–0.43，不相干的 ≤ 0.11。只是提示（合并要用户点），宁可多提示
const OVERLAP_MIN = 0.25;
// 明显的密钥：不让它们落进技能文件
const SECRET = /\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|xox[abp]-[A-Za-z0-9-]{20,})\b/;

export class SkillError extends Error {}

function chars(text) {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** 只认 --- 包住的 key: value 行（够用：name、description、owner、pinned） */
export function parseSkillMd(text) {
  const match = /^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const meta = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
      if (!kv) continue;
      let value = kv[2].trim();
      if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1);
      meta[kv[1]] = value;
    }
  }
  return { meta, body: match ? text.slice(match[0].length) : text };
}

function frontmatter({ name, description, owner, pinned }) {
  const quote = (value) => JSON.stringify(String(value));
  return `---\nname: ${name}\ndescription: ${quote(description)}\nowner: ${owner}\npinned: ${pinned ? 'true' : 'false'}\n---\n`;
}

function checkName(name) {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw new SkillError('技能名要求 2–40 个字，只能用文字、数字和连字符（-），开头不能是连字符；按「一类任务」起名，例如 apk-安全检查');
  }
  if (RESERVED.has(name.toLowerCase())) throw new SkillError(`「${name}」是保留名字，换一个`);
  return name;
}

/** 名字 + 描述切成字二元组（去掉标点、空白，英文转小写） */
function bigrams(text) {
  const clean = [...text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')];
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i += 1) set.add(clean[i] + clean[i + 1]);
  return set;
}

/** 两个技能可能讲的是同一类事：[{ a, b, score }]，score 高的在前 */
export function findOverlaps(skills, min = OVERLAP_MIN) {
  const grams = skills.map((skill) => ({ name: skill.name, set: bigrams(`${skill.name} ${skill.description}`) }));
  // 一半以上技能都有的二元组（描述里的「时用」、名字里共同的前缀）说明不了是同一类事：技能够多（≥4）时去掉
  if (grams.length >= 4) {
    const seen = new Map();
    for (const { set } of grams) for (const gram of set) seen.set(gram, (seen.get(gram) ?? 0) + 1);
    for (const item of grams) item.set = new Set([...item.set].filter((gram) => seen.get(gram) * 2 <= grams.length));
  }
  const pairs = [];
  for (let i = 0; i < grams.length; i += 1) {
    for (let j = i + 1; j < grams.length; j += 1) {
      const a = grams[i].set;
      const b = grams[j].set;
      const smaller = Math.min(a.size, b.size);
      if (smaller < 4) continue;
      let shared = 0;
      for (const gram of a) if (b.has(gram)) shared += 1;
      const score = shared / smaller;
      if (score >= min) pairs.push({ a: grams[i].name, b: grams[j].name, score: Math.round(score * 100) / 100 });
    }
  }
  return pairs.sort((x, y) => y.score - x.score);
}

/** 附件路径：必须在 references/ templates/ scripts/ assets/ 之下，最多两层，不许 .. 和绝对路径 */
function checkFilePath(path) {
  if (typeof path !== 'string' || path.trim() === '') throw new SkillError('file_path 不能为空');
  const clean = path.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = clean.split('/');
  if (clean === 'SKILL.md') return clean;
  if (!SUPPORT_DIRS.includes(parts[0]) || parts.length < 2 || parts.length > 3 ||
      parts.some((part) => part === '' || part === '.' || part === '..' || /[<>:"|?*\u0000-\u001f]/.test(part))) {
    throw new SkillError(`file_path 只能是 SKILL.md，或 ${SUPPORT_DIRS.map((dir) => `${dir}/`).join('、')} 下的文件（最多再套一层目录）`);
  }
  return clean;
}

function checkContent(text, max, label) {
  if (typeof text !== 'string') throw new SkillError(`${label}必须是文字`);
  if (text.includes('\0')) throw new SkillError(`${label}不能包含空字符`);
  const count = chars(text);
  if (count > max) {
    throw new SkillError(`${label}有 ${count} 字，超过上限 ${max} 字。主文件只放每次都要的步骤和规则，` +
      '偶尔才用的细节拆到 references/<主题>.md，主文件里写一行「什么情况下读它」。');
  }
  if (SECRET.test(text)) throw new SkillError(`${label}里像是有密钥或令牌，不能写进技能`);
  return text;
}

export class SkillLibrary {
  /** now：取当前时间（测试里换成假时钟，模拟 30 / 90 天） */
  constructor(root, { now = () => Date.now() } = {}) {
    this.root = resolve(root);
    this.versionDir = join(this.root, '.versions');
    this.archiveDir = join(this.root, '.archive');
    this.usagePath = join(this.root, '.usage.json');
    this.curatorPath = join(this.root, '.curator.json');
    this.now = now;
  }

  #dir(name) {
    return join(this.root, checkName(name));
  }

  #path(name, file) {
    const dir = this.#dir(name);
    const full = resolve(dir, checkFilePath(file));
    if (relative(dir, full).startsWith('..') || !full.startsWith(dir + sep)) throw new SkillError('路径越界');
    return full;
  }

  #readText(path) {
    try {
      if (lstatSync(path).isSymbolicLink()) throw new SkillError('技能文件不能是链接');
      return readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
  }

  exists(name) {
    try {
      return existsSync(join(this.#dir(name), 'SKILL.md'));
    } catch {
      return false;
    }
  }

  /**
   * [{ name, description, owner, pinned, chars, updatedAt, files, lastUsedAt, state }]，按名字排序。
   * lastUsedAt：最后一次被读或被改；state：active / cold（模型的技能 30 天没用）。用户的和锁定的永远是 active。
   */
  list() {
    const usage = this.#usage();
    const now = this.now();
    return this.#scan().map((skill) => {
      const lastUsedAt = Math.max(usage[skill.name]?.lastViewedAt ?? 0, skill.updatedAt);
      const managed = skill.owner === 'model' && !skill.pinned;
      return { ...skill, lastUsedAt, state: managed && now - lastUsedAt >= COLD_DAYS * DAY ? 'cold' : 'active' };
    });
  }

  #scan() {
    let entries;
    try {
      entries = readdirSync(this.root, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const skills = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !NAME.test(entry.name)) continue;
      const path = join(this.root, entry.name, 'SKILL.md');
      const text = this.#readText(path);
      if (text === null) continue;
      skills.push({ ...this.#summary(entry.name, text), updatedAt: statSync(path).mtimeMs, files: this.#files(entry.name) });
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }

  #summary(name, text) {
    const { meta } = parseSkillMd(text);
    return {
      name,
      description: (meta.description ?? '').slice(0, 200),
      owner: meta.owner === 'user' ? 'user' : 'model',
      pinned: meta.pinned === 'true',
      chars: chars(text)
    };
  }

  #files(name) {
    const dir = join(this.root, name);
    const found = [];
    for (const top of SUPPORT_DIRS) {
      const walk = (current, depth) => {
        let entries;
        try {
          entries = readdirSync(current, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = join(current, entry.name);
          if (entry.isDirectory() && depth < 1) walk(full, depth + 1);
          else if (entry.isFile()) found.push(relative(dir, full).replaceAll('\\', '/'));
        }
      };
      walk(join(dir, top), 0);
    }
    return found.sort();
  }

  /** 读全文或附件。返回 { name, file, text, files } */
  view(name, file = 'SKILL.md') {
    const path = this.#path(name, file);
    const text = this.#readText(path);
    if (text === null) {
      if (!this.exists(name)) throw new SkillError(`没有叫「${name}」的技能`);
      throw new SkillError(`技能「${name}」里没有 ${file}`);
    }
    return { name, file: checkFilePath(file), text, files: this.#files(name) };
  }

  /** 系统提示里的索引：名字 + 一句描述；30 天没用的只列名字；总长超了全部只列名字 */
  index() {
    const skills = this.list();
    if (skills.length === 0) return '';
    const active = skills.filter((skill) => skill.state === 'active');
    const cold = skills.filter((skill) => skill.state === 'cold');
    const lines = active.map((skill) => `- ${skill.name}：${skill.description || '（没写描述）'}`);
    if (cold.length) lines.push(`- 很久没用的（只列名字，相关时照样 skill_view）：${cold.map((skill) => skill.name).join('、')}`);
    const full = lines.join('\n');
    if (chars(full) <= INDEX_MAX) return full;
    return `（技能较多，只列名字）${skills.map((skill) => skill.name).join('、')}`;
  }

  #guard(name) {
    const text = this.#readText(join(this.#dir(name), 'SKILL.md'));
    if (text === null) throw new SkillError(`没有叫「${name}」的技能；要新建用 action=create`);
    const summary = this.#summary(name, text);
    if (summary.owner === 'user') throw new SkillError(`「${name}」是用户自己的技能，模型不能改。发现它有错，在回复里告诉用户。`);
    if (summary.pinned) throw new SkillError(`「${name}」被用户锁定了，模型不能改。发现它有错，在回复里告诉用户。`);
    return text;
  }

  #write(name, file, before, after, meta) {
    const path = this.#path(name, file);
    mkdirSync(dirname(path), { recursive: true });
    if (after === null) rmSync(path, { force: true });
    else writeFileSync(path, after, 'utf8');
    return this.#record({ skill: name, file, before, after, ...meta });
  }

  #record(entry) {
    mkdirSync(this.versionDir, { recursive: true });
    // 版本按编号排先后：同一毫秒里的两次操作也要分出顺序
    const at = Math.max(Date.now(), (this.lastVersionAt ?? 0) + 1);
    this.lastVersionAt = at;
    const id = `skv_${at.toString(36)}_${randomBytes(4).toString('hex')}`;
    writeFileSync(join(this.versionDir, `${id}.json`), JSON.stringify({ id, at, ...entry }), 'utf8');
    this.#prune();
    return id;
  }

  #prune() {
    const files = readdirSync(this.versionDir).filter((file) => file.endsWith('.json')).sort();
    for (const file of files.slice(0, Math.max(0, files.length - VERSION_KEEP))) rmSync(join(this.versionDir, file), { force: true });
  }

  /**
   * 模型的写入。action：create / patch / write_file / remove_file。
   * reads：本轮 skill_view 读过的「名字/文件」集合（改已有内容前必须读过，照 Hermes 的 read-before-write）。
   * 返回 { message, versionId }
   */
  manage(args, { reads = new Set(), sessionId = null, by = 'model' } = {}) {
    const action = args?.action;
    const name = checkName(args?.name);
    const meta = { sessionId, by };
    if (action === 'create') {
      if (this.exists(name)) throw new SkillError(`已经有「${name}」了：先 skill_view 看它，再用 action=patch 改，或换个名字`);
      const description = typeof args.description === 'string' ? args.description.trim() : '';
      if (!description || chars(description) > 200) throw new SkillError('description 必填，一句话（200 字内），写清「什么任务该用它」');
      const body = checkContent(String(args.content ?? '').trim(), SKILL_MD_MAX - 200, 'SKILL.md 正文');
      if (!body) throw new SkillError('content 不能为空：写步骤和踩过的坑');
      const text = `${frontmatter({ name, description, owner: by === 'user' ? 'user' : 'model', pinned: false })}\n${body}\n`;
      checkContent(text, SKILL_MD_MAX, 'SKILL.md');
      const versionId = this.#write(name, 'SKILL.md', null, text, meta);
      return { message: `已新建技能「${name}」`, versionId };
    }
    if (!['patch', 'write_file', 'remove_file'].includes(action)) {
      throw new SkillError('action 只能是 create、patch、write_file、remove_file（技能不能删，只能由用户归档）');
    }
    if (by === 'model') this.#guard(name);
    const file = checkFilePath(args.file_path ?? 'SKILL.md');
    const path = this.#path(name, file);
    const current = this.#readText(path);
    const key = `${name}/${file}`;
    const mustHaveRead = () => {
      if (by === 'model' && !reads.has(key)) {
        throw new SkillError(`改之前先读：这一轮还没 skill_view(name="${name}"${file === 'SKILL.md' ? '' : `, file_path="${file}"`})。读完按读到的原文再改。`);
      }
    };

    if (action === 'patch') {
      if (current === null) throw new SkillError(`「${name}」里没有 ${file}`);
      mustHaveRead();
      const oldText = args.old_text;
      const newText = args.new_text;
      if (typeof oldText !== 'string' || oldText === '') throw new SkillError('old_text 不能为空，要从读到的原文里逐字复制');
      if (typeof newText !== 'string') throw new SkillError('new_text 必须是文字（删除一段就传空字符串）');
      const count = current.split(oldText).length - 1;
      if (count === 0) throw new SkillError('old_text 在原文里找不到，重新 skill_view 后逐字复制');
      if (count > 1) throw new SkillError(`old_text 在原文里出现了 ${count} 次，多带一点上下文让它唯一`);
      const next = current.replace(oldText, () => newText);
      checkContent(next, file === 'SKILL.md' ? SKILL_MD_MAX : SKILL_FILE_MAX, file);
      if (file === 'SKILL.md') this.#checkSkillMeta(name, next);
      const versionId = this.#write(name, file, current, next, meta);
      reads.add(key);
      return { message: `已修改技能「${name}」的 ${file}`, versionId };
    }

    if (file === 'SKILL.md') throw new SkillError('SKILL.md 用 action=patch 改；write_file / remove_file 只用于附件');
    if (action === 'write_file') {
      if (current !== null) mustHaveRead();
      const text = checkContent(String(args.content ?? ''), SKILL_FILE_MAX, file);
      const versionId = this.#write(name, file, current, text, meta);
      reads.add(key);
      return {
        message: `已${current === null ? '新建' : '覆盖'} ${name}/${file}` +
          (current === null ? '。记得在 SKILL.md 里加一行指向它，写清什么情况下读' : ''),
        versionId
      };
    }
    if (current === null) throw new SkillError(`「${name}」里没有 ${file}`);
    mustHaveRead();
    const versionId = this.#write(name, file, current, null, meta);
    return { message: `已删除 ${name}/${file}（可撤销）`, versionId };
  }

  #checkSkillMeta(name, text) {
    const { meta } = parseSkillMd(text);
    if (meta.name !== name) throw new SkillError('不能改 SKILL.md 开头的 name');
    if (!meta.description) throw new SkillError('SKILL.md 开头的 description 不能删');
  }

  /** 用户在设置页的操作：新建或整体保存 SKILL.md，改 pinned / owner */
  saveByUser(name, text) {
    checkName(name);
    checkContent(text, SKILL_MD_MAX, 'SKILL.md');
    const { meta } = parseSkillMd(text);
    if (meta.name !== name) throw new SkillError('SKILL.md 开头要有 name，并且和技能名一致');
    const path = this.#path(name, 'SKILL.md');
    const before = this.#readText(path);
    return this.#write(name, 'SKILL.md', before, text, { by: 'user', sessionId: null });
  }

  setMeta(name, { pinned, owner }) {
    const path = this.#path(name, 'SKILL.md');
    const text = this.#readText(path);
    if (text === null) throw new SkillError(`没有叫「${name}」的技能`);
    const { meta, body } = parseSkillMd(text);
    const next = frontmatter({
      name,
      description: meta.description ?? '',
      owner: owner === undefined ? (meta.owner === 'user' ? 'user' : 'model') : owner === 'user' ? 'user' : 'model',
      pinned: pinned === undefined ? meta.pinned === 'true' : Boolean(pinned)
    }) + body;
    return this.#write(name, 'SKILL.md', text, next, { by: 'user', sessionId: null });
  }

  /** 归档（不删）：移到 .archive/<名字>-<时间> */
  archive(name) {
    const dir = this.#dir(name);
    if (!existsSync(join(dir, 'SKILL.md'))) throw new SkillError(`没有叫「${name}」的技能`);
    mkdirSync(this.archiveDir, { recursive: true });
    const target = join(this.archiveDir, `${name}-${this.now()}`);
    renameSync(dir, target);
    return target;
  }

  /** 归档里的技能：[{ id, name, archivedAt, description }]，新的在前 */
  archived() {
    let entries;
    try {
      entries = readdirSync(this.archiveDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const list = [];
    for (const entry of entries) {
      const match = /^(.+)-(\d{10,})$/.exec(entry.name);
      if (!entry.isDirectory() || !match) continue;
      const text = this.#readText(join(this.archiveDir, entry.name, 'SKILL.md'));
      if (text === null) continue;
      list.push({ id: entry.name, name: match[1], archivedAt: Number(match[2]), description: this.#summary(match[1], text).description });
    }
    return list.sort((a, b) => b.archivedAt - a.archivedAt);
  }

  /** 从归档恢复；恢复算一次使用（不然第二天又被整理员归档）。同名技能已存在时拒绝。 */
  restore(id) {
    const item = this.archived().find((entry) => entry.id === id);
    if (!item) throw new SkillError('归档里没有这一项');
    const target = this.#dir(item.name);
    if (existsSync(target)) throw new SkillError(`已经有叫「${item.name}」的技能了，先把它改名或归档再恢复`);
    renameSync(join(this.archiveDir, id), target);
    this.noteView(item.name);
    return { restored: item.name };
  }

  /**
   * 用户点「合并」：把 from 的正文接到 into 的 SKILL.md 末尾，附件一起搬过去，然后归档 from。
   * 每处写入都有版本；要退回就恢复 from、在版本记录里撤销 into 的那次改动。
   */
  merge(from, into) {
    if (from === into) throw new SkillError('不能把技能合并到它自己');
    const intoPath = this.#path(into, 'SKILL.md');
    const fromText = this.#readText(this.#path(from, 'SKILL.md'));
    const intoText = this.#readText(intoPath);
    if (fromText === null) throw new SkillError(`没有叫「${from}」的技能`);
    if (intoText === null) throw new SkillError(`没有叫「${into}」的技能`);
    const files = this.#files(from);
    const clash = files.filter((file) => this.#readText(this.#path(into, file)) !== null);
    if (clash.length) throw new SkillError(`两个技能有同名附件：${clash.join('、')}。先在其中一个里改名再合并`);
    const { body } = parseSkillMd(fromText);
    // 并进来的标题降一级，挂在「从…合并来的」下面
    const merged = body.trim().replace(/^(#{1,5})(?=\s)/gmu, '#$1');
    const next = `${intoText.replace(/\s*$/u, '')}\n\n## 从「${from}」合并来的\n\n${merged}\n`;
    checkContent(next, SKILL_MD_MAX, `合并后的 ${into}/SKILL.md`);
    const meta = { by: 'user', sessionId: null, mergeFrom: from };
    const versionIds = [this.#write(into, 'SKILL.md', intoText, next, meta)];
    for (const file of files) {
      versionIds.push(this.#write(into, file, null, this.#readText(this.#path(from, file)), meta));
    }
    this.archive(from);
    return { merged: from, into, versionIds };
  }

  /** 整理员今天跑过没有（按本地日期） */
  curatorDue() {
    const last = this.curatorStatus().lastRunAt;
    return !last || new Date(last).toDateString() !== new Date(this.now()).toDateString();
  }

  /** { lastRunAt, archived: [{ name, at, lastUsedAt }] }（最近 50 条） */
  curatorStatus() {
    try {
      return JSON.parse(readFileSync(this.curatorPath, 'utf8'));
    } catch {
      return { lastRunAt: 0, archived: [] };
    }
  }

  /**
   * 整理员跑一次：模型自己的、没锁定的技能 90 天没用就归档（移到 .archive，可恢复）。
   * 30 天没用的「冷」技能不用动文件：list() / index() 按时间算出来。返回 { archived, cold, overlaps }。
   */
  curate() {
    const now = this.now();
    const archived = [];
    for (const skill of this.list()) {
      if (skill.owner !== 'model' || skill.pinned) continue;
      if (now - skill.lastUsedAt < ARCHIVE_DAYS * DAY) continue;
      this.archive(skill.name);
      archived.push({ name: skill.name, at: now, lastUsedAt: skill.lastUsedAt });
    }
    const rest = this.list();
    const status = this.curatorStatus();
    const log = { lastRunAt: now, archived: [...archived, ...(status.archived ?? [])].slice(0, CURATOR_LOG_KEEP) };
    mkdirSync(this.root, { recursive: true });
    writeFileSync(this.curatorPath, JSON.stringify(log), 'utf8');
    return {
      archived,
      cold: rest.filter((skill) => skill.state === 'cold').map((skill) => skill.name),
      overlaps: findOverlaps(rest)
    };
  }

  versions({ skill } = {}) {
    let files;
    try {
      files = readdirSync(this.versionDir).filter((file) => file.endsWith('.json')).sort().reverse();
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const list = [];
    for (const file of files) {
      try {
        const entry = JSON.parse(readFileSync(join(this.versionDir, file), 'utf8'));
        if (skill && entry.skill !== skill) continue;
        list.push(entry);
      } catch {
        // 坏记录跳过
      }
      if (list.length >= 100) break;
    }
    return list;
  }

  version(id) {
    if (typeof id !== 'string' || !/^skv_[a-z0-9]+_[0-9a-f]{8}$/.test(id)) throw new SkillError('版本编号不对');
    try {
      return JSON.parse(readFileSync(join(this.versionDir, `${id}.json`), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') throw new SkillError('没有这个版本记录（可能太旧被清理了）');
      throw error;
    }
  }

  /** 撤销某次改动：文件现在必须还是那次改完的样子，否则拒绝（避免盖掉后来的改动） */
  revert(id) {
    const entry = this.version(id);
    const path = this.#path(entry.skill, entry.file);
    const current = this.#readText(path);
    if (current !== entry.after) throw new SkillError('这个文件在那次之后又改过，不能直接撤销；到设置页「技能」里看版本记录再处理');
    if (entry.file === 'SKILL.md' && entry.before === null) {
      // 撤销「新建」：整个技能目录归档，附件一起走
      this.archive(entry.skill);
      this.#record({ skill: entry.skill, file: entry.file, before: current, after: null, by: 'user', sessionId: null, revertOf: id });
      return { reverted: id, archived: true };
    }
    const versionId = this.#write(entry.skill, entry.file, current, entry.before, { by: 'user', sessionId: null, revertOf: id });
    return { reverted: id, versionId };
  }

  /** 使用记录（给界面和第 3 步的整理员）：{ 名字: { views, lastViewedAt } } */
  noteView(name) {
    try {
      const usage = this.#usage();
      const item = usage[name] ?? { views: 0, lastViewedAt: 0 };
      usage[name] = { views: item.views + 1, lastViewedAt: this.now() };
      mkdirSync(this.root, { recursive: true });
      writeFileSync(this.usagePath, JSON.stringify(usage), 'utf8');
    } catch {
      // 统计失败不影响读技能
    }
  }

  #usage() {
    try {
      return JSON.parse(readFileSync(this.usagePath, 'utf8'));
    } catch {
      return {};
    }
  }

  usage() {
    return this.#usage();
  }
}
