import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, parse, resolve } from 'node:path';

// 给"选工作区文件夹"用的目录浏览：只列子文件夹的名字，不列文件、不读任何内容。

const MAX_DIRS = 500;

export class FsBrowseError extends Error {}

/** Windows 上列出存在的盘符；其他系统只有根目录。 */
async function roots() {
  if (process.platform !== 'win32') return ['/'];
  const found = [];
  await Promise.all('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async (letter) => {
    try {
      await stat(`${letter}:\\`);
      found.push(`${letter}:\\`);
    } catch {
      // 没有这个盘
    }
  }));
  return found.sort();
}

/**
 * path 为空：返回起点（用户主目录 + 各盘符 / 根目录）。
 * path 为完整路径：返回它下面的子文件夹（按名字排序，不含隐藏的），以及上一级。
 */
export async function listDirs(path) {
  if (path === undefined || path === '') {
    return { path: '', parent: null, home: homedir(), roots: await roots(), dirs: [] };
  }
  if (typeof path !== 'string' || path.includes('\0') || !isAbsolute(path)) {
    throw new FsBrowseError('要写完整路径');
  }
  const full = resolve(path);
  let entries;
  try {
    entries = await readdir(full, { withFileTypes: true });
  } catch (error) {
    throw new FsBrowseError(
      error.code === 'ENOENT' ? `找不到这个文件夹：${full}`
        : error.code === 'ENOTDIR' ? `这不是文件夹：${full}`
          : error.code === 'EACCES' || error.code === 'EPERM' ? `没有权限打开：${full}`
            : `打不开这个文件夹：${full}`
    );
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.startsWith('$'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  return {
    path: full,
    // 已经在盘符 / 根目录时没有上一级，回到起点
    parent: parse(full).root === full ? '' : dirname(full),
    dirs: names.slice(0, MAX_DIRS),
    truncated: names.length > MAX_DIRS,
    total: names.length
  };
}
