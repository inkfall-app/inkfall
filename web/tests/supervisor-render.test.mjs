// Static React rendering only. No DOM, Electron, model endpoint or user profile.
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {compileFunction} from 'node:vm';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import * as service from '../src/services/supervisor.ts';
const req=createRequire(resolve(process.env.INKFALL_DEPS || 'web','package.json'));
const {swc}=req('@rspack/core').experiments;
const React=req('react'),{renderToStaticMarkup}=req('react-dom/server');
const filename=resolve('web/src/components/supervisor/SupervisorPage.tsx');
const src=readFileSync(filename,'utf8')+'\nexport {Progress, Panel};\n';
const {code}=swc.transformSync(src,{filename,module:{type:'commonjs'},jsc:{
  target:'es2022',parser:{syntax:'typescript',tsx:true},transform:{react:{runtime:'automatic'}}}});
const exports={};
const zhPick=(zh)=>zh;
let pick=zhPick;
function local(id){
  if(['react','react/jsx-runtime','react-dom'].includes(id))return req(id);
  if(id.endsWith('/supervisor.js'))return service;
  if(id.endsWith('/settingsDialogState.js'))return {openSettings(){throw Error('unexpected')}};
  if(id.endsWith('/i18n/index.js'))return {useBilingual:()=>pick,bilingual:(zh,en)=>pick(zh,en)};
  if(id.endsWith('/mainView.js'))return {showChat(){throw Error('unexpected')}};
  if(id.endsWith('module.css'))return {__esModule:true,default:new Proxy({},{get:(_,k)=>k})};
  throw Error('unbound '+id);
}
compileFunction(code,['exports','require'],{filename})(exports,local);
const html=(component,props)=>renderToStaticMarkup(React.createElement(exports[component],props));
test('主管页是整页而不是弹窗，流程条三站在开始前都不亮',()=>{
  const page=html('SupervisorPage',{});
  assert.match(page,/<section[^>]*aria-labelledby="supervisor-title"/);
  assert.doesNotMatch(page,/<dialog/);
  assert.match(page,/aria-label="协作流程" data-state="idle"/);
  assert.equal((page.match(/data-state="idle"/g)||[]).length,4);
  assert.doesNotMatch(page,/aria-current="step"/);
});
test('英文界面里没有中文',()=>{
  pick=(_zh,en)=>en;
  try{
    assert.doesNotMatch(html('SupervisorPage',{}),/[\u4e00-\u9fff]/);
    const meter={calls:2,input:10,output:5,reported:1};
    const run={...service.initialRun(),state:'done',usage:{cloud:meter,local:{...meter,calls:0}},
      steps:[{task:'a',check:'b'},{task:'c',check:'d'}],results:[{ok:true,reads:[1,2],text:'x'}]};
    const done=service.updateRun({...run,state:'running'},{type:'verification',step:1,verdict:'pass',reason:'fine',quote:'q'});
    assert.doesNotMatch(html('Progress',{run:{...done,phase:'Done',state:'done'}}),/[\u4e00-\u9fff]/);
  }finally{pick=zhPick;service.setSupervisorText(zhPick);}
});
test('流程条按收到的事件走到规划、执行、复核',()=>{
  const run=service.initialRun();
  assert.equal(exports.stageOf(undefined),null);
  assert.equal(exports.stageOf(run),'plan');
  const planned={...run,steps:[{task:'甲',check:'甲'},{task:'乙',check:'乙'}]};
  assert.equal(exports.stageOf(planned),'work');
  assert.equal(exports.stageOf({...planned,results:[{ok:true,reads:[],text:'a'}]}),'work');
  const reviewed={...planned,results:[{ok:true,reads:[],text:'a'},{ok:true,reads:[],text:'b'}]};
  assert.equal(exports.stageOf(reviewed),'review');
  assert.equal(exports.stageOf(service.updateRun(reviewed,{type:'revise',step:2,instruction:'再查'})),'work');
});
test('默认只发状态，保留逐次确认，未配置不能开始',()=>{
  const a=html('Panel',{close(){}});
  assert.match(a,/<section[^>]*aria-labelledby="supervisor-title"/);
  assert.match(a,/<option value="status" selected=""/);
  assert.match(a,/<option value="2" selected=""/);
  assert.match(a,/<option value="1024" selected=""/);
  assert.match(a,/<input type="checkbox" disabled=""/);
  assert.match(a,/<button[^>]*disabled=""[^>]*>开始协作/);
  assert.match(a,/资料正文不会发给主管/);
  assert.doesNotMatch(a,/checked=""|<option value="(?:full|excerpt)" selected/);
});
test('候选、失败和最终成果的文案分开，模型文本按普通文字显示',()=>{
  const run={...service.initialRun(),steps:[{task:'合成',check:'核验'}],
    results:[{ok:true,reads:[1],text:'<strong>示例</strong>'}],phase:'演示'};
  const busy=html('Progress',{run}),err=html('Progress',{run:{...run,state:'error'}}),
      done=html('Progress',{run:{...run,state:'done'}});
  assert.match(busy,/role="status" aria-live="polite"/);
  assert.doesNotMatch(busy,/复制最终成果|复制最后一步/);
  assert.match(err,/复制最后一步结果/);assert.doesNotMatch(err,/复制最终成果/);
  assert.match(done,/复制最终成果/);assert.match(done,/&lt;strong&gt;示例&lt;\/strong&gt;/);
  assert.doesNotMatch(done,/<strong>示例/);
});
test('首步返工时，界面清掉所有后续旧答案',()=>{
  const old={...service.initialRun(),steps:[{task:'甲',check:'甲'},{task:'乙',check:'乙'}],
    results:[{ok:true,reads:[],text:'OLD_A'},{ok:true,reads:[],text:'OLD_B'}]};
  const run=service.updateRun(old,{type:'revise',step:1,instruction:'重新核对'});
  assert.equal(run.results.length,0);assert.doesNotMatch(html('Progress',{run}),/OLD_A|OLD_B/);
  assert.equal(old.results.length,2);
});
