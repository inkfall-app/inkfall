import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { isAbsolute, relative, resolve, sep } from 'node:path';

// 文件类只读工具。设计见 docs/design/05-工具循环.md。
// 只能读工作区文件夹里面的东西；截断一律明说（研究 02 实验 C）；不静默修改参数。

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_LINES = 200;
const MAX_CHARS = 20_000;
const MAX_DIR_ENTRIES = 200;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_FILES = 5000;
const MAX_SEARCH_COUNT = 1000;
const SEARCH_PAGE = 50;
const SNIPPET_CHARS = 200;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

export class ToolError extends Error {}
/** 工作台按规则拦下、没有执行（不是程序出错）：界面上显示灰色「没执行」 */
export class BlockedError extends ToolError {}

const display = (path) => (path === '' ? '.' : path.split(sep).join('/'));

function inside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 把模型给的相对路径解析成工作区里的真实路径。
 * 拒绝：绝对路径、盘符、用 .. 走出工作区、符号链接指向工作区外面。
 */
export async function resolveInWorkspace(workspace, input) {
  if (typeof input !== 'string' || input === '') throw new ToolError('path 不能为空');
  if (input.includes('\0')) throw new ToolError('path 含有非法字符');
  if (isAbsolute(input) || /^[a-zA-Z]:/.test(input) || input.startsWith('\\') || input.startsWith('/')) {
    throw new ToolError(`只接受工作区里的相对路径，不接受绝对路径：${input}`);
  }
  const root = await realpath(workspace);
  const target = resolve(root, input);
  if (!inside(root, target)) throw new ToolError(`路径超出了工作区：${input}`);

  let real;
  try {
    real = await realpath(target);
  } catch (error) {
    if (error.code === 'ENOENT') throw new ToolError(`不存在：${input}`);
    throw new ToolError(`无法访问：${input}`);
  }
  if (!inside(root, real)) throw new ToolError(`路径超出了工作区（符号链接指向外面）：${input}`);
  return { root, full: real, rel: display(relative(root, real)) };
}

function looksBinary(buffer) {
  return buffer.subarray(0, 8192).includes(0);
}

async function listDir(args, ctx) {
  const { full, rel } = await resolveInWorkspace(ctx.workspace, args.path);
  if (ctx.execFiles?.isPrivate(full)) throw new ToolError('这是工作台内部目录');
  if (!(await stat(full)).isDirectory()) throw new ToolError(`不是目录：${rel}`);
  const entries = (await readdir(full, { withFileTypes: true }))
    .filter((entry) => !ctx.execFiles?.isPrivate(resolve(full, entry.name)))
    .map((entry) => ({ name: entry.name, dir: entry.isDirectory() }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  if (entries.length === 0) return { content: `目录 ${rel} 是空的。` };
  const shown = entries.slice(0, MAX_DIR_ENTRIES);
  const content = shown.map((entry) => (entry.dir ? `${entry.name}/` : entry.name)).join('\n');
  const notes = shown.length < entries.length
    ? [`已显示前 ${shown.length} 项，共 ${entries.length} 项。其余请用 search_files 按内容查找`] : [];
  return { content, untrusted: true, source: `list_dir ${rel}`, notes };
}

async function readTextFile(full, rel, maxBytes = MAX_FILE_BYTES) {
  const info = await stat(full);
  if (info.isDirectory()) throw new ToolError(`这是目录，不是文件：${rel}（列目录请用 list_dir）`);
  if (info.size > maxBytes) {
    throw new ToolError(`文件太大（${info.size} 字节，上限 ${maxBytes}）：${rel}`);
  }
  const buffer = await readFile(full);
  if (looksBinary(buffer)) throw new ToolError(`不是文本文件：${rel}`);
  if (!isUtf8(buffer)) throw new ToolError(`不是有效的 UTF-8 文本：${rel}`);
  return buffer.toString('utf8');
}

async function readFileTool(args, ctx) {
  const { full, rel } = await resolveInWorkspace(ctx.workspace, args.path);
  if (ctx.execFiles?.isPrivate(full)) throw new ToolError('这是工作台内部文件');
  const text = await readTextFile(full, rel);
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const total = lines.length;
  if (total === 0) return { content: `文件 ${rel} 是空的。` };

  const offset = args.offset ?? 1;
  const limit = Math.min(args.limit ?? MAX_LINES, MAX_LINES);
  if (offset > total) throw new ToolError(`offset=${offset} 超出范围：${rel} 只有 ${total} 行`);

  const picked = [];
  let chars = 0;
  let cutLine = false;
  for (let index = offset - 1; index < total && picked.length < limit; index++) {
    let line = lines[index];
    if (chars + line.length > MAX_CHARS) {
      if (picked.length > 0) break;
      // 单独一行就超过上限：截断这一行并说明
      line = line.slice(0, MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '');
      cutLine = true;
    }
    picked.push(line);
    chars += line.length;
  }
  const end = offset - 1 + picked.length;
  const content = picked.join('');
  const notes = [];
  if (cutLine) notes.push(`第 ${offset} 行太长，只显示了前 ${MAX_CHARS} 个字`);
  if (offset > 1 || end < total) {
    notes.push(
      `已显示第 ${offset}-${end} 行，共 ${total} 行` +
      (end < total ? `。用 offset=${end + 1} 继续读取` : '')
    );
  }
  // 文件内容可能来自任何地方（克隆的仓库、下载的文件），和网页一样当外部资料（设计 09 第 2.5 项实验）
  return { content, untrusted: true, source: `read_file ${rel}`, notes };
}

async function* walk(dir, root, state, execFiles) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (state.files >= MAX_SEARCH_FILES) {
      state.capped = true;
      return;
    }
    const full = resolve(dir, entry.name);
    if (execFiles?.isPrivate(full)) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name.toLowerCase())) yield* walk(full, root, state, execFiles);
    } else if (entry.isFile()) {
      state.files += 1;
      yield full;
    }
    // 符号链接不跟：避免走出工作区
  }
}

