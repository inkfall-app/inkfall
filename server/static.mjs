import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

// 前端打包产物（web/dist）的静态文件服务。只处理 GET/HEAD，只读，不列目录。
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  // PDF 附件：pdf.js 的 worker 是 ES 模块（.mjs），扫描件解码器是 .wasm；类型不对浏览器拒绝执行
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

async function fileStat(path) {
  try {
    const info = await stat(path);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

/**
 * 能处理就写响应并返回 true；不是 GET/HEAD 返回 false，交给调用方。
 * 找不到文件时：路径没有扩展名的当作前端页面，回落到 index.html；有扩展名的 404。
 */
export async function serveStatic(req, res, webDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  const root = resolve(webDir);
  let pathname;
  try {
    pathname = decodeURIComponent((req.url ?? '/').split('?', 1)[0]);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('路径编码错误');
    return true;
  }
  if (pathname.includes('\0')) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('路径非法');
    return true;
  }

  // 防目录穿越：规范化后必须仍在 root 之内
  let target = normalize(join(root, pathname));
  if (target !== root && !target.startsWith(root + sep)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('禁止访问');
    return true;
  }

  let info = target === root ? null : await fileStat(target);
  if (!info && !extname(pathname)) {
    target = join(root, 'index.html');
    info = await fileStat(target);
  }
  if (!info) {
    const indexMissing = !(await fileStat(join(root, 'index.html')));
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(indexMissing ? `找不到前端文件，请先打包网页（${root}）` : '文件不存在');
    return true;
  }

  // 带内容哈希的资源（static/ 下）长期缓存；index.html 每次重新取
  const hashed = target.includes(`${sep}static${sep}`);
  res.writeHead(200, {
    'content-type': mime[extname(target).toLowerCase()] ?? 'application/octet-stream',
    'content-length': info.size,
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff'
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  createReadStream(target).on('error', () => res.destroy()).pipe(res);
  return true;
}
