import {existsSync} from 'node:fs';
// Process ownership regressions. Real manager preflight is cancelled before spawn.
// The other tests substitute only in-memory handles, never OS PIDs.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {LlamaManager} from '../llama.mjs';
import {loadProfiles} from '../profiles.mjs';
import {discover,getTeam,workerLease} from '../supervisor-team.mjs';
const profiles=loadProfiles(resolve(import.meta.dirname, '../profiles'));
const path=resolve('tests/fixtures/missing/Qwen4-synthetic.gguf');
async function init(port=1){
  const config={route:'direct',remote:{baseUrl:'http://127.0.0.1:1/v1',host:'127.0.0.1',model:'unused',configured:true},
    llama:{model:path,exe:resolve('tests/fixtures/missing/disabled.exe'),port,ctx:8192,host:'127.0.0.1'}};
  const manager=new LlamaManager(config);
  // Both fixture paths are deliberately absent. A preflight cannot launch a real engine.
  assert.ok(!existsSync(path) && !existsSync(config.llama.exe));
  manager.refreshExternal=async()=>{};
  const deps={manager,config,profiles,closing:()=>false,inventory:async()=>[{path}]};
  const info=await discover(deps);
  assert(info.ready&&!info.running);
  const team=getTeam(deps,{target:info.target,launch:true,worker:'auto',materials:[]});
  const controller=new AbortController();
  return {manager,controller,member:team.members[0],lease:workerLease(deps,team,controller.signal,()=>{})};
}
test('真实 LlamaManager 在预检时取消，不需要 PID，也不把实例标识返回界面',{timeout:5000},async t=>{
  const srv=createServer((_req,res)=>{res.on('error',()=>{});});
  srv.listen(0,'127.0.0.1');await once(srv,'listening');
  t.after(()=>{srv.closeAllConnections();srv.close()});
  const {manager,controller,member,lease}=await init(srv.address().port);
  const stop=manager.stop.bind(manager);
  let stopped;
  manager.stop=()=>stopped=stop();
  const seen=once(manager,'state');
  const pending=lease.acquire(member);
  assert.deepEqual(await seen,['starting']);
  assert.equal(manager.status().pid,null);
  assert.equal(typeof manager.runToken,'symbol');
  assert(!('token' in manager.status())&&!('runToken' in manager.status()));
  controller.abort();
  await assert.rejects(pending);
  assert(stopped);await stopped;
  assert.equal(manager.runToken,undefined);assert.equal(manager.status().state,'stopped');
  await lease.release();
});
function startFake(manager){
  let stops=0;
  const install=()=>{
    manager.state='running';manager._startedAt='clock-same';
    manager._run={token:Symbol(),child:{pid:917},processExited:false};
  };
  manager.start=async()=>{install();return manager.status()};
  manager.stop=async()=>{stops++;manager.state='stopped';manager._run=null;return manager.status()};
  return {install,stops:()=>stops};
}
test('同一时间戳和合成 PID 重新出现时不停止替代实例',async()=>{
  const {manager,lease,member}=await init();const f=startFake(manager);
  await lease.acquire(member);
  const s=manager.status(),token=manager.runToken;
  f.install();assert.deepEqual(manager.status(),s);assert.notEqual(manager.runToken,token);
  await lease.release();assert.equal(f.stops(),0);assert.equal(manager.status().state,'running');
});
test('只释放由当前任务持有的实例，重复释放不起第二次作用',async()=>{
  const {manager,lease,member}=await init();const f=startFake(manager);
  await lease.acquire(member);lease.verify();await lease.release();await lease.release();
  assert.equal(f.stops(),1);assert.equal(manager.status().state,'stopped');
});
