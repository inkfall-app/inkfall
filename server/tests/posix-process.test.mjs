// Linux 和 macOS 上容易出错的几处：组长先退出后的清理、PATH 里没有执行权限的同名程序、只差大小写的模型。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveLaunch } from '../mcp/launch.mjs';
import { StdioConnection } from '../mcp/stdio.mjs';
import { listModels } from '../models.mjs';
import { killProcessTree } from '../process-tree.mjs';

const linux = { skip: process.platform !== 'linux' };
const posix = { skip: process.platform === 'win32' };

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'inkfall-posix-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const alive = (pid) => {
  if (process.platform !== 'linux') return /^[^Z\s]/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
  try {
    // 僵尸进程不算活着
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch {
    return false;
  }
};

async function gone(pid) {
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(50);
  return !alive(pid);
}

test('MCP：包装那层先退出，它起的服务在关闭时也一起结束', posix, async (t) => {
  const root = folder(t);
  const file = join(root, 'pid');
  const connection = new StdioConnection({
    file: '/bin/sh', args: ['-c', `sleep 30 >/dev/null 2>&1 & echo $! > '${file}'; read line`],
    env: { PATH: process.env.PATH }, cwd: root, closeGraceMs: 500
  });
  await connection.start();
  for (let i = 0; i < 40 && !(existsSync(file) && readFileSync(file, 'utf8').trim()); i++) await sleep(50);
  const pid = Number(readFileSync(file, 'utf8'));
  assert.ok(alive(pid));
  await connection.close();
  assert.ok(await gone(pid), 'sleep 还活着');
});

test('进程组：组长已退出、编号又被别的程序用上时，不向那个组发信号', posix, async (t) => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'spawn');
  // 编号对应的进程活着，却说组长已退出：只能是重用
  assert.equal(killProcessTree(child.pid, { group: true, exited: true }), false);
  assert.ok(alive(child.pid));
  assert.equal(killProcessTree(child.pid, { group: true }), true);
  assert.ok(await gone(child.pid));
});

test('MCP：PATH 里没有执行权限的同名文件跳过，反斜杠是普通字符', posix, (t) => {
  const root = folder(t);
  for (const name of ['a', 'b']) mkdirSync(join(root, name));
  writeFileSync(join(root, 'a', 'srv'), '');
  for (const name of ['srv', 'x\\y']) {
    writeFileSync(join(root, 'b', name), '#!/bin/sh\n');
    chmodSync(join(root, 'b', name), 0o755);
  }
  const env = { PATH: `${join(root, 'a')}:${join(root, 'b')}` };
  assert.equal(resolveLaunch('srv', [], { env }).file, join(root, 'b', 'srv'));
  assert.equal(resolveLaunch('x\\y', [], { env }).file, join(root, 'b', 'x\\y'));
});

test('模型：只差大小写的两组分片分别列出', linux, async (t) => {
  const root = folder(t);
  for (const name of ['Demo', 'demo']) {
    for (const part of [1, 2]) writeFileSync(join(root, `${name}-0000${part}-of-00002.gguf`), 'x');
  }
  assert.deepEqual((await listModels(root)).map((item) => item.sizeBytes), [2, 2]);
});
