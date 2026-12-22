import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadKeyFile, saveKeyFile } from '../key-file.mjs';
import { OAuthFiles } from '../mcp/oauth-files.mjs';
import { enableSecretEncryption, MASTER_FILE, SecretRefused } from '../secret-box.mjs';

const KEY = 'fixture-key-123';
const flip = (data) => Buffer.from(data.map((byte) => byte ^ 0x5a));
const fake = { protect: flip, unprotect: flip };

function setup(t, protector = fake) {
  const dir = mkdtempSync(join(tmpdir(), 'inkfall-secret-'));
  enableSecretEncryption(protector);
  t.mock.method(console, 'warn', () => {});
  t.after(() => {
    enableSecretEncryption(null);
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, raw: (name) => readFileSync(join(dir, name), 'utf8') };
}

test('密钥加密落盘，重启后还读得出来；清除时删文件', (t) => {
  const { dir, raw } = setup(t);
  saveKeyFile(dir, 'k', KEY);
  assert.ok(raw('k').startsWith('inkfall-enc-v1:'));
  assert.ok(!raw('k').includes(KEY));
  enableSecretEncryption(fake); // 清掉内存里的主密钥，等于重启
  assert.equal(loadKeyFile(dir, 'k'), KEY);
  saveKeyFile(dir, 'k', '');
  assert.equal(existsSync(join(dir, 'k')), false);
});

test('以前的明文密钥读到就换成加密的', (t) => {
  const { dir, raw } = setup(t);
  writeFileSync(join(dir, 'k'), `${KEY}\n`);
  assert.equal(loadKeyFile(dir, 'k'), KEY);
  assert.ok(raw('k').startsWith('inkfall-enc-v1:'));
  assert.equal(loadKeyFile(dir, 'k'), KEY);
});

test('换了 Windows 用户：读作没填、原文件不动；重新填写后可用，旧主密钥留底', (t) => {
  const { dir, raw } = setup(t);
  saveKeyFile(dir, 'k', KEY);
  const before = raw('k');
  enableSecretEncryption({ protect: flip, unprotect: (data) => {
    if (data.equals(Buffer.from(oldWrap, 'base64'))) throw new SecretRefused('no');
    return flip(data);
  } });
  const oldWrap = raw(MASTER_FILE).trim();
  assert.equal(loadKeyFile(dir, 'k'), '');
  assert.equal(raw('k'), before);
  saveKeyFile(dir, 'k', 'second-key');
  assert.equal(loadKeyFile(dir, 'k'), 'second-key');
  assert.ok(readdirSync(dir).some((name) => name.startsWith(`${MASTER_FILE}.unreadable-`)));
});

test('DPAPI 一时用不了：不动已有主密钥，新密钥按明文保存', (t) => {
  const { dir, raw } = setup(t);
  saveKeyFile(dir, 'a', KEY);
  const wrap = raw(MASTER_FILE);
  const broken = () => { throw new Error('PowerShell 没启动'); };
  enableSecretEncryption({ protect: broken, unprotect: broken });
  assert.equal(loadKeyFile(dir, 'a'), '');
  saveKeyFile(dir, 'b', 'plain-key');
  assert.equal(raw('b').trim(), 'plain-key');
  assert.equal(raw(MASTER_FILE), wrap);
  enableSecretEncryption(fake);
  assert.equal(loadKeyFile(dir, 'a'), KEY);
  assert.equal(loadKeyFile(dir, 'b'), 'plain-key');
  assert.ok(raw('b').startsWith('inkfall-enc-v1:'));
});

test('MCP 登录凭证也加密，旧明文照样能读', async (t) => {
  const { dir } = setup(t);
  const files = new OAuthFiles(dir);
  const id = 'mcp_0123456789ab';
  files.save(id, { access_token: KEY });
  assert.ok(!readFileSync(files.file(id), 'utf8').includes(KEY));
  assert.deepEqual(files.load(id), { access_token: KEY });
  assert.deepEqual(await files.loadAsync(id), { access_token: KEY });
  writeFileSync(files.file(id), JSON.stringify({ access_token: 'old' }));
  assert.deepEqual(files.load(id), { access_token: 'old' });
});

test('真的 Windows DPAPI 来回一次', { skip: process.platform !== 'win32' }, (t) => {
  const { dir, raw } = setup(t);
  enableSecretEncryption(); // 换成真的
  saveKeyFile(dir, 'k', KEY);
  assert.ok(raw('k').startsWith('inkfall-enc-v1:'));
  enableSecretEncryption();
  assert.equal(loadKeyFile(dir, 'k'), KEY);
  writeFileSync(join(dir, MASTER_FILE), Buffer.alloc(200, 7).toString('base64'));
  enableSecretEncryption();
  assert.equal(loadKeyFile(dir, 'k'), '');
});
