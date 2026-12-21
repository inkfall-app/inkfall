// 工具次数提示和暂停按钮的前端状态：回合编号、失败后按钮恢复。真实 toolNotice.ts，fetch 用替身。
const {createRequire}=require('node:module');
const {compileFunction}=require('node:vm');
const {join}=require('node:path');
const {readFileSync}=require('node:fs');
const assert=require('node:assert/strict');
const test=require('node:test');
const deps=createRequire(join(process.env.INKFALL_DEPS || join(__dirname, '..'), 'package.json'));
const {swc}=deps('@rspack/core').experiments;
const file=join(__dirname,'../src/services/toolNotice.ts');
const {code}=swc.transformSync(readFileSync(file,'utf8'),{filename:file,module:{type:'commonjs'},jsc:{target:'es2022',parser:{syntax:'typescript'}}});
const notice={};
compileFunction(code,['exports','require'],{filename:file})(notice,(name)=>{
  if(name==='zustand')return deps(name);
  throw Error('Missing mock '+name);
});
const state=(session)=>notice.useToolNotice.getState().bySession[session];

test('提示事件带回合编号；暂停请求把编号带回去', async () => {
  assert.deepEqual(notice.readToolNotice('x_tool_notice',{count:64,turn:'abc123'}),{count:64,turn:'abc123'});
  assert.deepEqual(notice.readToolNotice('',{type:'x_tool_notice',count:128}),{count:128});
  assert.equal(notice.readToolNotice('x_tool_notice',{count:0}),null);
  notice.noteToolNotice('s1',{count:64,turn:'abc123'});
  let sent;
  global.fetch=async (url,init)=>{ sent=JSON.parse(init.body); return {ok:true,status:204}; };
  await notice.pauseTools('s1');
  assert.deepEqual(sent,{session:'s1',turn:'abc123'});
  assert.equal(state('s1').pausing,true);
});

test('网络断了：按钮恢复成可点，错误照常抛出', async () => {
  notice.noteToolNotice('s2',{count:64,turn:'t1'});
  global.fetch=async ()=>{ throw new TypeError('Failed to fetch'); };
  await assert.rejects(()=>notice.pauseTools('s2'),/Failed to fetch/);
  assert.equal(state('s2').pausing,false);
});

test('请求失败时提示已换成新回答：不去动新回答的状态', async () => {
  notice.noteToolNotice('s3',{count:64,turn:'old'});
  global.fetch=async ()=>{
    notice.noteToolNotice('s3',{count:64,turn:'new'});
    notice.useToolNotice.setState((s)=>({bySession:{...s.bySession,s3:{...s.bySession.s3,pausing:true}}}));
    return {ok:false,status:500,json:async()=>({error:'坏了'})};
  };
  await assert.rejects(()=>notice.pauseTools('s3'),/坏了/);
  assert.equal(state('s3').turn,'new');
  assert.equal(state('s3').pausing,true);
});
