// 真启动后端：对话不在了，撤销备份也不留；桌面版的退出通道
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ExecJournal } from '../tools/exec-journal.mjs';

const freePort = () => new Promise((resolve) => {
  const probe = http.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

test('重启、导入、删除后重建：只有还在的对话留着撤销备份', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'inkfall-forget-'));
  const data = join(dir, 'data');
  mkdirSync(data);
  const children = new Set();
  t.after(() => {
    for (const child of children) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const port = await freePort();
  const api = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body)
    });
    assert.ok(response.ok, `${method} ${path} ${response.status} ${await response.clone().text()}`);
  };
  const start = async () => {
    let log = '';
    const child = spawn(process.execPath, [fileURLToPath(new URL('../index.mjs', import.meta.url))], {
      env: { ...process.env, WORKBENCH_PORT: String(port), WORKBENCH_DATA_DIR: data, WORKBENCH_LOG_DIR: join(dir, 'logs') },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
    children.add(child);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { log += chunk; });
    const exited = new Promise((resolve) => { child.once('exit', (code) => { children.delete(child); resolve(code); }); });
    for (let i = 0; ; i++) {
      if (await fetch(`http://127.0.0.1:${port}/api/profile`).then((r) => r.ok, () => false)) break;
      assert.ok(i < 100 && child.exitCode === null, `后端没起来：${log}`);
      await new Promise((resolve) => { setTimeout(resolve, 100); });
    }
    return async () => { child.send('shutdown'); assert.equal(await exited, 0, log); };
  };
  const session = (id) => ({ id, title: id, messages: [], createdAt: 1, updatedAt: 1 });
  const seed = (...ids) => {
    const journal = new ExecJournal(data);
    for (const id of ids) {
      journal.recordExternal({ turn: `t-${id}`, session: id, policy: 1 }, { root: dir, rel: 'a', dirs: [] },
        { bytes: Buffer.from('old'), state: { hash: 'x' }, mode: 0o600 }, null);
    }
    journal.close();
  };
  const left = () => {
    const journal = new ExecJournal(data);
    const ids = journal.sessions().sort();
    journal.close();
    return ids;
  };

  let stop = await start();
  for (const id of ['A', 'B', 'D']) await api('PUT', `/api/sessions/${id}`, session(id));
  await stop();

  seed('A', 'B', 'D', 'ghost');
  stop = await start();
  await stop();
  assert.deepEqual(left(), ['A', 'B', 'D'], '启动时清掉对话已经不在的');

  stop = await start();
  await api('DELETE', '/api/sessions/D');
  await api('PUT', '/api/sessions/D', session('D'));
  await stop();
  assert.deepEqual(left(), ['A', 'B'], '删掉的清了，同编号重建不会带回来');

  stop = await start();
  await api('POST', '/api/staging/sessions', session('B')).catch(async () => { await api('PUT', '/api/staging/sessions/B', session('B')); });
  await api('POST', '/api/staging/commit');
  await stop();
  assert.deepEqual(left(), ['B'], '导入替换掉的也清');
});
