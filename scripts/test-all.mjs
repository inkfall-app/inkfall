// 一键跑全部测试：server/tests、web/tests（以及有的话 server/extras/tests）下的每个测试文件，默认逐个串行跑（避免同时读写磁盘）。
// 设环境变量 TEST_JOBS=4 就同时跑 4 个文件；名字带 real 的要用真的系统组件，始终最后单独跑。
// 用法（在仓库根目录）：node scripts/test-all.mjs [关键词]   —— 给了关键词就只跑文件名含它的
// 都不需要真模型，也不联网。web 的测试要先在 web/ 里装好依赖。
import { execFile } from 'node:child_process';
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
const runFile = (file) => new Promise((done) => {
  const t0 = Date.now();
  // 时限：单个测试 2 分钟，整个文件 4 分钟，免得一处卡住就什么结果都看不到
  execFile(process.execPath, ['--test', '--test-timeout=120000', file], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 240_000, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
    const out = `${stdout}${stderr}`;
    const count = (key) => Number(new RegExp(`^# ${key} (\\d+)`, 'm').exec(out)?.[1] ?? 0);
    if (error) failed += 1;
    const name = relative(root, file).replaceAll('\\', '/');
    console.log(`${error ? 'FAIL' : 'ok  '} ${name}  通过 ${count('pass')} · 失败 ${count('fail')} · ${Date.now() - t0} ms`);
    if (error?.killed) console.log('超过 4 分钟，已结束');
    if (error) console.log(out.split('\n').filter((line) => /^not ok|Error|expected|actual/.test(line)).slice(0, 20).join('\n'));
    done();
  });
});
const jobs = Math.min(16, Math.max(1, Number.parseInt(process.env.TEST_JOBS ?? '1', 10) || 1));
const alone = files.filter((file) => /\.real\./.test(file));
const queue = files.filter((file) => !alone.includes(file));
await Promise.all(Array.from({ length: jobs }, async () => {
  while (queue.length) await runFile(queue.shift());
}));
for (const file of alone) await runFile(file);
console.log(`\n${files.length} 个文件，${failed ? `${failed} 个失败` : '全部通过'}，用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
process.exit(failed ? 1 : 0);
