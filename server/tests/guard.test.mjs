import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rejectForeignRequest } from '../guard.mjs';
import { listDirs, FsBrowseError } from '../fsdirs.mjs';

test('来源检查：本机页面和命令行放行', () => {
  for (const headers of [
    { host: '127.0.0.1:8093' },
    { host: 'localhost:8093' },
    { host: '[::1]:8093' },
    { host: '127.0.0.1' },
    { host: '127.0.0.1:8093', origin: 'http://127.0.0.1:8093' },
    { host: 'LOCALHOST:8093', origin: 'http://[::1]:8093' }
  ]) {
    assert.equal(rejectForeignRequest(headers), null, JSON.stringify(headers));
  }
});

test('来源检查：Origin 的协议和端口必须和后端一致（不带 Sec-Fetch-Site 的老浏览器只靠这一道）', () => {
  for (const headers of [
    { host: '127.0.0.1:8093', origin: 'http://localhost:8092' },
    { host: '127.0.0.1:8093', origin: 'http://localhost:3000' },
    { host: '127.0.0.1:8093', origin: 'https://127.0.0.1:8093' },
    { host: '127.0.0.1:8093', origin: 'http://127.0.0.1' },
    { host: '127.0.0.1', origin: 'http://127.0.0.1:8093' },
    { host: '127.0.0.1:8093', origin: 'ws://127.0.0.1:8093' }
  ]) {
    assert.equal(typeof rejectForeignRequest(headers), 'string', JSON.stringify(headers));
  }
  // 本机的不同叫法、默认端口写不写都算同一个
  for (const headers of [
    { host: 'localhost:8093', origin: 'http://127.0.0.1:8093' },
    { host: '127.0.0.1', origin: 'http://localhost' },
    { host: '127.0.0.1:80', origin: 'http://127.0.0.1' }
  ]) {
    assert.equal(rejectForeignRequest(headers), null, JSON.stringify(headers));
  }
});

test('来源检查：别的网站、DNS 重绑定、不透明来源都拒绝', () => {
  for (const headers of [
    {},
    { host: '' },
    { host: 'evil.example:8093' },
    { host: 'evil.example' },
    { host: '127.0.0.1.evil.example:8093' },
    { host: '127.0.0.1:8093', origin: 'https://evil.example' },
    { host: '127.0.0.1:8093', origin: 'http://127.0.0.1.evil.example' },
    { host: '127.0.0.1:8093', origin: 'null' },
    { host: '127.0.0.1:8093', origin: '不是网址' },
    { host: 'a:b:c' }
  ]) {
    assert.equal(typeof rejectForeignRequest(headers), 'string', JSON.stringify(headers));
  }
});

test('来源检查：面板豁免不能借编码的 .. 变成别的接口', () => {
  const panel = { host: '127.0.0.1:8093', origin: 'null', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'script' };
  assert.equal(rejectForeignRequest(panel, { method: 'GET', path: '/api/plugins/demo/panel/abc/app.js' }), null);
  for (const path of [
    '/api/plugins/demo/panel/%2e%2e/%2e%2e/%2e%2e/sessions',
    '/api/plugins/demo/panel/%2E%2E/%2E%2E/%2E%2E/sessions',
    '/api/plugins/demo/panel/..%2f..%2f..%2fsessions',
    '/api/plugins/demo/panel/..\\..\\..\\sessions',
    '/api/plugins/demo/panel/../../../sessions'
  ]) {
    assert.notEqual(rejectForeignRequest(panel, { method: 'GET', path }), null, path);
  }
});

test('目录浏览：只列子文件夹，不列文件和隐藏目录', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-fs-'));
  try {
    mkdirSync(join(root, 'beta'));
    mkdirSync(join(root, 'alpha', 'inner'), { recursive: true });
    mkdirSync(join(root, '.git'));
    mkdirSync(join(root, '$RECYCLE.BIN'));
    writeFileSync(join(root, 'file.txt'), 'x');

    const listed = await listDirs(root);
    assert.equal(listed.path, root);
    assert.equal(listed.parent, dirname(root));
    assert.deepEqual(listed.dirs, ['alpha', 'beta']);
    assert.equal(listed.truncated, false);
    assert.deepEqual((await listDirs(join(root, 'alpha'))).dirs, ['inner']);
    assert.deepEqual((await listDirs(join(root, 'beta'))).dirs, []);

    const start = await listDirs('');
    assert.equal(start.home, homedir());
    assert.ok(start.roots.length >= 1);
    assert.equal(start.parent, null);
    assert.equal((await listDirs(start.roots[0])).parent, '', '盘符 / 根目录的上一级是起点');

    await assert.rejects(listDirs('relative'), FsBrowseError);
    await assert.rejects(listDirs(join(root, 'nope')), /找不到这个文件夹/);
    await assert.rejects(listDirs(join(root, 'file.txt')), /不是文件夹/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
