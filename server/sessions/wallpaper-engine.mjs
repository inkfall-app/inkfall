import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { SessionInputError } from './store.mjs';
import { VIDEO_TYPES } from './wallpaper.mjs';

const exec = promisify(execFile);
const WORKSHOP_APP_ID = '431960';
const PREVIEW_TYPES = new Map([
  ['.gif', 'image/gif'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png']
]);

async function findSteamPath() {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await exec('reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'],
      { windowsHide: true, encoding: 'buffer', timeout: 3000 });
    const output = stdout.toString(stdout.includes(0) ? 'utf16le' : 'utf8');
    return /^[ \t]*SteamPath[ \t]+REG_(?:EXPAND_)?SZ[ \t]+([^\r\n]+)/im.exec(output)?.[1].trim() ?? null;
  } catch {
    return null;
  }
}

function libraryPaths(text) {
  // Ignore comments and parse key/value pairs so values containing "path" are not mistaken for keys.
  const paths = [];
  let depth = 0;
  let key;
  for (const [token] of text.matchAll(/\/\/[^\r\n]*|"(?:\\.|[^"\\])*"|[{}]|[^\s"{}]+/g)) {
    if (token.startsWith('//')) continue;
    if (token === '{' || token === '}') {
      depth += token === '{' ? 1 : -1;
      key = undefined;
      continue;
    }
    const value = token.startsWith('"') ? token.slice(1, -1).replace(/\\([\\"])/g, '$1') : token;
    if (key === undefined) {
      key = value.toLowerCase();
      continue;
    }
    if (((depth === 2 && key === 'path') || (depth === 1 && /^\d+$/.test(key))) && isAbsolute(value)) {
      paths.push(value);
    }
    key = undefined;
  }
  return paths;
}

async function workshopRoots(locateSteam = findSteamPath) {
  const steam = await locateSteam();
  if (!steam || !isAbsolute(steam)) return [];
  const vdf = await readFile(join(steam, 'steamapps', 'libraryfolders.vdf'), 'utf8').catch(() => '');
  const roots = new Set();
  for (const library of new Set([steam, ...libraryPaths(vdf)].map((path) => resolve(path)))) {
    const root = await realpath(join(library, 'steamapps', 'workshop', 'content', WORKSHOP_APP_ID)).catch(() => null);
    if (root && (await stat(root).catch(() => null))?.isDirectory()) roots.add(root);
  }
  return [...roots];
}

async function projectFile(directory, name) {
  if (typeof name !== 'string' || !name || win32.isAbsolute(name) || /[:\0]/.test(name)) return null;
  const segments = name.split(/[\\/]/);
  if (segments.includes('..')) return null;
  const path = await realpath(join(directory, ...segments)).catch(() => null);
  if (!path) return null;
  const local = relative(directory, path);
  if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) return null;
  const file = await stat(path).catch(() => null);
  return file?.isFile() ? { path, size: file.size } : null;
}

async function readProject(root, id) {
  const directory = await realpath(join(root, id)).catch(() => null);
  if (!directory || relative(root, directory) !== id) return null;
  const manifest = await projectFile(directory, 'project.json');
  if (!manifest) return null;
  try {
    const project = JSON.parse((await readFile(manifest.path, 'utf8')).replace(/^\uFEFF/, ''));
    const type = typeof project?.type === 'string' ? project.type.toLowerCase() : '';
    return type ? { directory, project, type } : null;
  } catch {
    return null;
  }
}

async function projectMedia(entry, property, types) {
  const name = entry.project[property];
  if (typeof name !== 'string') return null;
  const mime = types.get(extname(name).toLowerCase());
  if (!mime) return null;
  const file = await projectFile(entry.directory, name);
  return file ? { ...file, mime } : null;
}

export async function listEngineWallpapers(locateSteam) {
  const roots = await workshopRoots(locateSteam);
  const items = [];
  const unsupported = { scene: 0, web: 0, other: 0 };
  const seen = new Set();
  for (const root of roots) {
    const ids = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const id of ids) {
      if (!id.isDirectory() || !/^\d+$/.test(id.name) || seen.has(id.name)) continue;
      const entry = await readProject(root, id.name);
      if (!entry) continue;
      if (entry.type !== 'video') {
        unsupported[entry.type === 'scene' || entry.type === 'web' ? entry.type : 'other']++;
        seen.add(id.name);
        continue;
      }
      const video = await projectMedia(entry, 'file', VIDEO_TYPES);
      if (!video) continue;
      const preview = await projectMedia(entry, 'preview', PREVIEW_TYPES);
      items.push({
        id: id.name,
        title: typeof entry.project.title === 'string' && entry.project.title.trim() ? entry.project.title : id.name,
        size: video.size,
        hasPreview: Boolean(preview)
      });
      seen.add(id.name);
    }
  }
  items.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  return { found: roots.length > 0, items, unsupported };
}

export async function engineWallpaperMedia(id, action, locateSteam) {
  if (!/^\d+$/.test(id)) throw new SessionInputError('壁纸编号必须为纯数字');
  for (const root of await workshopRoots(locateSteam)) {
    const entry = await readProject(root, id);
    if (entry?.type !== 'video') continue;
    const video = await projectMedia(entry, 'file', VIDEO_TYPES);
    if (!video) continue;
    return action === 'preview' ? projectMedia(entry, 'preview', PREVIEW_TYPES) : video;
  }
  return null;
}
