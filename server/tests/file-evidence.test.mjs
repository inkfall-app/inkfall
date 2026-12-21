import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addRead, finding, referenceNotice } from '../tools/reference.mjs';
import { buildToolset } from '../tools/registry.mjs';
import { runToolLoop } from '../tools/loop.mjs';

const question = '请核对 表.csv 中编号 A17 的数量，请只写实际值。';
const table = '编号,数量\r\nA17,005\r\nA18,108\r\n';
const read = (content = table, more = {}) => {
  const pages = [];
  addRead(pages, { call: { name: 'read_file' }, args: { path: '表.csv' },
    content, untrusted: true, source: 'read_file 表.csv', ...more });
  return pages;
};

test('整张表、唯一匹配、明确要求原值时提示核对行列，不回显内容', () => {
  assert.equal(finding(read(), '005', question), undefined);
  assert.deepEqual(finding(read(), '5', question), { kind: 'cell', line: 2, column: 2 });
  const messages = [];
  const after = emit => emit({ type: 'workbench_plugin_annotations', items: [{ pluginId: 'existing' }] });
  referenceNotice(read(), '009', question, after, event => messages.push(event))();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].items[0].pluginId, 'existing');
  assert.match(messages[0].items[1].text, /第 2 行第 2 列/);
  assert.doesNotMatch(JSON.stringify(messages), /A17|005|009|表.csv/);
});

test('歧义、引号、截断、旧副本、自由回答和不同来源不触发表格结论', () => {
  for (const rows of [read(table + 'a17,007'), read(table.replace('005', '"005"')), read(table + 'A15'),
    read(table, { notes: ['还有下一页'] }), read(table, { truncated: true }),
    read(table, { args: { path: 'archive/表.csv' } }), read(table, { merged: true }),
    read(table, { args: { path: '表.csv', offset: 2 } }), read(table, { isError: true }),
    read(table, { untrusted: false }), read(table, { call: { name: 'search_files' } })]) {
    assert.equal(finding(rows, '009', question), undefined);
  }
  for (const q of ['请分析库存', question.replace('表.csv','旧表.csv'), '例如' + question]) {
    assert.equal(finding(read(), '009', q), undefined);
  }
  assert.equal(finding(read(), '大概 5 个', question), undefined);
});

test('引用行核对仅依据本轮可见行，重复或部分编号不冒充唯一结果', () => {
  assert.deepEqual(finding(read(), 'A17@表.csv:3', '核对编号'), { kind: 'explicit', line: 3, other: 2 });
  assert.equal(finding(read(), 'A17@表.csv:2', '核对编号'), undefined);
  assert.equal(finding(read(), 'A17@表.csv:4', '核对编号'), undefined);
  assert.equal(finding(read(), 'A17@表.csv:3', '请原样保留示例'), undefined);
  assert.equal(finding(read(), '可能是 A17@表.csv:3', '核对编号'), undefined);
  assert.equal(finding(read(), 'A1@表.csv:2', '核对编号').other, undefined);
  assert.equal(finding([...read(), ...read(table.replace('005','003'))], 'A17@表.csv:3', '核对编号'), undefined);
});

test('真实文件工具与模拟生成流中核查提示只在界面出现，保留原回答和审批边界', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'workbench-reference-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(join(workspace,'表.csv'),table);
  const profile = { id:'local', capabilities:{tools:true,contextLength:32768}, thinking:{toggle:'none',output:'native'} };
  const config = { route:'direct',llama:{host:'127.0.0.1'},tools:{workspace,archiveResults:true,web:true} };
  const toolset = buildToolset({config, profile, route:'direct', sessionId:'ref',store:{}, localModel:'local'});
  const req = new EventEmitter(), res = new EventEmitter();
  const output = [], sent = [];
  let turn;
  res.writeHead = () => { res.headersSent = true; };
  res.flushHeaders = () => {};
  res.write = data => {
    for (const line of String(data).split('\n')) if (line.startsWith('data: ')) output.push(JSON.parse(line.slice(6)));
    return true;
  };
  res.end = () => { res.writableEnded = true; };
  await runToolLoop({ max_tokens:256, messages:[{role:'user',content:question}] },req,res,{
    profile,toolset,localQuestion:question,remote:{model:'local'},
    openStream:async (_, payload)=>{
      sent.push(structuredClone(payload));
      const delta = sent.length===1 ? {tool_calls:[{index:0,id:'r', type:'function',
        function:{name:'read_file',arguments:JSON.stringify({path:'表.csv'})}}]} : {content:'009'};
      return {ok:true,chunks:[{choices:[{delta,finish_reason:sent.length===1?'tool_calls':'stop'}]}]};
    },
    onTurnEnd: t => { turn=t; }
  });
  assert.equal(sent.length,2);
  assert.ok(sent[0].tools.length > 4);
  assert.equal(turn.messages.at(-1).content,'009');
  assert.ok(output.some(e => e.type==='workbench_plugin_annotations' && e.items.some(x=>x.pluginId==='inkfall.local.reference')));
  assert.doesNotMatch(JSON.stringify({sent,turn}), /inkfall\.local\.reference|逐字对应/);
});