function searchSnippet(line, lower, at, width) {
  if (line.length <= SNIPPET_CHARS) return { text: line, partial: false };
  // 小写转换可能扩展字符，先把命中区间对应回原文。
  let from = at;
  let to = at + width;
  if (line.length !== lower.length) {
    let original = 0;
    let folded = 0;
    for (const ch of line) {
      const next = folded + ch.toLowerCase().length;
      if (folded <= at && at < next) from = original;
      original += ch.length;
      if (next >= at + width) {
        to = original;
        break;
      }
      folded = next;
    }
  }
  // 优先显示命中文字。窗口边缘遇到一对代理码时只保留完整字符。
  const before = Math.min(60, Math.max(0, SNIPPET_CHARS - (to - from)));
  let start = Math.max(0, from - before);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(line[start])) start++;
  let end = Math.min(line.length, start + SNIPPET_CHARS);
  if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1])) end--;
  const text = (start > 0 ? '…' : '') + line.slice(start, end) + (line.length > end ? '…' : '');
  return { text, partial: to > end };
}

async function searchFiles(args, ctx) {
  const query = args.query;
  if (query.trim() === '') throw new ToolError('query 不能为空');
  if (/[\r\n]/.test(query)) throw new ToolError('这里只支持单行查询。请用一行中的关键词查找');
  if (/[\uD800-\uDFFF]/u.test(query)) throw new ToolError('查询含有不完整字符，请重新输入');
  const { root, full, rel } = await resolveInWorkspace(ctx.workspace, args.path ?? '.');
  if (ctx.execFiles?.isPrivate(full)) throw new ToolError('这是工作台内部目录');
  const target = await stat(full).catch(() => { throw new ToolError(`无法访问：${rel}`); });
  const single = target.isFile();
  if (!single && !target.isDirectory()) throw new ToolError('只接受普通文件或目录');
  if (rel.split('/').some(name => SKIP_DIRS.has(name.toLowerCase()))) {
    throw new ToolError('搜索范围不包含这个路径');
  }
  const needle = query.toLowerCase();
  const skip = args.skip ?? 0;

  const state = { files: 0, capped: false };
  const hits = [];
  let total = 0;
  let countCapped = false;
  let partialMatch = false;
  const targets = single ? [full] : walk(full, root, state, ctx.execFiles);
  outer: for await (const file of targets) {
    let text;
    if (single) {
      // 指定文件后不扩大范围。大小、编码等问题直接报告给调用方。
      try {
        text = await readTextFile(file, rel, MAX_SEARCH_FILE_BYTES);
      } catch (error) {
        if (error instanceof ToolError) throw error;
        throw new ToolError(`无法读取文件：${rel}`);
      }
    } else {
      try {
        const info = await stat(file);
        if (info.size > MAX_SEARCH_FILE_BYTES) continue;
        const buffer = await readFile(file);
        if (looksBinary(buffer)) continue;
        text = buffer.toString('utf8');
      } catch {
        continue;
      }
    }
    if (!text.toLowerCase().includes(needle)) continue;
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const lower = lines[index].toLowerCase();
      const at = lower.indexOf(needle);
      if (at === -1) continue;
      total += 1;
      if (total > skip && hits.length < SEARCH_PAGE) {
        const snippet = searchSnippet(lines[index], lower, at, needle.length);
        partialMatch ||= snippet.partial;
        hits.push(`${display(relative(root, file))}:${index + 1}: ${snippet.text}`);
      }
      if (total >= MAX_SEARCH_COUNT) {
        countCapped = true;
        break outer;
      }
    }
  }

  if (total === 0) {
    return {
      content: `在 ${rel} 里没有找到「${query}」（按字面匹配，不区分大小写；已跳过二进制和超过 1 MB 的文件）。` +
        (state.capped ? `\n[只扫描了前 ${MAX_SEARCH_FILES} 个文件，可能不全；请缩小 path]` : '')
    };
  }
  if (hits.length === 0 && (countCapped || state.capped)) {
    throw new ToolError(`已达扫描上限，找到至少 ${total} 处命中。跳过 ${skip} 处后无可显示内容，请缩小范围或补全关键词`);
  }
  if (hits.length === 0) throw new ToolError(`skip=${skip} 超出范围：一共只有 ${total} 处命中`);
  const shownEnd = skip + hits.length;
  const notes = [`第 ${skip + 1}-${shownEnd} 处，共 ${countCapped || state.capped ? `至少 ${total}` : total} 处命中`];
  if (partialMatch) notes.push('本页有匹配内容过长，仅展示开头。请按行号核对原文');
  if (shownEnd < total) notes.push(`用 skip=${shownEnd} 看后面的`);
  if (state.capped) notes.push(`只扫描了前 ${MAX_SEARCH_FILES} 个文件，可能不全`);
  // 命中片段是文件原文，同 read_file 当外部资料
  return { content: hits.join('\n'), untrusted: true, source: `search_files ${rel} ${query}`, notes: [notes.join('；')] };
}

