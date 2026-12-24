// React static rendering, state transitions and actual sendMessage code. No window or real storage.
const {createRequire}=require('node:module');
const {compileFunction}=require('node:vm');
const {join}=require('node:path');
const {readFileSync}=require('node:fs');
const assert=require('node:assert/strict');
const deps=createRequire(join(process.env.INKFALL_DEPS || join(__dirname, '..'), 'package.json'));
const react=deps('react'), html=deps('react-dom/server').renderToStaticMarkup;
const {swc}=deps('@rspack/core').experiments;
const root=join(__dirname,'../src');
const base=join(root,'services/chat');
const test=require('node:test');
function check(name,ok){test(name,()=>assert.ok(ok,name))}
const values=new Map();
const storage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k),
  get length(){return values.size},key:i=>[...values.keys()][i]};
global.localStorage=storage;
global.__API_ORIGIN__='/llm';
global.cancelAnimationFrame=()=>{};
global.requestAnimationFrame=()=>1;
const zhText=zh=>zh;
let uiText=zhText;
function unit(file,stubs={}){
  const raw=readFileSync(file,'utf8');
  const {code}=swc.transformSync(raw,{filename:file,module:{type:'commonjs'},jsc:{
    target:'es2022',parser:{syntax:'typescript',tsx:file.endsWith('tsx')},transform:{react:{runtime:'automatic'}}}});
  const out={};
  function local(name){
    if(Object.hasOwn(stubs,name))return stubs[name];
    if(['react','react/jsx-runtime','zustand'].includes(name))return deps(name);
    if(name.endsWith('/i18n/index.js'))return {useBilingual:()=>uiText,bilingual:(zh,en)=>uiText(zh,en)};
    if(name.endsWith('.module.css'))return {__esModule:true,default:new Proxy({},{get:(_,k)=>k})};
    throw Error('Missing mock '+name);
  }
  compileFunction(code,['exports','require'],{filename:file})(out,local);
  return out;
}
const stateFile=join(root,'services/chat/localTask.ts');
const state=unit(stateFile);
const tools=unit(join(root,'services/tools.ts'));
const source=join(root,'components/chatInput/TaskBar.tsx');
const ui=unit(source,{'../../services/chat/localTask.js':state});
const props={sessionId:'trial',draftText:'',streaming:false,onStop(){}};
const render=()=>html(react.createElement(ui.TaskBar,props));
const task={...state.blankTask(),goal:'盘点 <img src=x> & 查询',steps:['查原行','核对值','未公开步骤Z'],
  index:1,confirmed:'文件 A',stop:'找到记录',limit:2};
