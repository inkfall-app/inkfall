// 回答进行中发的消息（待送达 / 已排队）的前端状态。真实 pendingNote.ts，fetch 用替身。
const {createRequire}=require('node:module');
const {compileFunction}=require('node:vm');
const {join}=require('node:path');
const {readFileSync}=require('node:fs');
const assert=require('node:assert/strict');
const test=require('node:test');
const deps=createRequire(join(process.env.INKFALL_DEPS || join(__dirname, '..'), 'package.json'));
const {swc}=deps('@rspack/core').experiments;
const file=join(__dirname,'../src/services/pendingNote.ts');
const {code}=swc.transformSync(readFileSync(file,'utf8'),{filename:file,module:{type:'commonjs'},jsc:{target:'es2022',parser:{syntax:'typescript'}}});
const note={};
compileFunction(code,['exports','require'],{filename:file})(note,(name)=>{
  if(name==='zustand')return deps(name);
  throw Error('Missing mock '+name);
});
const pending=(session)=>note.usePendingNote.getState().bySession[session];

test('先送一句、再排一句：合成一条；第一句送到后只剩第二句', () => {
  assert.deepEqual(note.addNote('s','甲','sending','n1'),{id:'n1',text:'甲',phase:'sending'});
  assert.deepEqual(pending('s'),{id:'n1',text:'甲',phase:'sending'});
  note.addNote('s','乙','queued','n2');
  assert.equal(pending('s').text,'甲\n乙');
  assert.equal(pending('s').phase,'queued');
  assert.equal(note.ackNote('s','n1'),'乙');
  assert.equal(pending('s').text,'乙');
  assert.equal(note.ackNote('s','n2'),null);
  assert.equal(pending('s'),undefined);
});

test('排队期间再发：接在同一条后面，id 不变', () => {
  note.addNote('q','一','queued','a1');
  note.addNote('q','二','queued','a2');
  assert.deepEqual(pending('q'),{id:'a1',text:'一\n二',phase:'queued'});
  assert.equal(note.ackNote('q','zz'),'一\n二','不认识的 id 不动');
  assert.deepEqual(note.takeNote('q'),{id:'a1',text:'一\n二',phase:'queued'});
  assert.equal(pending('q'),undefined);
  assert.equal(note.takeNote('q'),null);
});

test('回答结束怎么处理待送达：正常结束发出，停止或出错退回输入框', () => {
  const item={id:'x',text:'t',phase:'queued'};
  assert.equal(note.settleAction('done',item),'send');
  assert.equal(note.settleAction('stopped',item),'restore');
  assert.equal(note.settleAction('error',item),'restore');
  assert.equal(note.settleAction('done',null),'none');
});

test('回合编号：记下、清掉', () => {
  note.noteTurn('s','t1');
  assert.equal(note.usePendingNote.getState().turns.s,'t1');
  note.clearTurn('s');
  assert.equal(note.usePendingNote.getState().turns.s,undefined);
});

test('插话请求：202 算送出，409 和网络失败都算没送出；请求体带会话、回合、编号和文字', async () => {
  const bodies=[];
  const reply=(status)=>async (url,init)=>{bodies.push([url,JSON.parse(init.body)]);return {status,ok:status<300};};
  global.fetch=reply(202);
  assert.equal(await note.postNote('s','t1','n1','甲'),true);
  assert.deepEqual(bodies[0],['/api/chat/note',{session:'s',turn:'t1',id:'n1',text:'甲'}]);
  global.fetch=reply(409);
  assert.equal(await note.postNote('s','t1','n2','乙'),false);
  global.fetch=async()=>{throw new TypeError('offline');};
  assert.equal(await note.postNote('s','t1','n3','丙'),false);
});

test('流事件：回合编号和「已送到」，缺字段不认', () => {
  assert.deepEqual(note.readUserNoteEvent('x_user_note',{type:'x_user_note',id:'n1',text:'甲'}),{id:'n1',text:'甲'});
  assert.equal(note.readUserNoteEvent('x_user_note',{id:'n1'}),null);
  assert.equal(note.readUserNoteEvent('message_stop',{id:'n1',text:'甲'}),null);
  assert.equal(note.readTurnEvent('x_turn',{type:'x_turn',turn:'abc'}),'abc');
  assert.equal(note.readTurnEvent('x_turn',{turn:''}),null);
  assert.equal(note.readTurnEvent('ping',{turn:'abc'}),null);
});

test('复审 1/4/6：已交给后端的那段撤不回；有待送达时新的一段只排队；迟到的失败只改自己那段', () => {
  note.addNote('w','甲','sending','w1');
  // 已有待送达：新的一段必须排队，不能抢在前面直接送
  assert.equal(note.hasPendingNote('w'), true);
  note.addNote('w','乙','sending','w2');
  assert.equal(note.takeQueuedText('w'),'乙','只退回没交出去的那段');
  assert.deepEqual(note.usePendingNote.getState().bySession.w,{id:'w1',text:'甲',phase:'sending'});
  note.queueNote('w','别人的');
  assert.equal(note.usePendingNote.getState().bySession.w.phase,'sending','对不上的编号不动');
  note.queueNote('w','w1');
  assert.equal(note.usePendingNote.getState().bySession.w.phase,'queued');
  assert.equal(note.takeQueuedText('w'),'甲');
  assert.equal(note.hasPendingNote('w'), false);
  assert.equal(note.takeQueuedText('w'),null);
});
