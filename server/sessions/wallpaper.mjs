import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { SessionInputError } from './store.mjs';

export const WALLPAPER_ASSET = 'wallpaper';
export const MAX_WALLPAPER_VIDEO_BYTES = 512 * 1024 * 1024;
export const VIDEO_TYPES = new Map([['.mp4', 'video/mp4'], ['.webm', 'video/webm']]);
const videoMimes = new Set(VIDEO_TYPES.values());

export const isWallpaperVideo = (mime) => videoMimes.has(mime);

function videoPath(store, dataDir) {
  if (!dataDir) return null;
  const asset = store.loadAsset(WALLPAPER_ASSET);
  // For video, the asset record contains only the file name and MIME type.
  const name = asset?.data.toString('utf8');
  if (!name || !/^[0-9a-f-]{36}$/.test(name)) return null;
  return join(dataDir, 'wallpaper', name);
}

export function wallpaperInfo(store, dataDir) {
  const info = store.assetInfo(WALLPAPER_ASSET);
  if (!info || !isWallpaperVideo(info.mime)) return info ?? null;
  const path = videoPath(store, dataDir);
  const file = path && statSync(path, { throwIfNoEntry: false });
  return file?.isFile() ? { ...info, size: file.size } : null;
}

async function removeVideo(path) {
  if (!path) return;
  try {
    await rm(path, { force: true });
  } catch (error) {
    console.warn('Could not remove an unused wallpaper video:', error.message);
  }
}

async function replaceWallpaper(store, dataDir, mime, data, size) {
  const current = store.assetInfo(WALLPAPER_ASSET);
  const previous = isWallpaperVideo(current?.mime) ? videoPath(store, dataDir) : null;
  const updatedAt = Math.max(Date.now(), (current?.updatedAt ?? 0) + 1);
  store.saveAsset(WALLPAPER_ASSET, mime, data, updatedAt);
  await removeVideo(previous);
  return { mime, size, updatedAt };
}

export function saveWallpaperImage(store, dataDir, mime, data) {
  return replaceWallpaper(store, dataDir, mime, data, data.length);
}

export async function deleteWallpaper(store, dataDir) {
  const info = store.assetInfo(WALLPAPER_ASSET);
  const previous = isWallpaperVideo(info?.mime) ? videoPath(store, dataDir) : null;
  store.deleteAsset(WALLPAPER_ASSET);
  await removeVideo(previous);
}

export async function saveWallpaperVideo(store, dataDir, mime, source, limit, declaredSize) {
  const tooLarge = () => new SessionInputError('壁纸视频超过大小上限', 413);
  if (declaredSize > limit) throw tooLarge();
  const dir = join(dataDir, 'wallpaper');
  const name = randomUUID();
  const path = join(dir, name);
  const temporary = path + '.tmp';
  await mkdir(dir, { recursive: true });
  const file = await open(temporary, 'wx');
  const destination = file.createWriteStream();
  const closed = new Promise((resolve) => destination.once('close', resolve));
  let size = 0;
  try {
    // Keep the HTTP request alive long enough to send 413 on an oversized chunked upload.
    await pipeline(async function* () {
      for await (const chunk of source().iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) throw tooLarge();
        yield chunk;
      }
    }, destination);
    if (size === 0) throw new SessionInputError('壁纸视频是空的');
    await rename(temporary, path);
    try {
      return await replaceWallpaper(store, dataDir, mime, Buffer.from(name), size);
    } catch (error) {
      await removeVideo(path);
      throw error;
    }
  } finally {
    // On a rejected chunk, pipeline can fail while the file handle is still open.
    destination.destroy();
    await closed;
    await removeVideo(temporary);
  }
}

function videoRange(header, size) {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

export async function pipeWallpaper(stream, res) {
  try {
    await pipeline(stream, res);
  } catch (error) {
    // Browsers can cancel a read when seeking or replacing the video.
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE' || !res.destroyed) throw error;
  }
}

export async function serveWallpaperVideo(req, res, store, dataDir, info, version) {
  if (version !== null && version !== String(info.updatedAt)) return false;
  const path = videoPath(store, dataDir);
  if (!path) return false;
  const file = await open(path, 'r').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return false;
  try {
    const { size } = await file.stat();
    const range = videoRange(req.headers['if-range'] ? undefined : req.headers.range, size);
    const headers = {
      'accept-ranges': 'bytes',
      'content-type': info.mime,
      'cache-control': version === null ? 'no-store' : 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff'
    };
    if (range === null) {
      res.writeHead(416, { ...headers, 'cache-control': 'no-store', 'content-range': `bytes */${size}` });
      res.end();
      return true;
    }
    headers['content-length'] = size;
    if (range) {
      headers['content-length'] = range.end - range.start + 1;
      headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`;
    }
    res.writeHead(range ? 206 : 200, headers);
    await pipeWallpaper(file.createReadStream(range), res);
    return true;
  } finally {
    await file.close();
  }
}