const allowed={info:{route:'direct',localTask:true},failed:false};
check('Local files UI capability gate',tools.canUseLocalTask(allowed)&&
  !tools.canUseLocalTask({...allowed,failed:true})&&
  !tools.canUseLocalTask({info:{route:'remote',localTask:true},failed:false})&&
  !tools.canUseLocalTask({info:{route:'direct'},failed:false}));
{
  uiText=(_zh,en)=>en;
  const box=html(react.createElement(ui.TaskEditor,{original:{...task,goal:'g',steps:['a','b'],confirmed:'c',stop:'s'},draftText:'',locked:false,unsent:false,detail:'d',close(){},apply(){}}));
  check('English UI has no Chinese',!/[\u4e00-\u9fff]/.test(box)&&!/[\u4e00-\u9fff]/.test(render()));
  uiText=zhText;
}
global.__API_ORIGIN__='https://example.invalid';
check('Non-local build stays opt-out',!tools.canUseLocalTask(allowed));
global.__API_ORIGIN__='/llm';
check('Starts off',render().includes('固定任务')&&!state.startTaskTurn('trial','t0',true));
check('Waiting only while the direct route is temporarily unavailable',
  tools.localTaskWaiting({info:{route:'direct',localTask:false},failed:false})&&
  tools.localTaskWaiting({info:{route:'direct',localTask:true},failed:true})&&
  !tools.localTaskWaiting(allowed)&&
  !tools.localTaskWaiting({info:{route:'remote',localTask:false},failed:false})&&
  !tools.localTaskWaiting({info:null,failed:true}));
{
  const bar=extra=>html(react.createElement(ui.TaskBar,{...props,sessionId:'waiting',available:false,...extra}));
  const greyed=bar({waiting:true});
  check('Temporarily unavailable keeps a disabled entry instead of vanishing',
    greyed.includes('固定任务')&&/<button[^>]*disabled/.test(greyed)&&greyed.includes('暂不可用')&&bar({})==='');
}
{
  // 模型提议固定任务（设计 2026-12-19-模型提议固定任务-design.md 乙）
  const card=unit(join(root,'components/messages/TaskProposalCard.tsx'),{
    '../../services/chat/localTask.js':state,'../../services/tools.js':tools,
    '../chatInput/TaskBar.js':{TaskEditor:()=>null}});
  const input={goal:'核对两份清单',steps:['查原行','逐项核对','汇总'],stop:'找到差异就回答',limit:2};
  const plan=state.proposalPlan(input);
  check('Proposal becomes an active plan at step 1',plan&&plan.mode==='active'&&plan.index===0&&plan.limit===2&&plan.steps.length===3);
  check('Proposal without limit follows the workbench limit',state.proposalPlan({goal:'g',steps:['s']}).limit===null);
  check('Invalid proposals never become plans',!state.proposalPlan({...input,steps:Array(7).fill('x')})&&
    !state.proposalPlan({...input,goal:''})&&!state.proposalPlan({...input,limit:3})&&!state.proposalPlan(null));
  const view=(extra={})=>html(react.createElement(card.TaskProposalCard,{sessionId:'prop-1',streaming:false,
    proposal:{id:'tu1',input,error:null},...extra}));
  tools.useToolsInfo.setState(allowed);
  const open=view();
  check('Card shows the proposal and three live buttons',open.includes('核对两份清单')&&open.includes('逐项核对')&&
    /<button[^>]*>采用<\/button>/.test(open)&&/<button[^>]*>改一改<\/button>/.test(open)&&/<button[^>]*>忽略<\/button>/.test(open));
  check('Buttons wait until the reply ends',/<button[^>]*disabled[^>]*>采用<\/button>/.test(view({streaming:true})));
  check('Invalid proposal shows the reason without buttons',(()=>{const h=view({proposal:{id:'tu2',input,error:'第 2 步超过 60 字'}});
    return h.includes('提议无效')&&h.includes('第 2 步超过 60 字')&&!h.includes('>采用<')})());
  tools.useToolsInfo.setState({info:{route:'remote',localTask:false},failed:false});
  const off=view();
  check('Unavailable route keeps buttons disabled with a reason',/<button[^>]*disabled[^>]*>采用<\/button>/.test(off)&&off.includes('仅本机直连'));
  tools.useToolsInfo.setState(allowed);
  check('Read-only history cannot adopt',/<button[^>]*disabled[^>]*>采用<\/button>/.test(view({readOnly:true})));
  state.saveTask('prop-1',{...task,mode:'paused'});
  check('Existing task asks to replace',view().includes('替换当前任务'));
  state.saveTask('prop-1',undefined);
  check('Adopting saves the plan and marks the card',state.adoptProposal('prop-1','tu1',input)&&
    state.getTask('prop-1').plan.mode==='active'&&state.getProposalDecision('prop-1','tu1')==='adopted'&&
    view().includes('已采用')&&!view().includes('>采用<'));
  check('Invalid input is not adopted',!state.adoptProposal('prop-1','tu3',{goal:''})&&state.getProposalDecision('prop-1','tu3')===undefined);
  state.decideProposal('prop-1','tu4','ignored');
  check('Ignored card stays ignored after reload',unit(stateFile).getProposalDecision('prop-1','tu4')==='ignored'&&
    view({proposal:{id:'tu4',input,error:null}}).includes('已忽略'));
  state.saveTask('prop-1',undefined);
}
check('Reject empty, invalid or oversized input',!state.saveTask('trial',{...task,index:8})&&
  !state.saveTask('trial',{...task,goal:''})&&!state.validPlan({...task,confirmed:'x'.repeat(121)})&&
  !state.validPlan({...task,step:'z',steps:Array(7).fill('x')})&&!state.validPlan({...task,stop:'bad\nvalue'}));
state.saveTask('trial',task);
const markup=render();
check('Status row shows current step, not future plan',markup.includes('第 2/3 步')&&markup.includes('核对值')&&!markup.includes('未公开步骤Z'));
check('UI escapes text',!markup.includes('<img')&&markup.includes('&lt;img'));
const projected=state.startTaskTurn('trial','t1',true);
check('Only one current step reaches the model',projected.step==='核对值'&&projected.position===2&&projected.total===3&&
  !JSON.stringify(projected).includes('未公开步骤Z')&&!Object.hasOwn(projected,'steps'));
