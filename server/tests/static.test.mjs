import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveStatic } from '../static.mjs';

const head = async (webDir, url) => {
  let headers = null;
  const res = { writeHead: (status, h) => { headers = { status, ...h }; }, end: () => {} };
  await serveStatic({ method: 'HEAD', url }, res, webDir);
  return headers;
};

test('静态文件：PDF 附件要用的 worker（.mjs）和解码器（.wasm）类型正确，否则浏览器拒绝执行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-static-'));
  try {
    mkdirSync(join(dir, 'pdfjs', 'wasm'), { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<!doctype html>');
    writeFileSync(join(dir, 'pdfjs', 'pdf.worker.min.mjs'), 'export {}');
    writeFileSync(join(dir, 'pdfjs', 'wasm', 'openjpeg.wasm'), '');
    assert.match((await head(dir, '/pdfjs/pdf.worker.min.mjs'))['content-type'], /^text\/javascript/);
    assert.equal((await head(dir, '/pdfjs/wasm/openjpeg.wasm'))['content-type'], 'application/wasm');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
