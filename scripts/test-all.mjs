// 一键跑全部测试：server/tests、web/tests（以及有的话 server/extras/tests）下的每个测试文件，逐个串行跑（不并发，避免同时读写磁盘）。
// 用法（在仓库根目录）：node scripts/test-all.mjs [关键词]   —— 给了关键词就只跑文件名含它的
// 都不需要真模型，也不联网。web 的测试要先在 web/ 里装好依赖。
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const filter = process.argv[2] ?? '';
const files = ['server/tests', 'server/extras/tests', 'web/tests'].filter((dir) => existsSync(join(root, dir))).flatMap((dir) =>
  readdirSync(join(root, dir))
    .filter((name) => /\.test\.(mjs|cjs)$/.test(name) && name.includes(filter))
    .sort()
    .map((name) => join(root, dir, name)));

let failed = 0;
const started = Date.now();
for (const file of files) {
  const t0 = Date.now();
  const run = spawnSync(process.execPath, ['--test', file], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const count = (key) => Number(new RegExp(`^# ${key} (\\d+)`, 'm').exec(out)?.[1] ?? 0);
  const ok = run.status === 0;
  if (!ok) failed += 1;
  const name = relative(root, file).replaceAll('\\', '/');
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}  通过 ${count('pass')} · 失败 ${count('fail')} · ${Date.now() - t0} ms`);
  if (!ok) console.log(out.split('\n').filter((line) => /^not ok|Error|expected|actual/.test(line)).slice(0, 20).join('\n'));
}
console.log(`\n${files.length} 个文件，${failed ? `${failed} 个失败` : '全部通过'}，用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
process.exit(failed ? 1 : 0);
