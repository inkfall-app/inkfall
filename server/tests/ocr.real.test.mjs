import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { WindowsOcr } from '../ocr.mjs';

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function textPng() {
  const glyphs = [
    ['10001', '10001', '10001', '11111', '10001', '10001', '10001'], // H
    ['11111', '10000', '10000', '11110', '10000', '10000', '11111'], // E
    ['10000', '10000', '10000', '10000', '10000', '10000', '11111'], // L
    ['10000', '10000', '10000', '10000', '10000', '10000', '11111'], // L
    ['01110', '10001', '10001', '10001', '10001', '10001', '01110']  // O
  ];
  const scale = 6;
  const margin = 24;
  const width = glyphs.length * 6 * scale + 2 * margin;
  const height = 7 * scale + 2 * margin;
  const stride = width + 1;
  const pixels = Buffer.alloc(stride * height, 255);
  for (let row = 0; row < height; row += 1) pixels[row * stride] = 0;
  glyphs.forEach((glyph, i) => {
    glyph.forEach((line, row) => {
      Array.from(line).forEach((pixel, col) => {
        if (pixel === '0') return;
        for (let dy = 0; dy < scale; dy += 1) {
          const start = (margin + row * scale + dy) * stride + 1 + margin + (i * 6 + col) * scale;
          pixels.fill(0, start, start + scale);
        }
      });
    });
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))
  ]);
}

test('Windows WinRT OCR 真实识别 Node 生成的黑字白底 PNG', { skip: process.platform !== 'win32' }, async () => {
  const ocr = new WindowsOcr();
  const text = await ocr.read(textPng());
  assert.match(text.replace(/\s+/gu, ''), /HELLO/iu);
});
