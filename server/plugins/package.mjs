import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkManifest, isObject, issue, PluginError } from './manifest.mjs';
import { readZip } from './zip.mjs';

export const MAX_STAGE_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_RENDER_JSON_BYTES = 256 * 1024;
const MAX_FILES = 200;
const MAX_DEPTH = 8;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 5 * MAX_FILE_BYTES;
const devices = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i;

export function normalizePath(value, field, depth = MAX_DEPTH) {
  if (typeof value !== 'string' || !value || value !== value.toWellFormed()
      || Buffer.byteLength(value) > 1024 || /[\x00-\x1f\x7f-\x9f:<>"|?*]/.test(value)) {
    throw new PluginError('pluginPathInvalid', 400, { field, value: typeof value === 'string' ? value.slice(0, 160) : '' });
  }
  const parts = value.split(/[\\/]/);
  for (const part of parts) {
    if (!part || /[. ]$/.test(part) || Buffer.byteLength(part) > 255
        || devices.test(part.split('.')[0].trimEnd())) {
      throw new PluginError('pluginPathInvalid', 400, { field, value });
    }
  }
  if (parts.length > depth) throw new PluginError('pluginPathDepth', 400, { field, limit: depth });
  return parts.join('/');
}

function collectPackage(entries, generic) {
  const paths = new Map();
  const files = new Map();
  const errors = [];
  for (const [path, data] of entries) {
    const parts = path.split('/');
    if (parts.length > MAX_DEPTH) {
      errors.push(issue('pluginPathDepth', { field: path, limit: MAX_DEPTH }));
      continue;
    }
    let prefix = '';
    for (const [index, part] of parts.entries()) {
      prefix += index === 0 ? part : `/${part}`;
      const key = prefix.toUpperCase().normalize('NFC');
      const isFile = index === parts.length - 1;
      const previous = paths.get(key);
      if (previous && (previous.path !== prefix || previous.isFile || isFile)) {
        errors.push(issue('pluginFileConflict', { value: path }));
        break;
      }
      paths.set(key, { path: prefix, isFile });
    }
    files.set(path, data);
  }
  if (errors.length) throw new PluginError('pluginInvalid', 400, {}, errors);

  const { manifest, templates, profiles, mcp } = checkManifest(files, normalizePath, generic);
  const hash = createHash('sha256');
  for (const path of [...files.keys()].sort()) {
    hash.update(createHash('sha256').update(path).update('\0').update(files.get(path)).digest());
  }
  const digest = hash.digest('hex');
  return { files, manifest, templates, profiles, mcp, digest, fingerprint: digest.slice(0, 16) };
}

export function readUpload(body, generic) {
  if (!isObject(body) || Object.keys(body).some((key) => key !== 'files')) {
    throw new PluginError('pluginShape', 400, { field: '{ files }' });
  }
  if (!Array.isArray(body.files) || !body.files.length || body.files.length > MAX_FILES) {
    throw new PluginError('pluginInvalid', 400, {}, [issue('pluginFileCount')]);
  }
  const entries = [];
  const errors = [];
  let total = 0;
  for (const [index, entry] of body.files.entries()) {
    const field = `files[${index}]`;
    try {
      if (!isObject(entry) || Object.keys(entry).some((key) => key !== 'path' && key !== 'base64')) {
        throw new PluginError('pluginShape', 400, { field });
      }
      const path = normalizePath(entry.path, `${field}.path`, MAX_DEPTH + 1);
      const encoded = entry.base64;
      if (typeof encoded !== 'string') throw new PluginError('pluginBase64', 400, { field });
      if (encoded.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) {
        throw new PluginError('pluginFileSize', 400, { field });
      }
      const data = Buffer.from(encoded, 'base64');
      if (data.length > MAX_FILE_BYTES) throw new PluginError('pluginFileSize', 400, { field });
      if (data.toString('base64') !== encoded) throw new PluginError('pluginBase64', 400, { field });
      total += data.length;
      if (total <= MAX_TOTAL_BYTES) entries.push([path, data]);
    } catch (error) {
      if (!(error instanceof PluginError)) throw error;
      errors.push(error.diagnostic);
    }
  }
  if (total > MAX_TOTAL_BYTES) errors.push(issue('pluginTotalSize'));
  if (errors.length) throw new PluginError('pluginInvalid', 400, {}, errors);

  return collectUpload(entries, generic);
}

export function readZipUpload(body, generic) {
  if (!isObject(body) || Object.keys(body).some((key) => key !== 'base64')) {
    throw new PluginError('pluginShape', 400, { field: '{ base64 }' });
  }
  const { base64 } = body;
  if (typeof base64 !== 'string') throw new PluginError('pluginBase64', 400, { field: 'base64' });
  if (base64.length > Math.ceil(MAX_TOTAL_BYTES / 3) * 4) throw new PluginError('pluginZipSize');
  const zip = Buffer.from(base64, 'base64');
  if (zip.length > MAX_TOTAL_BYTES) throw new PluginError('pluginZipSize');
  if (zip.toString('base64') !== base64) throw new PluginError('pluginBase64', 400, { field: 'base64' });

  const entries = [];
  for (const [path, data] of readZip(zip, {
    maxFiles: MAX_FILES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES
  })) {
    const normalized = normalizePath(data === null ? path.slice(0, -1) : path, 'path', MAX_DEPTH + 1);
    if (data !== null) entries.push([normalized, data]);
  }
  return collectUpload(entries, generic);
}

function collectUpload(entries, generic) {
  if (!entries.length) throw new PluginError('pluginInvalid', 400, {}, [issue('pluginFileCount')]);
  const root = entries[0][0].split('/')[0] + '/';
  const stripRoot = !entries.some(([path]) => path === 'plugin.json') && entries.every(([path]) => path.startsWith(root));
  return collectPackage(stripRoot ? entries.map(([path, data]) => [path.slice(root.length), data]) : entries, generic);
}

export function writePackage(directory, files) {
  for (const [path, data] of files) {
    const target = join(directory, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data, { flag: 'wx' });
  }
}

// 只读宿主管理的包目录，重新核对已预览或已安装的文件内容。
export function readPackage(directory, generic) {
  const entries = [];
  let total = 0;
  let count = 0;
  const walk = (dir, prefix, depth) => {
    if (depth > MAX_DEPTH || !lstatSync(dir).isDirectory()) throw new Error('Invalid package directory');
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (++count > MAX_FILES * MAX_DEPTH) throw new Error('Too many package entries');
      const path = normalizePath(prefix + entry.name, 'path');
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file, path + '/', depth + 1);
      } else {
        const stat = lstatSync(file);
        total += stat.size;
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES || entries.length >= MAX_FILES) {
          throw new Error('Invalid package file');
        }
        entries.push([path, readFileSync(file)]);
      }
    }
  };
  walk(directory, '', 1);
  return collectPackage(entries, generic);
}
