// 安全检查（docs/design/09-安全.md）：别的网页能不能指挥后端、能不能直接调 llama-server。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rejectForeignRequest } from '../guard.mjs';
import { loadLlamaKey, LLAMA_KEY_FILE } from '../llamakey.mjs';
import { LlamaManager } from '../llama.mjs';
import { loadConfig } from '../config.mjs';
import { createEmbedClient } from '../semantic.mjs';

const local = { host: '127.0.0.1:8093' };

test('来源检查：工作台页面自己发的、地址栏打开的放行', () => {
  for (const [headers, options] of [
    [{ ...local, 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:8093' }, { method: 'POST', path: '/api/tools' }],
    [{ ...local, 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' }, { method: 'GET', path: '/' }],
    // 开发服务器（8092）转发页面的请求时把 Origin 改成后端自己的（web/rspack.config.ts）
    [{ ...local, 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:8093' }, { method: 'POST', path: '/llm/anthropic/v1/messages' }],
    // 命令行：没有 Sec-Fetch-*、没有 Origin
    [{ ...local }, { method: 'POST', path: '/api/memories' }]
  ]) {
    assert.equal(rejectForeignRequest(headers, options), null, JSON.stringify([headers, options]));
  }
});

test('来源检查：本机别的端口上的网页不能调接口', () => {
  for (const [headers, options] of [
    // 别的软件的网页界面在 localhost:3000，Origin 名字也是本机，只能靠 Sec-Fetch-Site 认出来
    [{ ...local, 'sec-fetch-site': 'same-site', origin: 'http://localhost:3000' }, { method: 'POST', path: '/api/memories' }],
    [{ ...local, 'sec-fetch-site': 'cross-site', origin: 'http://localhost:3000' }, { method: 'POST', path: '/api/tools' }],
    [{ ...local, 'sec-fetch-site': 'same-site', origin: 'http://127.0.0.1:5000' }, { method: 'POST', path: '/llm/anthropic/v1/messages' }],
    // 不带 Origin 的跨站 GET（图片、脚本标签）读接口
    [{ ...local, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }, { method: 'GET', path: '/api/sessions' }],
    // 跨站整页跳转到接口地址
    [{ ...local, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }, { method: 'GET', path: '/api/llama/logs' }],
    [{ ...local, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }, { method: 'GET', path: '/llm/v1/models' }],
    // 跨站表单 POST 是整页跳转，也不行
    [{ ...local, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', origin: 'https://evil.example' }, { method: 'POST', path: '/' }]
  ]) {
    assert.equal(typeof rejectForeignRequest(headers, options), 'string', JSON.stringify([headers, options]));
  }
});

test('来源检查：从别的网页点链接打开工作台页面仍然可以', () => {
  assert.equal(rejectForeignRequest(
    { ...local, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    { method: 'GET', path: '/' }
  ), null);
  assert.equal(rejectForeignRequest(
    { ...local, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate' },
    { method: 'GET', path: '/assets/index.js' }
  ), null);
});

test('llama-server 密钥：生成一次，之后读回同一个；坏文件重新生成', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-key-'));
  try {
    const first = loadLlamaKey(join(dir, 'data'));
    assert.match(first.key, /^[0-9a-f]{64}$/);
    assert.equal(first.file, join(dir, 'data', LLAMA_KEY_FILE));
    assert.equal(readFileSync(first.file, 'utf8').trim(), first.key);
    assert.equal(loadLlamaKey(join(dir, 'data')).key, first.key);

    writeFileSync(first.file, '不是密钥');
    const again = loadLlamaKey(join(dir, 'data'));
    assert.notEqual(again.key, first.key);
    assert.match(again.key, /^[0-9a-f]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('llama-server 启动参数：有密钥文件时两种模型都带 --api-key-file', () => {
  const config = loadConfig({});
  const params = { model: 'x.gguf', ctx: 4096, cpuMoe: 0, threads: 4 };
  for (const kind of ['chat', 'embed']) {
    const withKey = new LlamaManager(config, { kind, apiKeyFile: 'D:\\data\\llama-api-key' })._buildArgs(params);
    const at = withKey.indexOf('--api-key-file');
    assert.ok(at >= 0, kind);
    assert.equal(withKey[at + 1], 'D:\\data\\llama-api-key');
    assert.equal(new LlamaManager(config, { kind })._buildArgs(params).includes('--api-key-file'), false);
  }
  // 推理格式参数不变
  const chat = new LlamaManager(config, { apiKeyFile: 'k' })._buildArgs(params);
  assert.equal(chat[chat.indexOf('--reasoning-format') + 1], 'none');
});

test('llama-server 密钥：路径含中文时改用环境变量 LLAMA_API_KEY，不另存副本', () => {
  const config = loadConfig({});
  const params = { model: 'x.gguf', ctx: 4096, cpuMoe: 0, threads: 4 };
  const dir = mkdtempSync(join(tmpdir(), '墨雨-'));
  try {
    const file = join(dir, 'llama-api-key');
    writeFileSync(file, `${'a'.repeat(64)}\n`);
    for (const kind of ['chat', 'embed', 'vision']) {
      const manager = new LlamaManager(config, { kind, apiKeyFile: file });
      const auth = manager._auth();
      assert.deepEqual(auth, { args: [], env: { LLAMA_API_KEY: 'a'.repeat(64) } }, kind);
      assert.equal(manager._buildArgs(params).includes('--api-key-file'), false, kind);
    }
    assert.deepEqual(new LlamaManager(config, { apiKeyFile: 'D:\\data\\k' })._auth(),
      { args: ['--api-key-file', 'D:\\data\\k'], env: null });
    assert.deepEqual(new LlamaManager(config)._auth(), { args: [], env: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('llama-server 对话缓存：默认传 2048，允许关闭和不限量', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-cache-ram-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const localPath = join(dir, 'config.local.json');
  const params = { model: 'x.gguf', ctx: 4096, cpuMoe: 0, threads: 4 };

  const config = loadConfig({}, { localPath });
  const args = new LlamaManager(config)._buildArgs(params);
  const cacheAt = args.indexOf('--cache-ram');
  assert.ok(cacheAt >= 0);
  assert.equal(args[cacheAt + 1], '2048');

  for (const cacheRamMiB of [0, -1]) {
    writeFileSync(localPath, JSON.stringify({
      llama: { cacheRamMiB, extraArgs: ['-np', '1'], modelArgs: { 'x.gguf': ['--mlock'] } }
    }));
    const overrides = loadConfig({}, { localPath });
    const args = new LlamaManager(overrides, { apiKeyFile: 'k' })._buildArgs(params);
    const cacheAt = args.indexOf('--cache-ram');
    assert.ok(cacheAt >= 0);
    assert.deepEqual(args.slice(cacheAt), [
      '--cache-ram', String(cacheRamMiB), '--api-key-file', 'k', '-np', '1', '--mlock'
    ]);
  }
});

test('llama-server 对话缓存：拒绝非法容量和额外参数覆盖', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-cache-ram-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const localPath = join(dir, 'config.local.json');
  const loadLlama = (llama) => {
    writeFileSync(localPath, JSON.stringify({ llama }));
    return loadConfig({}, { localPath });
  };

  for (const cacheRamMiB of [-2, 1.5]) {
    assert.throws(() => loadLlama({ cacheRamMiB }), /llama\.cacheRamMiB.*整数/);
  }

  for (const flag of ['--cache-ram', '-cram']) {
    for (const args of [[flag, '0'], [`${flag}=0`]]) {
      const error = { message: new RegExp(`不允许覆盖受管理参数 ${flag}$`) };
      assert.throws(() => loadLlama({ extraArgs: args }), error);
      assert.throws(() => loadLlama({ modelArgs: { 'x.gguf': args } }), error);
    }
  }
});

test('嵌入请求带上密钥', async () => {
  const seen = [];
  const embed = createEmbedClient({ host: '127.0.0.1', port: 8094, apiKey: 'abc' }, async (url, init) => {
    seen.push(init.headers.authorization);
    return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1] }] }), { status: 200 });
  });
  await embed(['x']);
  assert.deepEqual(seen, ['Bearer abc']);
});
