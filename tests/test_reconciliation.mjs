import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Supervisor } from '../src/supervisor.mjs';
import { holdWrite, needsReconciliation, recoveryAction } from '../src/supervisor/recovery.mjs';

test('only unsent writes start automatically, late completion and live attachments stay on their own turn', () => {
  const write={mode:'write',threadId:'t',turnPending:true}, read={...write,mode:'read'};
  for (const status of ['failed','interrupted','inProgress','newState',null]) {
    const prior=status ? { id:'old',status } : undefined;
    for (const item of [write,{...write,worktree:true},{...write,host:'arch'},{...write,resumePlan:{kind:'recover'}}])
      assert.equal(recoveryAction(item,prior,'idle'),'hold');
    assert.equal(recoveryAction(write,{status:'completed'},'idle'),'result');
    assert.equal(recoveryAction(write,{status:'inProgress'},'active'),'attach');
    if (status && status!=='newState') {
      assert.equal(recoveryAction(read,prior,'idle'),'start');
      assert.equal(recoveryAction({...write,resumePlan:{kind:'followup'}},prior,'idle'),'result');
    }
  }
  assert.equal(recoveryAction({mode:'write',threadId:'t',turnPending:false},undefined,'idle'),'start');
  assert.equal(recoveryAction({...write,turnPending:false,turnId:'old'},undefined,'idle'),'hold');
  assert.equal(recoveryAction({...read,resumePlan:{kind:'recover'}},undefined,'idle'),'unknown');
  const t={...write};
  holdWrite(t,{id:'original',status:'interrupted'},'idle');
  assert(t.lease && needsReconciliation(t));
  assert.equal(t.reconciliation.turnId,'original');
  assert.equal(t.savedOutcome.outcome,'blocked');
  assert.equal(t.turnPending,false);
});

test('paused native write goal requires reconciliation, a finished goal is delivered without activation', async () => {
  for (const status of ['paused','complete','active']) {
    const supervisor=new Supervisor({});
    supervisor.saveObservation=()=>{};
    const t={threadId:'thread',mode:'write',goalMode:true,runKey:'key',recovering:true,turnPending:true};
    supervisor.store.persist=()=>{};
    const calls=[];
    const run={ end() {},rpc:{ async request(method) {
      calls.push(method);
      if (method==='thread/goal/get') return {goal:{objective:'[codex-relay:key]\nwork',status}};
      if (method==='thread/turns/list') return {data:[{id:'one',status:'completed',items:[{type:'agentMessage',text:'result'}]}]};
      throw Error('unexpected mutation');
    } } };
    await supervisor.executeGoal(t,run,Promise.resolve(),false,'idle');
    assert.equal(t.savedOutcome.outcome,status==='complete'?'done':'blocked');
    assert.equal(!!t.reconciliation,status!=='complete');
    assert.deepEqual(calls,['thread/goal/get','thread/turns/list']);
  }
});

test('historical failed cleanup does not delay foreground recovery and rechecks status before running', async t => {
  const task={id:'old',status:'done',mergeStatus:'merged',worktreePath:'/unused',worktreeCleanupError:'pending'};
  const original={...task,id:'ok',worktreeCleanupError:undefined};
  const store={tasks:new Map([[task.id,task],[original.id,original]]),schedulingTasks:()=>[]};
  const sup=new Supervisor(store), calls=[];
  sup.schedule=()=>{};
  sup.cleanupAcceptedWorktree=async item=>calls.push(item.id);
  t.after(()=>sup.stop());
  await sup.recover();
  assert.deepEqual(calls,['ok']);
  task.status='queued';
  sup.startMaintenance();
  await delay(1300);
  assert.deepEqual(calls,['ok']);
  assert.equal(sup.deferredCleanup.length,0);
});