state.noteTaskResult('trial','t1',true,true);
state.noteTaskResult('trial','wrong',false,false);
check('Live receipts do not mark completion',state.getTask('trial').count.used===1&&
  state.getTask('trial').count.repeats===1&&state.getTask('trial').plan.index===1&&render().includes('回执 1/2'));
check('Restart restores user fields and drops transient counters',unit(stateFile).getTask('trial').plan.stop===task.stop&&
  !unit(stateFile).getTask('trial').count);
state.pauseTask('trial');
check('Paused state persists and does not project',!state.startTaskTurn('trial','t2',true)&&
  render().includes('已暂停')&&unit(stateFile).getTask('trial').plan.mode==='paused');
state.saveTask('trial',{...task,mode:'done'});
check('Completed tasks no longer sent',!state.startTaskTurn('trial','t3',true)&&render().includes('已完成'));
state.saveTask('trial');
check('Clearing removes saved plan',!unit(stateFile).getTask('trial').plan);
const key='inkfall.localTask.v1:corrupt';
values.set(key,'{bad');
check('Damaged storage fails closed',state.getTask('corrupt').volatile===true&&!state.startTaskTurn('corrupt','foo',true));
global.localStorage={...storage,setItem(){throw Error('full')}};
state.saveTask('limited',task);
check('Write failures reported without losing in-memory state',state.getTask('limited').volatile&&state.getTask('limited').plan.goal===task.goal);
global.localStorage=storage;
values.set('other-app','do not erase');
state.resetTasks();
check('History replacement clears task namespace only',values.size===1&&values.get('other-app')==='do not erase');

// Sample native handlers without a browser. The hook adapter supplies ephemeral input state.
const slots=[];let cursor=0,answer,closed=false,stopped=false;
const fake={...react,useSyncExternalStore:(_,get)=>get(),useLayoutEffect(){},useId:()=>'id-test',useRef:()=>({current:null}),
  useState(start){const ix=cursor++;if(!(ix in slots))slots[ix]=typeof start==='function'?start():start;
    return [slots[ix],value=>{slots[ix]=typeof value==='function'?value(slots[ix]):value}]}};
const controls=unit(source,{'../../services/chat/localTask.js':state,react:fake});
const options={original:task,draftText:'',detail:'',unsent:false,locked:false,close(){closed=true},apply(v){answer=v}};
const flatten=(e)=>{
  if(Array.isArray(e))return e.flatMap(flatten);
  if(!e||!e.props)return [];
  return [e,...flatten(e.props.children)];
};
function nodes(which='editor'){
  cursor=0;
  return flatten(which==='editor'?controls.TaskEditor(options):controls.TaskBar({...props,streaming:true,onStop(){stopped=true}}));
}
function pick(list,predicate){
  const found=list.find(x=>predicate(x.props,x.type));
  assert.ok(found,'Expected control missing');return found.props;
}
const button=name=>pick(nodes(),(p,t)=>t==='button'&&p.children===name);
pick(nodes(),p=>p['aria-label']==='设为第 3 步').onClick();
pick(nodes(),p=>p['aria-label']==='第 3 步内容').onChange({currentTarget:{value:'核对总数'}});
pick(nodes(),(_,t)=>t==='select').onChange({currentTarget:{value:'0'}});
pick(nodes(),p=>p.type==='checkbox').onChange({currentTarget:{checked:false}});
button('保存更改').onClick();
check('Step, directory visibility and zero-tool controls apply together',answer.steps[2]==='核对总数'&&answer.index===2&&
  answer.limit===0&&!answer.hideListing&&task.index===1&&task.steps[2]==='未公开步骤Z');
button('清除任务').onClick();
check('Clear requires deliberate second action',!!answer&&!!button('确认清除'));
button('确认清除').onClick();assert.equal(answer,undefined);
pick(nodes(),(_,t)=>t==='dialog').onCancel({preventDefault(){}});
check('Cancel closes without saving',closed&&!answer);
slots.length=0;
state.saveTask('trial',task);
pick(nodes('bar'),p=>p.children==='停止并暂停').onClick();
check('Pause during generation requests stop',stopped&&state.getTask('trial').plan.mode==='paused');
state.resetTasks();

