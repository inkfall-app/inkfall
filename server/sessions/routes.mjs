import { createReadStream } from 'node:fs';
import { forgetReceipts } from '../tools/stopped-receipts.mjs';
import { SessionInputError, sessionTag } from './store.mjs';
import { engineWallpaperMedia, listEngineWallpapers } from './wallpaper-engine.mjs';
import {
  MAX_WALLPAPER_VIDEO_BYTES, WALLPAPER_ASSET, deleteWallpaper, isWallpaperVideo,
  pipeWallpaper, saveWallpaperImage, saveWallpaperVideo, serveWallpaperVideo, wallpaperInfo
} from './wallpaper.mjs';

// 会话存储接口：/api/sessions*、/api/files/*、/api/staging*。
// 这些接口自己读请求体（会话 JSON 和附件原件远超通用 JSON 的 64 KB 上限）。

export const MAX_SESSION_BYTES = 16 * 1024 * 1024;
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_WALLPAPER_BYTES = 16 * 1024 * 1024;
// 不收 SVG：SVG 能带脚本，而这个地址会被浏览器直接当图片打开
const WALLPAPER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']);

export function isSessionPath(pathname) {
  return /^\/api\/(sessions|files|staging|search|wallpaper)(\/|$)/.test(pathname);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let done = false;
    const fail = (error) => {
      if (done) return;
      done = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > limit) {
        fail(new SessionInputError(`请求体不能超过 ${Math.round(limit / 1024 / 1024)} MB`, 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', () => fail(new SessionInputError('读取请求体失败')));
    req.on('close', () => {
      if (!req.complete) fail(new SessionInputError('请求体未完整接收'));
    });
  });
}

async function readJson(req, limit = MAX_SESSION_BYTES) {
  const body = await readBody(req, limit);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new SessionInputError('请求体必须是有效 JSON');
  }
}

function send(res, statusCode, value, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  if (value === undefined) {
    res.writeHead(statusCode, headers);
    res.end();
    return;
  }
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  res.writeHead(statusCode, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store'
  });
  res.end(body);
}

function decodeId(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new SessionInputError('路径里的 id 编码不合法');
  }
}

function methodNotAllowed(res, allowed) {
  // 请求体已不需要，丢弃即可
  send(res, 405, { error: `此接口仅支持 ${allowed.join(' / ')}` }, { allow: allowed.join(', ') });
}

/** 处理会话存储接口。调用前已确认 isSessionPath(pathname)。 */
export async function handleSessionApi(req, res, pathname, store, options = {}) {
  try {
    const query = new URL(req.url ?? '', 'http://localhost').searchParams;
    await route(req, res, pathname, store, query, options);
  } catch (error) {
    req.resume();
    if (error instanceof SessionInputError) {
      send(res, error.statusCode, { error: error.message },
        error.statusCode === 413 ? { connection: 'close' } : {});
      return;
    }
    console.error(`会话存储失败：${error.message}`);
    send(res, 500, { error: `会话存储失败：${error.message}` });
  }
}

async function routeWallpaper(req, res, parts, store, query, {
  dataDir, findSteamPath, maxVideoBytes = MAX_WALLPAPER_VIDEO_BYTES
}) {
  const [resource, id, action] = parts;
  const { method } = req;
  const missing = () => send(res, 404, { error: '找不到壁纸或接口' });
  if (resource === 'info' && parts.length === 1) {
    if (method !== 'GET') return methodNotAllowed(res, ['GET']);
    return send(res, 200, { wallpaper: wallpaperInfo(store, dataDir) });
  }
  if (resource === 'engine') {
    if (parts.length === 1) {
      if (method !== 'GET') return methodNotAllowed(res, ['GET']);
      return send(res, 200, await listEngineWallpapers(findSteamPath));
    }
    if (parts.length !== 3 || (action !== 'preview' && action !== 'use')) return missing();
    const allowed = action === 'preview' ? 'GET' : 'POST';
    if (method !== allowed) return methodNotAllowed(res, [allowed]);
    const media = await engineWallpaperMedia(id, action, findSteamPath);
    if (!media) return missing();
    if (action === 'use') {
      req.resume();
      const wallpaper = await saveWallpaperVideo(store, dataDir, media.mime,
        () => createReadStream(media.path), maxVideoBytes, media.size);
      return send(res, 200, { wallpaper });
    }
    res.writeHead(200, {
      'content-type': media.mime,
      'content-length': media.size,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff'
    });
    return pipeWallpaper(createReadStream(media.path), res);
  }
  if (parts.length !== 0) return missing();
  if (method === 'GET') {
    const info = store.assetInfo(WALLPAPER_ASSET);
    if (!info) return missing();
    const version = query.get('v');
    if (isWallpaperVideo(info.mime)) {
      if (!(await serveWallpaperVideo(req, res, store, dataDir, info, version))) return missing();
      return;
    }
    if (req.headers.range && version !== null && version !== String(info.updatedAt)) return missing();
    const asset = store.loadAsset(WALLPAPER_ASSET);
    res.writeHead(200, {
      'content-type': asset.mime,
      'content-length': asset.data.length,
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff'
    });
    res.end(asset.data);
    return;
  }
  if (method === 'PUT') {
    const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (isWallpaperVideo(mime)) {
      const wallpaper = await saveWallpaperVideo(store, dataDir, mime, () => req, maxVideoBytes,
        Number(req.headers['content-length']));
      return send(res, 200, { wallpaper });
    }
    if (!WALLPAPER_TYPES.has(mime)) {
      throw new SessionInputError('壁纸只支持 JPEG、PNG、WebP、AVIF、GIF 图片及 MP4、WebM 视频', 415);
    }
    const data = await readBody(req, MAX_WALLPAPER_BYTES);
    if (data.length === 0) throw new SessionInputError('图片是空的');
    return send(res, 200, { wallpaper: await saveWallpaperImage(store, dataDir, mime, data) });
  }
  if (method === 'DELETE') {
    await deleteWallpaper(store, dataDir);
    return send(res, 204);
  }
  return methodNotAllowed(res, ['GET', 'PUT', 'DELETE']);
}

