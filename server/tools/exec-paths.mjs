import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { ToolError } from './files.mjs';
import { extras } from '../extras.mjs';

export const FILE_BYTES = 1024 * 1024;
export const NEW_DIRECTORY_DEPTH = 8;
export const NEW_DIRECTORY_COUNT = 16;
export const directoryDepthError = `每次最多新建 ${NEW_DIRECTORY_DEPTH} 层目录`;
export const directoryCountError = `每次最多新建 ${NEW_DIRECTORY_COUNT} 个目录`;
const STAGING_PREFIX = '.workbench-exec-';
const CONTROL_NAMES = new Set([
  '.git', '.hg', '.svn', '.agents', '.agent', '.codex', '.claude', '.cursor', '.opencode', '.workbench', '.vscode',
  '.github', '.husky', 'agents.md', 'claude.md', '.mcp.json', '.ssh', '.aws', '.gnupg',
  '.npmrc', '.pypirc', '.netrc', '_netrc', 'config.local.json', 'config.default.json',
  'auth.json', 'credentials', 'credentials.json', 'secrets', 'secrets.json', 'secrets.txt',
  'llama-api-key', 'workbench.db', 'mcp-oauth', 'plugins', 'hooks',
  'profiles', 'execution', 'exec-config.json', 'exec-snapshots.sqlite'
]);
const DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9]|LPT[0-9])$/i;
const WINDOWS = process.platform === 'win32';
const BIGINT = { bigint: true };

