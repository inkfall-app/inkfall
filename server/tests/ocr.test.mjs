import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WindowsOcr, joinCjk } from '../ocr.mjs';
import { buildToolset, executeTool } from '../tools/registry.mjs';

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const images = [{ id: 'file_example', filename: 'example.png' }];
const toolset = (ocr, workspace = '', extra = {}) => buildToolset({
  config: { tools: { workspace } }, route: 'direct', profile: { capabilities: { tools: true } },
  ocr, images, uploads: { load: () => ({ mime_type: 'image/png', data: png }) }, readOnly: true, ...extra
});
const invoke = (tools, args, name = 'read_image_text') => executeTool(tools, name, JSON.stringify(args));

test('OCR 只把图片路径放进子进程环境，按行返回 UTF-8 并清理临时文件', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'inkfall-ocr-test-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const filename = "截屏'; & $(test).png";
  await writeFile(join(workspace, filename), png);
  let paths = [];
  const ocr = new WindowsOcr({ platform: 'win32', execute: async (file, args, options) => {
    assert.equal(file, 'powershell.exe');
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    assert.equal(args.length, 4);
    assert.equal(options.timeout, 20_000);
    assert.equal(options.windowsHide, true);
    assert.equal(options.encoding, 'utf8');
    const script = Buffer.from(args[3], 'base64').toString('utf16le');
    assert.match(script, /GetFileFromPathAsync\(\$env:INKFALL_OCR_IMAGE\)/);
    assert.match(script, /\[Console\]::OutputEncoding/);
    const path = options.env.INKFALL_OCR_IMAGE;
    if (!path) return { stdout: '{"languages":["zh-Hans-CN","ja"]}' };
    assert.ok(!script.includes(path) && !script.includes(filename) && !args.includes(path));
    assert.ok((await readFile(path)).equals(png));
    assert.equal(options.env.INKFALL_OCR_LANGUAGE, paths.length ? 'auto' : 'zh-Hans-CN');
    paths.push(path);
    return { stdout: '{"lines":["第一行","二行目"],"recognized":true}' };
  } });
  await ocr.check();
  const tools = toolset(ocr, workspace, { vision: { provider: 'local', look: async ({ mime }) => mime } });
  assert.equal(tools.tools.find(({ name }) => name === 'read_image_text').capability, 'read');
  const local = await invoke(tools, { image: filename, language: 'zh-hans-cn' });
  assert.equal(local.content, '第一行\n二行目');
  assert.equal(local.workspaceRead, true);
  assert.equal(local.untrusted, true);
  assert.equal((await invoke(tools, { image: 'file_example' })).content, local.content);
  assert.equal((await invoke(tools, { image: filename }, 'look_at_image')).content, 'image/png');
  assert.match((await invoke(tools, { image: 'https://example.invalid/image.png' })).content, /只接受对话编号或工作区相对路径/);
  assert.equal(paths.length, 2);
  for (const path of paths) await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('OCR 空结果、未安装语言和超时分别返回明确原因', async () => {
  let timedOut = false;
  const ocr = new WindowsOcr({ platform: 'win32', execute: async (_file, _args, { env }) => {
    if (!env.INKFALL_OCR_IMAGE) return { stdout: '{"languages":["ja"]}' };
    if (timedOut) throw Object.assign(new Error('child killed'), { killed: true });
    return { stdout: '{"lines":[],"recognized":true}' };
  } });
  await ocr.check();
  const tools = toolset(ocr);
  const args = { image: 'file_example' };
  assert.equal((await invoke(tools, args)).content, '没识别出文字');
  assert.match((await invoke(tools, { ...args, language: 'en-US' })).content, /未安装该识别语言/);
  timedOut = true;
  assert.match((await invoke(tools, args)).content, /Windows OCR 超时（20 秒）/);
});

test('OCR 在非 Windows 或没有安装识别语言时不提供工具', async () => {
  const systems = [
    [new WindowsOcr({ platform: 'linux', execute: () => assert.fail('不应调用 PowerShell') }), /只支持 Windows/],
    [new WindowsOcr({ platform: 'win32', execute: async () => ({ stdout: '{"languages":[]}' }) }), /未安装可用的 OCR 识别语言/]
  ];
  for (const [ocr, reason] of systems) {
    await ocr.check();
    const tools = toolset(ocr);
    assert.ok(!tools.tools.some(({ name }) => name === 'read_image_text'));
    assert.match(tools.unavailable.find(({ name }) => name === 'read_image_text').reason, reason);
    assert.match((await invoke(tools, { image: 'file_example' })).content, reason);
  }
});

test('中日文识别结果去掉字间空格，英文和数字的空格保留', () => {
  assert.equal(joinCjk('进 入 学 习 单 词 7min, 累 计 3448'), '进入学习单词 7min, 累计 3448');
  assert.equal(joinCjk('连 续 打 卡 67 天 ， 今 天 也 要 加 油 ！'), '连续打卡 67 天，今天也要加油！');
  assert.equal(joinCjk('日 本 語 の 勉 強 を 続 け ま す 。'), '日本語の勉強を続けます。');
  assert.equal(joinCjk('Hello World 2026'), 'Hello World 2026');
});