async function route(req, res, pathname, store, query, options) {
  const parts = pathname.split('/').slice(2); // ['sessions', ':id'?]
  const [kind, rawId, extra] = parts;
  const method = req.method;

  if (kind === 'wallpaper') return routeWallpaper(req, res, parts.slice(1), store, query, options);

  if (kind === 'search') {
    if (rawId !== undefined) return send(res, 404, { error: '接口不存在' });
    if (method !== 'GET') return methodNotAllowed(res, ['GET']);
    return send(res, 200, store.searchSessions(query.get('q') ?? ''));
  }

  if (kind === 'sessions') {
    if (rawId === undefined || rawId === '') {
      if (method !== 'GET') return methodNotAllowed(res, ['GET']);
      return send(res, 200, store.listSummaries(query.get('versions') === '1'));
    }
    if (extra !== undefined) return send(res, 404, { error: '接口不存在' });
    const id = decodeId(rawId);
    const conditions = { ifMatch: req.headers['if-match'], ifNoneMatch: req.headers['if-none-match'] };

    if (method === 'GET') {
      const session = store.getSession(id);
      return session
        ? send(res, 200, session, { etag: sessionTag(JSON.stringify(session)) })
        : send(res, 404, { error: '会话不存在' });
    }
    if (method === 'PUT') {
      const session = await readJson(req);
      if (session?.id !== id) throw new SessionInputError('路径里的 id 与会话 id 不一致');
      const etag = store.saveSession(session, conditions);
      return send(res, 204, undefined, { etag });
    }
    if (method === 'PATCH') {
      const body = await readJson(req, 64 * 1024);
      const found = store.renameSession(id, body?.title, conditions);
      if (!found) return send(res, 404, { error: '会话不存在' });
      return send(res, 204, undefined, { etag: sessionTag(JSON.stringify(store.getSession(id))) });
    }
    if (method === 'DELETE') {
      store.deleteSession(id, conditions);
      forgetReceipts(id);
      return send(res, 204);
    }
    return methodNotAllowed(res, ['GET', 'PUT', 'PATCH', 'DELETE']);
  }

  if (kind === 'files') {
    if (!rawId || extra !== undefined) return send(res, 404, { error: '接口不存在' });
    const id = decodeId(rawId);
    if (method === 'GET') {
      const file = store.loadFile(id);
      if (!file) return send(res, 404, { error: '文件不存在' });
      res.writeHead(200, {
        'content-type': file.mime || 'application/octet-stream',
        'content-length': file.data.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      });
      res.end(file.data);
      return;
    }
    if (method === 'PUT') {
      const data = await readBody(req, MAX_FILE_BYTES);
      store.saveFile(id, req.headers['content-type'] ?? '', data);
      return send(res, 204);
    }
    return methodNotAllowed(res, ['GET', 'PUT']);
  }

  // kind === 'staging'：历史导入暂存
  if (rawId === undefined || rawId === '') {
    if (method !== 'DELETE') return methodNotAllowed(res, ['DELETE']);
    store.clearStaging();
    return send(res, 204);
  }
  if (rawId === 'sessions' && extra === undefined) {
    if (method !== 'POST') return methodNotAllowed(res, ['POST']);
    store.addStagingSession(await readJson(req));
    return send(res, 204);
  }
  if (rawId === 'files' && extra) {
    if (method !== 'PUT') return methodNotAllowed(res, ['PUT']);
    const data = await readBody(req, MAX_FILE_BYTES);
    store.saveStagingFile(decodeId(extra), req.headers['content-type'] ?? '', data);
    return send(res, 204);
  }
  if (rawId === 'file-types' && extra === undefined) {
    if (method !== 'POST') return methodNotAllowed(res, ['POST']);
    store.updateStagingFileTypes(await readJson(req));
    return send(res, 204);
  }
  if (rawId === 'commit' && extra === undefined) {
    if (method !== 'POST') return methodNotAllowed(res, ['POST']);
    req.resume();
    return send(res, 200, store.commitStaging(query.get('versions') === '1'));
  }
  return send(res, 404, { error: '接口不存在' });
}
