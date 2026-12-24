// 在打包好的桌面版里自动走一遍：启动 → 跑命令 → 撤销 → 途中停止 → 拒绝危险命令 → 退出。
// 用法：node scripts/ui-smoke.mjs <程序路径> <截图目录>。模型是假的，不联网。会用真实的用户数据目录，只在 CI 这类一次性机器上跑。
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [binary, shots] = process.argv.slice(2);
if (!binary || !shots) throw new Error('用法：node scripts/ui-smoke.mjs <程序路径> <截图目录>');
if (!process.env.CI) throw new Error('只在 CI 上跑，免得动到真实的聊天记录');
const MAC = process.platform === 'darwin';
const APP = 'http://127.0.0.1:8093';
mkdirSync(shots, { recursive: true });
const workspace = mkdtempSync(join(MAC ? homedir() : tmpdir(), 'inkfall-ws-'));
writeFileSync(join(workspace, 'keep.txt'), 'original\n');

const detached = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},300000)//INKDETACHED'],{detached:true,stdio:'ignore'}).unref()";
const COMMANDS = {
  hello: ['sh', ['-c', 'uname -s; echo changed > keep.txt; echo new > new.txt; ls; command -v node']],
  slow: ['sh', ['-c', `echo half > slow.txt; node -e "${detached}"; sleep 301 & sleep 302`]],
  power: ['sudo', ['shutdown', '-h', 'now']]
};
const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'fake', object: 'model' }] }));
    const { messages = [], tools } = JSON.parse(raw || '{}');
    const at = messages.findLastIndex((message) => message.role === 'user');
    const command = COMMANDS[/please run (\w+)/.exec(JSON.stringify(messages[at]?.content ?? ''))?.[1]];
    const results = messages.slice(at + 1).filter((message) => message.role === 'tool');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', model: 'fake', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (command && !results.length && tools?.length) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: `c${Date.now()}`, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ program: command[0], args: command[1] }) } }] });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: `RESULT: ${String(results.at(-1)?.content ?? 'none').slice(0, 600)}` });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((done) => fake.listen(8199, '127.0.0.1', done));

// 像从程序坞打开那样，只给最基本的环境
const app = spawn(binary, ['--remote-debugging-port=9333'], {
  stdio: ['ignore', 'inherit', 'inherit'],
  env: {
    HOME: homedir(), USER: userInfo().username, SHELL: userInfo().shell ?? '/bin/sh', TMPDIR: tmpdir(),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
    WORKBENCH_REMOTE_BASE_URL: 'http://127.0.0.1:8199/v1', WORKBENCH_REMOTE_MODEL: 'fake', WORKBENCH_REMOTE_API_KEY: 'x',
    WORKBENCH_TOOLS_WORKSPACE: workspace, WORKBENCH_TOOLS_EXEC_TRUSTED_WORKSPACE: workspace,
    WORKBENCH_TOOLS_EXEC_FILES: '1', WORKBENCH_TOOLS_EXEC_COMMAND: '1', WORKBENCH_TOOLS_EXEC_ON_REMOTE: '1', WORKBENCH_TOOLS_FILES_ON_REMOTE: '1'
  }
});
let exited = null;
app.once('exit', (code, signal) => { exited = { code, signal }; });

async function until(what, check, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
    if (Date.now() > end) throw new Error(`等不到：${what}`);
    await sleep(200);
  }
}

