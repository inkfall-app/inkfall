import { readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { readGgufArchitecture } from './gguf.mjs';

// Linux 上 Demo 和 demo 是两个文件
const sameCase = (text) => process.platform === 'linux' ? text : text.toLowerCase();

const nonChatArchitectures = new Set(['clip', 'dflash']);
let architectureCache = new Map();

async function isChatModel(file, cache) {
  let cached = cache.get(file.path);
  if (cached?.mtimeMs !== file.mtimeMs || cached.size !== file.sizeBytes) {
    try {
      const architecture = await readGgufArchitecture(file.path, file.sizeBytes);
      cached = { mtimeMs: file.mtimeMs, size: file.sizeBytes, architecture };
      cache.set(file.path, cached);
    } catch {
      // 读不到架构时沿用文件名筛选。
      return true;
    }
  }
  return !nonChatArchitectures.has(cached.architecture);
}

function isMissing(error) {
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

async function* walkGguf(current, signal, depth = 0) {
  signal?.throwIfAborted();
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw new Error(`无法扫描模型目录 ${current}：${error.message}`);
  }

  // 串行遍历，不跟随符号链接或目录联接。
  for (const entry of entries) {
    signal?.throwIfAborted();
    const path = join(current, entry.name);

    if (entry.isSymbolicLink()) continue;

    if (entry.isDirectory()) {
      if (depth < 2) {
        yield* walkGguf(path, signal, depth + 1);
      }
      continue;
    }

    if (entry.isFile() && /\.gguf$/i.test(entry.name)) yield { path, name: entry.name };
  }
}

export async function countGgufFiles(dir, signal) {
  if (!dir) return 0;
  let count = 0;
  for await (const _file of walkGguf(resolve(dir), signal)) {
    count++;
  }
  return count;
}

export async function rescanModels(dir, signal) {
  architectureCache = new Map();
  return listModels(dir, signal);
}

export async function listModels(dir, signal) {
  if (!dir) return [];
  const cache = architectureCache;
  const files = [];
  for await (const { path, name } of walkGguf(resolve(dir), signal)) {
    if (/mmproj/i.test(name)) continue;
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      if (isMissing(error)) continue;
      throw new Error(`无法读取模型文件信息 ${path}：${error.message}`);
    }
    if (!info.isFile()) continue;
    files.push({
      path, name, sizeBytes: info.size, mtimeMs: info.mtimeMs, mtime: info.mtime.toISOString()
    });
  }

  const models = [];
  const groups = new Map();

  for (const file of files) {
    signal?.throwIfAborted();
    const match = /^(.*)-(\d+)-of-(\d+)\.gguf$/i.exec(file.name);

    if (!match) {
      if (await isChatModel(file, cache)) models.push(file);
      continue;
    }

    const part = Number(match[2]);
    const total = Number(match[3]);

    if (!Number.isSafeInteger(part) ||
        !Number.isSafeInteger(total) ||
        part < 1 ||
        total < 1 ||
        part > total) {
      continue;
    }

    const key = JSON.stringify([
      sameCase(dirname(file.path)),
      sameCase(match[1]),
      total
    ]);

    let group = groups.get(key);
    if (!group) {
      group = { first: null, sizeBytes: 0 };
      groups.set(key, group);
    }

    group.sizeBytes += file.sizeBytes;
    if (part === 1) group.first = file;
  }

  for (const group of groups.values()) {
    signal?.throwIfAborted();
    if (group.first && await isChatModel(group.first, cache)) {
      models.push({
        ...group.first,
        sizeBytes: group.sizeBytes
      });
    }
  }

  models.sort((a, b) =>
    a.name.localeCompare(b.name, 'zh-CN', {
      numeric: true,
      sensitivity: 'base'
    }) || a.path.localeCompare(b.path)
  );

  return models.map(({ mtimeMs, ...model }) => model);
}
