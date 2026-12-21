import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProfiles, matchProfile, publicProfile } from '../profiles.mjs';
import { transformRequest } from '../pipeline.mjs';
import { createProfileThinkTagSplitter } from '../hooks/marker-adapter.mjs';
import { thinkingTemplateKwargs } from '../hooks/thinking-kwargs.mjs';
import { readGgufArchitecture } from '../gguf.mjs';
import { listModels } from '../models.mjs';

// 自定义思考标记（Inkling-2-Mini：<|content_thinking|> 思考 <|end_message|> 答案）、思考开关、
// GGUF 架构读取和模型列表过滤。

const profiles = loadProfiles(fileURLToPath(new URL('../profiles/', import.meta.url)));
const inkling = profiles.find((profile) => profile.id === 'inkling2');
const qwen = profiles.find((profile) => profile.id === 'qwen3.6');
const TAGS = { open: '<|content_thinking|>', close: '<|end_message|>' };

/** 把一串正文分片喂给转换器，按块收回 { type, text }。 */
function run(pieces, tags = TAGS) {
  const splitter = createProfileThinkTagSplitter(tags);
  const events = [
    { type: 'message_start', message: {} },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...pieces.map((text) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_stop' }
  ];
  const out = [...events.flatMap((event) => splitter.push(event)), ...splitter.end()];
  const blocks = [];
  for (const event of out) {
    if (event.type === 'content_block_start') blocks.push({ type: event.content_block.type, text: '' });
    if (event.type === 'content_block_delta') {
      blocks.at(-1).text += event.delta.thinking ?? event.delta.text ?? '';
    }
  }
  return blocks.filter((block) => block.text !== '');
}

test('Inkling 档案：按文件名命中、能看图、思考开关走 reasoning_effort', () => {
  assert.ok(inkling);
  assert.equal(matchProfile(profiles, 'D:\\models\\gguf\\inkling2mini\\Inkling-2-Mini-UD-Q4_K_XL.gguf').id, 'inkling2');
  assert.equal(inkling.capabilities.vision, true);
  assert.deepEqual(inkling.thinking.tags, TAGS);
  // 公开的上下文长度不超过实际启动的 -c
  assert.equal(publicProfile(inkling, 16384).capabilities.contextLength, 16384);
  assert.equal(publicProfile(inkling).capabilities.contextLength, 1048576);
});

test('思考开关：档案配了 kwargs 用它，没配照旧 enable_thinking', () => {
  assert.deepEqual(thinkingTemplateKwargs(inkling.thinking, true, { keep: 1, enable_thinking: true }),
    { keep: 1, reasoning_effort: 'high' });
  assert.deepEqual(thinkingTemplateKwargs(inkling.thinking, false), { reasoning_effort: 'none' });
  assert.deepEqual(thinkingTemplateKwargs(qwen.thinking, false, { keep: 1 }), { keep: 1, enable_thinking: false });

  const on = transformRequest({ messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled' } }, inkling);
  assert.deepEqual(on.chat_template_kwargs, { reasoning_effort: 'high' });
  const off = transformRequest({ messages: [{ role: 'user', content: 'hi' }] }, inkling);
  assert.deepEqual(off.chat_template_kwargs, { reasoning_effort: 'none' });
});

test('标记转换：完整标记拆成思考块和正文块', () => {
  assert.deepEqual(run(['<|content_thinking|>', '想一想', '<|end_message|>', '答案是 2']), [
    { type: 'thinking', text: '想一想' },
    { type: 'text', text: '答案是 2' }
  ]);
});

test('标记转换：标记在任意位置被拆到两个分片里，结果都一样', () => {
  const whole = '<|content_thinking|>思考内容<|end_message|>最终答案';
  const expected = run([whole]);
  assert.deepEqual(expected, [{ type: 'thinking', text: '思考内容' }, { type: 'text', text: '最终答案' }]);
  for (let i = 1; i < whole.length; i++) {
    assert.deepEqual(run([whole.slice(0, i), whole.slice(i)]), expected, `在第 ${i} 个字符处拆开`);
  }
  // 一个字一个字地来
  assert.deepEqual(run([...whole]), expected);
});

test('标记转换：不是标记的 <| 原样保留；没有标记就是普通正文', () => {
  assert.deepEqual(run(['a <|b|> c <|', 'content_x|> d']), [{ type: 'text', text: 'a <|b|> c <|content_x|> d' }]);
  assert.deepEqual(run(['只有答案']), [{ type: 'text', text: '只有答案' }]);
  // 结尾停在像标记开头的地方，结束时要吐出来
  assert.deepEqual(run(['答案 <|content_thi']), [{ type: 'text', text: '答案 <|content_thi' }]);
});

test('标记转换：没开就收的结束标记不吞正文；不配 tags 时行为和原钩子一致', () => {
  const blocks = run(['前面<|end_message|>后面']);
  assert.equal(blocks.map((block) => block.text).join(''), '前面后面');
  assert.ok(blocks.every((block) => block.type === 'text'));
  assert.deepEqual(run(['<think>想</think>答'], undefined), [
    { type: 'thinking', text: '想' },
    { type: 'text', text: '答' }
  ]);
});

/** 造一个只有文件头的小 GGUF：键值依次写入。 */
function gguf(entries) {
  const parts = [Buffer.from('GGUF'), u32(3), u64(0), u64(entries.length)];
  for (const [key, type, value] of entries) {
    parts.push(str(key), u32(type));
    if (type === 8) parts.push(str(value));
    else if (type === 4) parts.push(u32(value));
    else if (type === 9) { // 字符串数组
      parts.push(u32(8), u64(value.length), ...value.map(str));
    }
  }
  return Buffer.concat(parts);
}
function u32(value) { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; }
function u64(value) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; }
function str(value) { const b = Buffer.from(value, 'utf8'); return Buffer.concat([u64(b.length), b]); }

test('GGUF：读出架构名（前面有别的键和数组也能跳过），坏文件返回 null', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gguf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, buffer) => {
    const path = join(dir, name);
    writeFileSync(path, buffer);
    return [path, buffer.length];
  };
  const first = gguf([['general.architecture', 8, 'inkling2'], ['general.name', 8, 'x']]);
  assert.equal(await readGgufArchitecture(...write('a.gguf', first)), 'inkling2');
  const later = gguf([['tokenizer.ggml.tokens', 9, ['a', 'bb', 'ccc']], ['some.count', 4, 7], ['general.architecture', 8, 'clip']]);
  assert.equal(await readGgufArchitecture(...write('b.gguf', later)), 'clip');
  assert.equal(await readGgufArchitecture(...write('c.gguf', Buffer.from('not a gguf file'))), null);
  assert.equal(await readGgufArchitecture(...write('d.gguf', first.subarray(0, 30))), null);
});

test('模型列表：视觉投影和投机解码草稿模型不出现在可选模型里', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'models-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'inkling2mini'));
  const put = (name, architecture) =>
    writeFileSync(join(dir, 'inkling2mini', name), gguf([['general.architecture', 8, architecture]]));
  put('Inkling-2-Mini-UD-Q4_K_XL.gguf', 'inkling2');
  put('mmproj-F16.gguf', 'clip');
  put('dspark-Inkling-2-Mini-Q8_0.gguf', 'dflash');
  const names = (await listModels(dir)).map((model) => model.name);
  assert.deepEqual(names, ['Inkling-2-Mini-UD-Q4_K_XL.gguf']);
});