export const fold = (name) => name.normalize('NFKC').toUpperCase();
const protectedNames = new Set([...CONTROL_NAMES, ...extras.protectedNames].map(fold));
const protectedPrefixes = extras.protectedPrefixes.map(fold);
const identity = (stat) => `${stat.dev}:${stat.ino}`;
const version = (stat) => `${identity(stat)}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.mode}`;
const reject = (reason) => { throw new ToolError(reason); };
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function under(root, full) {
  const rel = relative(root, full);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function protectedName(name) {
  const key = fold(name);
  return protectedNames.has(key) || protectedPrefixes.some((prefix) => key.startsWith(prefix)) || /^(?:\.ENV(?:\.|$)|\.WORKBENCH-EXEC-|WORKBENCH\.DB-|EXEC-SNAPSHOTS\.SQLITE-)/.test(key) ||
    /(?:^|[._-])(?:CREDENTIALS?|SECRETS?|(?:API|PRIVATE)[_-]?KEYS?|PASSWORDS?|TOKENS?)(?:[._-]|$)|\.(?:PEM|KEY|PFX|P12|KDBX)$/.test(key);
}

export function stagingName(id) {
  return `${STAGING_PREFIX}${id}.tmp`;
}

export function privateExecPath(full, dataDir) {
  return full.split(sep).some((name) => fold(name).startsWith(fold(STAGING_PREFIX))) ||
    Boolean(dataDir && under(dataDir, full));
}

export function pathParts(input) {
  if (typeof input !== 'string' || !input || Buffer.byteLength(input) > 1024 || !input.isWellFormed()) {
    reject('需要有效的工作区相对路径（最多 1024 字节）');
  }
  const parts = input.split(/[\\/]/);
  for (const name of parts) {
    const key = fold(name);
    if (!name || key === '.' || key === '..' || /[<>:"|?*\\/\p{Cc}\p{Cf}]/u.test(key) || /[ .]$/.test(key) ||
        name !== name.normalize('NFC') || DEVICE.test(key.split('.')[0].trimEnd())) {
      reject('路径含绝对路径、..、设备名、数据流名或不安全的路径片段');
    }
    if (protectedName(name)) reject('目标位于保护路径');
  }
  return parts;
}

export async function exactEntry(parent, name, check) {
  const key = fold(name);
  let found = false;
  let similar = false;
  const dir = await opendir(parent);
  for await (const entry of dir) {
    check();
    if (fold(entry.name) !== key) continue;
    // Linux 上 README 和 readme 可以并存：名字完全一致的那个在，就用它
    if (process.platform === 'linux' && entry.name !== name) {
      similar = true;
      continue;
    }
    if (entry.name !== name || found) reject('路径存在大小写或 Unicode 规范化冲突');
    // Windows directory entries expose reparse points even when lstat follows their tag.
    if (entry.isSymbolicLink()) reject('拒绝链接或重解析路径');
    found = true;
  }
  // 只有写法相近的：多半是写错了，不另建一个
  if (!found && similar) reject('路径存在大小写或 Unicode 规范化冲突');
  return found;
}

export async function localStat(full) {
  const stat = await lstat(full, BIGINT);
  if (stat.isSymbolicLink() || stat.ino === 0n || await realpath(full) !== full) {
    reject('拒绝链接、重解析路径或无法确认身份的文件');
  }
  return stat;
}

export function execLocation(workspace, parts, protectedPaths) {
  if (!workspace || !isAbsolute(workspace) || (WINDOWS && !/^[a-z]:[\\/]/i.test(workspace))) {
    reject('写入需要本机工作区');
  }
  let root = resolve(workspace);
  if (WINDOWS) root = root[0].toUpperCase() + root.slice(1);
  const anchor = parse(root).root;
  if (root === anchor || relative(homedir(), root) === '') reject('写入工作区必须是具体项目目录');
  const rootParts = relative(anchor, root).split(sep);
  if (rootParts.some(protectedName)) reject('工作区位于保护路径');
  const rel = parts.join('/');
  const full = join(root, ...parts);
  for (const protectedPath of protectedPaths) {
    if (under(protectedPath, full)) reject('目标位于保护路径');
  }
  return { root, anchor, rootParts, full, rel };
}

export async function inspectDirectory(workspace, parts, protectedPaths, check, allowMissing = false) {
  const location = execLocation(workspace, parts, protectedPaths);
  const { anchor, rootParts } = location;
  let dir = anchor;
  const dirs = [];
  let stat = await localStat(dir);
  const anchorStat = stat;
  if (!anchorStat.isDirectory()) reject('无法确认工作区所在卷');
  dirs.push(identity(anchorStat));
  const segments = [...rootParts, ...parts];
  let volume = anchorStat.dev;
  for (const [index, name] of segments.entries()) {
    check();
    if (!await exactEntry(dir, name, check)) {
      if (allowMissing && index >= rootParts.length) {
        // Windows 可能通过短文件名找到目录，即使清单里没有完全相符的名称。
        const alias = await localStat(join(dir, name)).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (alias) reject('路径存在别名或在检查期间发生变化');
        const start = index - rootParts.length;
        const missing = parts.slice(start).map((_, offset) => parts.slice(0, start + offset + 1).join('/'));
        if (missing.length > NEW_DIRECTORY_DEPTH) reject(directoryDepthError);
        if (missing.length > NEW_DIRECTORY_COUNT) reject(directoryCountError);
        return { ...location, dirs, stat: null, missing };
      }
      const error = new ToolError('工作区或父目录不存在');
      error.code = 'ENOENT';
      throw error;
    }
    dir = join(dir, name);
    stat = await localStat(dir);
    // Linux / macOS 的 /home、/tmp 常是单独的分区，走到工作区为止允许换卷；工作区里面仍须同卷。
    const crossing = !WINDOWS && index < rootParts.length;
    if (!stat.isDirectory() || (!crossing && stat.dev !== volume)) reject('父路径不是同一卷上的普通目录');
    volume = stat.dev;
    dirs.push(identity(stat));
  }
  return { ...location, dirs, stat, missing: [] };
}

export async function inspectPath(workspace, input, protectedPaths, check, allowMissing = false) {
  const parts = pathParts(input);
  const location = execLocation(workspace, parts, protectedPaths);
  const { root, full, rel } = location;
  const { full: dir, dirs, stat: parentStat, missing } = await inspectDirectory(workspace, parts.slice(0, -1), protectedPaths, check, allowMissing);
  if (missing.length) return { root, full, rel, parent: dir, dirs, stat: null, missing };
  const name = parts.at(-1);
  const found = await exactEntry(dir, name, check);
  const stat = await localStat(full).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (found !== Boolean(stat)) reject('目标名称有别名或检查期间发生变化');
  if (stat && (!stat.isFile() || stat.dev !== parentStat.dev)) reject('目标不是同一卷上的普通文件');
  check();
  return { root, full, rel, parent: dir, dirs, stat, missing };
}

export function directoryId(stat) {
  return `${identity(stat)}:${stat.birthtimeNs}`;
}

export function fileId(stat) {
  return identity(stat);
}

export async function readVersion(target, check, maxBytes = FILE_BYTES) {
  if (!target.stat) return { state: null, stamp: null, bytes: null, mode: null };
  if (target.stat.nlink !== 1n) reject('拒绝多重硬链接');
  if (target.stat.size > BigInt(maxBytes)) reject(maxBytes === FILE_BYTES ? '文件超过 1 MiB' : '导入总大小超过 64 MiB');
  const file = await open(target.full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await file.stat(BIGINT);
    if (version(before) !== version(target.stat)) reject('冲突：文件在检查期间发生变化');
    const bytes = Buffer.alloc(Number(before.size));
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      check();
      const chunk = await file.read(bytes, bytesRead, Math.min(bytes.length - bytesRead, 1024 * 1024), bytesRead);
      if (!chunk.bytesRead) break;
      bytesRead += chunk.bytesRead;
    }
    const after = await file.stat(BIGINT);
    const current = await localStat(target.full);
    check();
    if (bytesRead !== bytes.length || version(after) !== version(before) || version(current) !== version(before)) {
      reject('冲突：文件在检查期间发生变化');
    }
    return {
      state: { id: identity(before), hash: digest(bytes), modified: String(before.mtimeNs) },
      stamp: version(before), bytes, mode: Number(before.mode & 0o777n)
    };
  } finally {
    await file.close();
  }
}

export async function syncParent(full) {
  if (WINDOWS) return;
  const dir = await open(dirname(full), 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