let socket;
let nextId = 0;
const waiting = new Map();
const cdp = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  waiting.set(id, { resolve, reject });
  socket.send(JSON.stringify({ id, method, params }));
});
const page = async (expression) => {
  const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
};
const text = () => page('document.body.innerText');
async function shot(name) {
  const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  if (MAC) spawnSync('screencapture', ['-x', join(shots, `${name}-screen.png`)], { timeout: 10_000 });
}
async function click(label) {
  const at = await until(`按钮 ${label}`, () => page(`(() => {
    const el = [...document.querySelectorAll('button')].findLast((b) => (b.innerText.trim() === ${JSON.stringify(label)} || b.ariaLabel === ${JSON.stringify(label)}) && b.offsetParent && !b.disabled);
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`));
  for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
}
async function say(message) {
  await until('输入框', () => page("(() => { const el = document.querySelector('textarea'); el?.focus(); return document.activeElement === el && !!el; })()"));
  await cdp('Input.insertText', { text: message });
  await sleep(300);
  await click('Send');
}
const running = (pattern) => execFileSync('ps', ['-A', '-ww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter((line) => pattern.test(line) && !line.includes('ui-smoke'));
const step = (name) => console.log(`ok  ${name}`);

try {
  await until('后端', async () => (await fetch(`${APP}/api/profile`)).ok, 60_000);
  const target = await until('页面', async () => (await (await fetch('http://127.0.0.1:9333/json')).json()).find((item) => item.type === 'page' && item.url.startsWith(APP)));
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    if (!waiting.has(id)) return;
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new Error(error.message)); else resolve(result);
  };
  await until('界面', async () => (await text()).length > 40);
  await sleep(1500);
  await shot('1-first-run');
  step('启动，界面出来了');

  await page(`fetch('/api/route', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ route: 'remote' }) }).then((r) => r.ok || r.text())`)
    .then((ok) => assert.equal(ok, true));
  await cdp('Page.reload');
  await sleep(2500);
  if (await page("[...document.querySelectorAll('button')].some((b) => /^Skip for now/.test(b.innerText.trim()))")) await click('Skip for now and configure in Settings');
  await until('输入框', () => page("!!document.querySelector('textarea')"));
  await shot('2-main');

  if (MAC) {
    const bar = await page(`(() => {
      const el = [...document.querySelectorAll('div')].find((d) => getComputedStyle(d).webkitAppRegion === 'drag');
      return el && { left: el.getBoundingClientRect().left, height: el.offsetHeight };
    })()`);
    console.log('标题栏', JSON.stringify(bar));
    assert.ok(bar?.left >= 60, '标题栏要给左上角的按钮让位');
    assert.ok(await page("document.body.innerText.includes('⌘K')"), '搜索框要显示 ⌘K');
    for (const type of ['rawKeyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, modifiers: 4, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 });
    await until('⌘K 聚焦搜索框', () => page("document.activeElement?.tagName === 'INPUT'"), 3000);
    step('标题栏避开按钮，⌘K 可用');
  }

  await say('please run hello');
  await until('确认卡片', async () => (await text()).includes('Allow once'));
  await shot('3-approval');
  assert.equal(readFileSync(join(workspace, 'keep.txt'), 'utf8'), 'original\n', '批准之前不能执行');
  await click('Allow once');
  await until('命令结果', async () => /RESULT:[\s\S]*new\.txt/.test(await text()));
  assert.equal(readFileSync(join(workspace, 'keep.txt'), 'utf8'), 'changed\n');
  assert.match(await text(), /\/node\b/, '要能找到系统目录以外的 node');
  await shot('4-result');
  step('批准后运行，找得到另装的 node');

  await click('Undo this turn’s changes');
  await click('Confirm undo');
  await until('撤销', () => !existsSync(join(workspace, 'new.txt')) && readFileSync(join(workspace, 'keep.txt'), 'utf8') === 'original\n');
  await shot('5-undone');
  step('撤销后恢复原样');

  await say('please run slow');
  await click('Allow once');
  await until('长命令跑起来', () => running(/sleep 30[12]/).length >= 2 && running(/INKDETACHED/).length >= 1);
  await click('Stop');
  await until('停止后没有残留', () => running(/sleep 30[12]|INKDETACHED/).length === 0, 10_000)
    .catch((error) => { console.log(running(/sleep 30[12]|INKDETACHED/).join('\n')); throw error; });
  step('途中停止，没有残留');

  await sleep(1000);
  await say('please run power');
  await until('拒绝关机', async () => /RESULT:[\s\S]*关机或重启/.test((await text()).split('please run power').at(-1)));
  await shot('6-denied');
  step('关机命令被拒绝');

  if (MAC) spawnSync('osascript', ['-e', 'tell application id "io.github.inkfall-app.inkfall" to quit'], { timeout: 10_000 });
  if (!exited) await sleep(3000);
  if (!exited) app.kill('SIGTERM');
  await until('程序退出', () => exited, 20_000);
  await until('后端退出', () => running(/server\/index\.mjs/).length === 0, 10_000);
  step(`退出，没有残留 ${JSON.stringify(exited)}`);
} catch (error) {
  if (socket?.readyState === 1) {
    await shot('failed').catch(() => {});
    console.log((await text().catch(() => '')).slice(0, 3000));
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  if (!exited) app.kill('SIGKILL');
  for (const line of running(/sleep 30[12]|INKDETACHED/)) try { process.kill(Number.parseInt(line, 10), 'SIGKILL'); } catch { /* 已退出 */ }
  fake.close();
  fake.closeAllConnections();
  socket?.close();
}