export const fileTools = [
  {
    name: 'list_dir',
    group: 'files',
    core: true,
    readOnly: true,
    capability: 'read',
    description:
      '列出工作区里某个目录下的文件和子目录（子目录名以 / 结尾）。想知道有哪些文件时用。' +
      '只列一层，不递归；不返回文件内容（读内容用 read_file，按内容找文件用 search_files）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区里的相对路径。根目录写 "."，例如 "docs" 或 "src/utils"' }
      },
      required: ['path']
    },
    run: listDir
  },
  {
    name: 'read_file',
    group: 'files',
    core: true,
    readOnly: true,
    capability: 'read',
    description:
      '读取工作区里一个文本文件的内容。一次最多返回 200 行；文件更长时结果末尾会写明总行数和继续读取用的 offset。' +
      '仅支持 UTF-8 文本，不能读目录、图片等二进制文件、超过 5 MB 的文件。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区里的相对路径，例如 "docs/ROADMAP.md"' },
        offset: { type: 'integer', minimum: 1, description: '从第几行开始读，第一行是 1。不写就从头读' },
        limit: { type: 'integer', minimum: 1, description: '读多少行，最多 200。不写就是 200' }
      },
      required: ['path']
    },
    run: readFileTool
  },
  {
    name: 'search_files',
    group: 'files',
    core: true,
    readOnly: true,
    capability: 'read',
    description:
      '在工作区的文件内容里查找一段文字，返回"文件:行号: 片段"的列表。需要在一个文件或目录中按内容定位时用。' +
      '按字面匹配、不区分大小写，不支持正则；不搜文件名；跳过 .git、node_modules、二进制文件和超过 1 MB 的文件。' +
      '一次最多返回 50 处，结果末尾会写明总数和翻页用的 skip。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找的文字，例如 "contextLength" 或 "端口"' },
        path: { type: 'string', description: '相对路径。填文件只搜该文件，填目录只搜该目录及其子目录。不写就是整个工作区' },
        skip: { type: 'integer', minimum: 0, description: '跳过前多少处命中，用来翻页。不写就是 0' }
      },
      required: ['query']
    },
    run: searchFiles
  }
];