// Exercise the actual chat dispatcher. The transport returns synthetic SSE events only.
const calls=[],saved=[];
const settings={readOnlySessions:new Set(),execRemoteDisabledSessions:new Set(),thinking:false,search:false};
let question='问一';
const stubs={
  './localTask.js':state,'../tools.js':tools,'../../utils/id.js':{createId:()=>crypto.randomUUID()},
  '../settings.js':{useSettings:{getState:()=>settings}},'../api/errors.js':{},'../mainView.js':{showChat(){}},
  '../api/client.js':{ApiError:class extends Error{},async *streamMessage(key,body){
    calls.push(structuredClone(body));
    yield {type:'message_start',message:{model:'fixture'}};
    yield {type:'content_block_start',index:0,content_block:{type:'tool_result',tool_use_id:'c1',content:'fixture',is_error:false}};
    yield {type:'content_block_start',index:1,content_block:{type:'text',text:'ok'}};
    yield {type:'message_delta',delta:{stop_reason:'end_turn'}};
    yield {type:'message_stop'};
  }},
  '../attachments.js':{useUploads:{getState:()=>({tasks:[]})}},
  './drafts.js':{prepareDraftMessage:()=>({text:question,files:[]}),getDraft:()=>({}),clearSentDraft(){},clearDraft(){},setDraftText(){}},
  '../pendingNote.js':unit(join(root,'services/pendingNote.ts')),
  './db.js':{async saveSession(s){saved.push(JSON.stringify(s))},async deleteSession(){}},
  './latestReminder.js':{createLatestReminder:()=>''},'./find.js':{},
  './branches.js':unit(join(base,'branches.ts')),'./types.js':unit(join(base,'types.ts')),
  './reply.js':unit(join(base,'reply.ts')),
  '../workbench.js':{useWorkbench:{getState:()=>({profile:null})}}
};
stubs['./compaction.js']=unit(join(base,'compaction.ts'),{'./branches.js':stubs['./branches.js'],'./reply.js':stubs['./reply.js']});
const chat=unit(join(root,'services/chat/store.ts'),stubs);
const store=chat.useChatStore;
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function send(id) {
  assert.ok(chat.sendMessage(id));
  for(let i=0;i<8;i++){await tick();if(!Object.keys(store.getState().streaming).length)break}
  assert.deepEqual(Object.keys(store.getState().streaming),[]);
  return store.getState().activeId;
}
async function dispatcher(){
  tools.useToolsInfo.setState(allowed);
  store.setState({ready:true});
  state.saveTask(null,task);
  const a=await send(null);
  check('First send claims new draft and transmits matching snapshot',!!a&&!state.getTask(null).plan&&
    state.getTask(a).count?.used===1&&calls[0]?.x_workbench.localTask?.goal===task.goal&&calls[0].x_workbench.session===a);
  question='问二';const b=await send(null);
  check('A different new conversation receives no prior plan',a!==b&&!calls[1].x_workbench.localTask&&!state.getTask(b).plan);
  question='问三';state.saveTask(a,{...task,goal:'新目标X',index:2});await send(a);
  check('Existing conversation uses exactly its revised goal',calls[2].x_workbench.localTask.goal==='新目标X'&&
    calls[2].x_workbench.localTask.step==='未公开步骤Z'&&!JSON.stringify(calls[2].messages).includes('未公开步骤Z'));
  state.pauseTask(a);await send(a);
  check('Paused send contains no task metadata',!Object.hasOwn(calls[3].x_workbench,'localTask'));
  state.saveTask(a,task);tools.useToolsInfo.setState({info:{route:'remote',localTask:true}});
  await send(a);
  check('Stale local task pauses before remote send',calls.length===4&&state.getTask(a).plan.mode==='paused');
  await send(a);
  check('Remote sender receives no state',!Object.hasOwn(calls[4].x_workbench,'localTask')&&!JSON.stringify(calls[4]).includes(task.goal));
  state.saveTask(a,task);
  check('State not copied into stored chat messages',saved.length>0&&saved.every(x=>!x.includes(task.goal)&&!x.includes('新目标X')&&!x.includes('localTask')));
  tools.useToolsInfo.setState(allowed);
  const first=store.getState().sessionCache[a].messages[1].id;
  chat.selectMessageVersion(a,first);
  check('Switching message branches pauses the plan',state.getTask(a).plan.mode==='paused');
  assert.ok(await chat.removeSession(a));
  check('Delete chat removes its saved state',!unit(stateFile).getTask(a).plan&&!state.getTask(a).plan);

  // Observe source behaviour first, then re-run the same cases against the final source.
  const probe={};
  const wait=async id=>{
    for(let i=0;i<12 && store.getState().streaming[id];i++)await tick();
    assert.equal(store.getState().streaming[id],undefined);
  };
  const absent=i=>calls[i]&&!Object.hasOwn(calls[i].x_workbench,'localTask');
  const inspect=(id,i)=>({calls:calls.length-i,attached:!!calls[i]?.x_workbench?.localTask,mode:state.getTask(id).plan?.mode??null});
  const fail={...allowed,failed:true};
  tools.useToolsInfo.setState(fail);
  state.saveTask(null,task);
  let off=calls.length;
  const pending=send(null);
  assert.equal(calls.length,off);
  tools.useToolsInfo.setState(allowed);
  const c=await pending;
  probe.hiddenDraft=inspect(c,off);
  off=calls.length;await send(c);
  probe.afterRecovery=inspect(c,off);
  question='旧记录'; const d=await send(null);
  question='新记录'; await send(d);
  const sess=store.getState().sessionCache[d],old=sess.messages[1];
  assert.equal(old.role,'assistant');
  const messages=sess.messages.map((m,i)=>i===0?{...m,files:[{id:'f',serverId:'fixture-id',name:'fixture.txt',size:3,isImage:false,mimeType:'text/plain'}]}:i===1?{...m,status:'error',error:{kind:'upload',message:'',retryable:true}}:m);
  store.setState(s=>({sessionCache:{...s.sessionCache,[d]:{...sess,messages}}}));
  state.saveTask(d,task);off=calls.length;
  chat.retryUpload(d,old.id);await wait(d);
  probe.retryHistory=inspect(d,off);
  state.saveTask(d,{...task,limit:0});
  off=calls.length;const changed=send(d);
  assert.equal(calls.length,off);tools.useToolsInfo.setState(fail);await changed;
  probe.lostCapability=inspect(d,off);
  tools.useToolsInfo.setState(allowed);
  state.saveTask(d,task);
  off=calls.length;const altered=send(d);assert.equal(calls.length,off);
  state.saveTask(d,{...task,goal:'替换发生在用户点击之后'});
  await altered;
  probe.changedPlan=inspect(d,off);
  probe.changedPlan.substituted=calls[off]?.x_workbench?.localTask?.goal==='替换发生在用户点击之后';
  question='只读测试';settings.readOnlySessions.add(d);state.saveTask(d,task);
  off=calls.length;await send(d);
  probe.readOnly={...inspect(d,off),readOnly:calls[off]?.x_workbench?.readOnly,execRemote:calls[off]?.x_workbench?.execRemote};
  settings.readOnlySessions.clear();
  const l0=calls.length;state.saveTask(d,{...task,limit:0});
  await send(d);
  probe.zeroLimit={...inspect(d,l0),limit:calls[l0]?.x_workbench?.localTask?.limit};
  const l1=calls.length;
  state.saveTask(d,{...task,mode:'done'});await send(d);
  probe.completed=inspect(d,l1);

  // An interrupted plain-text answer is eligible for Continue even in a tools profile.
  question='分段说明';const eid=await send(null);const esess=store.getState().sessionCache[eid];
  const last=esess.messages.at(-1);
  const interrupted={...last,prefix:true,blocks:[{type:'text',text:'保留既有正文',citations:[]}],status:'done',stopReason:'max_tokens'};
  assert.ok(stubs['./reply.js'].canContinueReply(interrupted));
  store.setState(x=>({sessionCache:{...x.sessionCache,[eid]:{...esess,messages:[esess.messages[0],interrupted]}}}));
  state.saveTask(eid,task);
  const orig=JSON.stringify(interrupted);
  off=calls.length;
  chat.continueReply(eid,interrupted.id);await wait(eid);
  const seen=store.getState().sessionCache[eid].messages.at(-1);
  probe.continue={...inspect(eid,off),same:JSON.stringify(seen)===orig,status:seen.status,
    kept:seen.blocks[0].text===interrupted.blocks[0].text,reason:seen.stopReason??null,
    retry:stubs['./reply.js'].canContinueReply(seen),error:seen.error?.kind??null};
  tools.useToolsInfo.setState(fail);
  const hidden=()=>html(react.createElement(ui.TaskBar,{...props,sessionId:eid,available:false}));
  check('Unavailable local task still offers a visible pause action',hidden().includes('暂停固定任务'));
  chat.continueReply(eid,interrupted.id);await wait(eid);
  check('Unavailable continuation pauses with a visible notice and no new request',
    calls.length===off&&state.getTask(eid).plan.mode==='paused'&&hidden().includes('原回答已保留')&&
    JSON.stringify(store.getState().sessionCache[eid].messages.at(-1))===orig);
  tools.useToolsInfo.setState(allowed);
  off=calls.length;chat.continueReply(eid,interrupted.id);await wait(eid);
  probe.pausedContinue=inspect(eid,off);

  check('Hidden draft is not sent during capability recovery',probe.hiddenDraft.calls===0 && probe.hiddenDraft.mode==='paused');
  check('Hidden draft does not automatically reactivate',probe.afterRecovery.calls===1&&!probe.afterRecovery.attached&&probe.afterRecovery.mode==='paused');
  check('Prior attachment retry pauses new task',probe.retryHistory.calls===1&&!probe.retryHistory.attached&&probe.retryHistory.mode==='paused');
  check('Changed capabilities cannot silently drop a zero limit',probe.lostCapability.calls===0&&probe.lostCapability.mode==='paused');
  check('Plan changes cannot rewrite a pending question',probe.changedPlan.calls===0&&!probe.changedPlan.substituted);
  check('Read-only keeps file scope and no remote execution',probe.readOnly.calls===1&&probe.readOnly.attached&&probe.readOnly.readOnly&&!probe.readOnly.execRemote);
  check('Zero limit reaches the sender as an integer',probe.zeroLimit.calls===1&&probe.zeroLimit.attached&&probe.zeroLimit.limit===0);
  check('Done sends without a plan',probe.completed.calls===1&&!probe.completed.attached&&probe.completed.mode==='done');
  check('Active continuation leaves the entire interrupted reply unchanged',probe.continue.calls===0&&probe.continue.same&&probe.continue.retry&&probe.continue.kept&&probe.continue.reason==='max_tokens');
  check('Explicitly pausing re-enables the same continuation',probe.pausedContinue.calls===1&&!probe.pausedContinue.attached);
  const hint=()=>html(react.createElement(ui.TaskBar,{...props,sessionId:eid}));
  state.saveTask(eid,task);
  check('Continuation hint shown in active session only',state.holdTaskContinuation(eid)&&hint().includes('已保留原回答')&&!render().includes('已保留原回答'));
  check('Transient hint does not persist',!unit(stateFile).getTask(eid).held);
  state.pauseTask(eid);
  check('Pausing clears continuation hint',!state.holdTaskContinuation(eid)&&!hint().includes('已保留原回答'));
  check('No new tasks leaked into history',saved.every(x=>!x.includes(task.goal)&&!x.includes('替换发生在用户点击之后')&&!x.includes('localTask')));
  const capBefore=calls.length;
  tools.useToolsInfo.setState(fail);
  await send(eid);
  tools.useToolsInfo.setState(allowed);
  check('Ordinary question remains available when a paused task is hidden',calls.length===capBefore+1&&!calls.at(-1).x_workbench.localTask);
  slots.length=0;
  const editorHtml=nodes().flatMap(n=>Array.isArray(n.props.children)?n.props.children:[n.props.children]).filter(v=>typeof v==='string').join(' ');
  check('User sees scope of zero calls and what is sent',editorHtml.includes('0 次禁止本轮模型调用工具') && editorHtml.includes('后续步骤留在本机'));
  // 复审 5：手动压缩也占着 streaming，这时回答中发送不收（不然没人结算）
  const draftsStub=stubs['./drafts.js'], realGetDraft=draftsStub.getDraft;
  draftsStub.getDraft=()=>({text:'压缩时补一句',attachments:[]});
  store.setState(s=>({streaming:{...s.streaming,cz:new AbortController()},compacting:{...s.compacting,cz:true}}));
  check('No note while compacting',(await chat.sendDuringReply('cz'))==='refused');
  store.setState(s=>({compacting:{...s.compacting,cz:false}}));
  check('Note queued during a real reply',(await chat.sendDuringReply('cz'))==='queued');
  draftsStub.getDraft=realGetDraft;
}
dispatcher().catch(e=>{console.error(e);process.exitCode=1});
