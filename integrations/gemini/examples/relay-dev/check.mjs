// This sample uses the installed SDK and a read-only, single-route development host.
// No browser access. Only --live creates a real Relay task. One RPC per host process
// deliberately tests that the binding survives an extension/host restart.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
const here=fileURLToPath(new URL('.', import.meta.url));
const sdk=pathToFileURL(join(homedir(),'.local/share/relay-gemini-web/client.mjs'));
const { createRelayClient, newKey }=await import(sdk.href);
const relay=createRelayClient(async packet=>JSON.parse(execFileSync('python3',['-I','-B',join(here,'host.py')],{
  input:JSON.stringify(packet)+'\n',encoding:'utf8',timeout:35000,maxBuffer:2**20,
})));
const policy=await relay.hello();
assert.equal(policy.version,1);
assert.equal(policy.write,false);
assert.ok(policy.actions.includes('watch'));
assert.equal(policy.limits.dispatch,24000);
console.log(JSON.stringify({connected:true,policy}));
const [action,keyArg]=process.argv.slice(2);
if (action===undefined) process.exit(0);
assert.ok(['--live','--resume'].includes(action),'Use --live or --resume rw-UUID');
const key=action==='--live'?newKey():keyArg;
assert.match(key,/^rw-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
const file='verify-'+key+'.txt', path=join(here,'fixture',file);
if(action==='--live'){
  writeFileSync(path,'CHECK_'+crypto.randomUUID().replaceAll('-','').toUpperCase()+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({key,action:'dispatch'}));
  await relay.dispatch(key,{mode:'read',text:'只读当前目录 '+file+'。核对这一行完整标识符，逐字放在 evidence 中，核对后报告 done。'});
}
const expected=readFileSync(path,'utf8').trim();
assert.match(expected,/^CHECK_[0-9A-F]{32}$/);
for(let round=0;round<=30;round++){
  const view=await relay.watch(key);
  if(view.status==='done'){console.log(JSON.stringify({key,status:view.status}));break;}
  if(['queued','starting','running','stopping'].includes(view.status)){
    if(round===30)throw Error('Use --resume '+key);
    await wait(8000);continue;
  }
  assert.equal(view.status,'review','Inspect '+key+' manually before continuing');
  assert.equal(view.result?.outcome,'done');
  assert.ok(!view.reconciliation && !view.readPages?.length,'Manual review required for '+key);
  assert.ok(view.result.evidence.split(/[^0-9A-Za-z_]+/).includes(expected),'Incorrect result for '+key);
  let cursor=0,event;
  do{
    const page=await relay.pending(cursor);
    event=page.items.find(e=>e.key===key && e.id===view.id && e.noticeId===view.noticeId);
    cursor=page.nextCursor;
  }while(!event && cursor!==null);
  assert.ok(event,'Check current notification for '+key);
  const done=await relay.accept(key,event.noticeId,'已独立读回隔离目录的随机标识，逐字核对与 evidence 一致。');
  assert.equal(done.status,'done');
  assert.equal((await relay.watch(key)).status,'done');
  console.log(JSON.stringify({key,verified:true,pendingMatched:true,status:done.status}));
  break;
}
