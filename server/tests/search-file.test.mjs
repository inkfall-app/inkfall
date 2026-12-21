import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileTools, ToolError } from '../tools/files.mjs';

const search = fileTools.find(t => t.name === 'search_files');
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-search-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'docs');
  await mkdir(workspace);
  const put = (file, text) => writeFile(join(workspace, file), text);
  const run = (path, query = 'item', skip = 0, opts = {}) =>
    search.run({ path, query, skip }, { workspace, ...opts });
  return { workspace, put, run };
}

test('精确文件搜索不会扩大到同名旧件，目录搜索保留原行为', async t => {
  const { workspace, run, put } = await fixture(t);
  await mkdir(join(workspace, 'archive'));
  await put('inventory.md', 'title\nItem newer');
  await put('archive/inventory.md', 'item old\nold-only');
  const hit = await run('inventory.md');
  assert.equal(hit.content, 'inventory.md:2: Item newer');
  assert.equal(hit.untrusted, true);
  assert.match(hit.source, /^search_files inventory\.md /);
  assert.match((await run('inventory.md', 'old-only')).content, /没有找到/);
  assert.deepEqual((await run('.')).content.split('\n').sort(),
    ['archive/inventory.md:1: item old', hit.content]);
  assert.equal((await run('archive')).content, 'archive/inventory.md:1: item old');
  await assert.rejects(run('missing.md'), ToolError);
});

test('单文件不跳过路径、内部目录、二进制、大小与编码检查', async t => {
  const { workspace, run, put } = await fixture(t);
  await put('../outside.txt', 'item private');
  await put('normal.txt', 'item');
  await put('too-large.txt', Buffer.alloc(1024 * 1024 + 1, 65));
  await put('binary.txt', Buffer.from([0, 12]));
  await put('not-utf8.txt', Buffer.from([255, 255]));
  await assert.rejects(run('../outside.txt'), /超出/);
  await assert.rejects(run(join(workspace, 'normal.txt')), /相对路径/);
  await assert.rejects(run('too-large.txt'), /文件太大/);
  await assert.rejects(run('binary.txt'), /不是文本/);
  await assert.rejects(run('not-utf8.txt'), /UTF-8/);
  await assert.rejects(run('normal.txt', 'item', 0, { execFiles: { isPrivate: () => true } }), /内部/);
  for (const name of ['.Git', 'Node_Modules']) {
    await mkdir(join(workspace, name));
    await put(name + '/x.txt', 'item private');
    await assert.rejects(run(name + '/x.txt'), /搜索范围/);
  }
  assert.doesNotMatch((await run('.')).content, /private/);
});

test('分页、超长命中和大小写展开不会指错原行或拆开字符', async t => {
  const { run, put } = await fixture(t);
  const prefix = 'İ𠀂'.repeat(121);
  const long = '𠀀'.repeat(101);
  await put('table.tsv', [prefix + 'Item' + '文'.repeat(200), long, ...Array(50).fill('item')].join('\n'));
  const hit = await run('table.tsv');
  assert.ok(hit.content.isWellFormed());
  assert.match(hit.content, /^table.tsv:1: .*Item/);
  assert.match(hit.notes[0], /skip=50/);
  assert.equal((await run('table.tsv', 'item', 50)).content, 'table.tsv:52: item');
  const partial = await run('table.tsv', long);
  assert.match(partial.notes[0], /仅展示开头/);
  assert.ok(partial.content.isWellFormed());
  await assert.rejects(run('table.tsv', 'item', 51), /超出范围/);
  await assert.rejects(run('table.tsv', 'one\ntwo'), /单行/);
  await assert.rejects(run('table.tsv', '\ud800'), /不完整字符/);
});
