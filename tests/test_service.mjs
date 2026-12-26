import { directory as dir, issueFixtureKey } from './private-context.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { serviceEnvironment } from '../src/worker-service.mjs';
import { decodeMethod, encodeMethod, replayableRead } from '../src/protocol.mjs';
import { signPayload } from '../src/context-proof.mjs';
import { checkRouteReady, contextKey } from '../src/context.mjs';
import { Store } from '../src/store.mjs';
import { Notices } from '../src/notices.mjs';

test('service only inherits execution settings and has no route or host credentials', () => {
  const env = serviceEnvironment('ag', dir, dir, { HOME:dir, CODEX_RELAY_CODEX:'/fixture', CODEX_RELAY_COMMAND_IDLE_MS:'200',
    ANTIGRAVITY_LS_ADDRESS:'host', ANTIGRAVITY_AGENTAPI_EXE:'helper', CODEX_RELAY_AGENTAPI:'host-helper',
    CODEX_RELAY_REPLY_ROUTE:'s-00000000', HOST_TOKEN:'test', CODEX_RELAY_TERMINAL:'1' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME','CODEX_RELAY_DATA','CODEX_RELAY_SOCKET_DIR','CODEX_RELAY_JOB_SCOPES',
    'CODEX_RELAY_SERVICE','CODEX_RELAY_CODEX','CODEX_RELAY_COMMAND_IDLE_MS'].sort());
});

test('route proofs are bound to worker generation and exact address', () => {
  const replyRoute='d-a9912bcd';
  assert.throws(() => issueFixtureKey(join(dir, 'wrong.key')), { code:'ERR_ASSERTION' });
  issueFixtureKey(contextKey);
  assert.throws(() => issueFixtureKey(contextKey), { code:'EEXIST' });
  const hostProof=signPayload(contextKey,['route-ready',replyRoute]);
  assert(checkRouteReady({replyRoute,hostProof}));
  assert(!checkRouteReady({replyRoute:'s-a9912bcd',hostProof}));
  issueFixtureKey(contextKey, true);
  assert(!checkRouteReady({replyRoute,hostProof}));
  assert(!checkRouteReady({replyRoute,hostProof:'invalid'}));
  assert.equal(encodeMethod('routeReady',{}),'v14/routeReady');
  assert.equal(decodeMethod('v14/routeReady'),'routeReady');
  assert.equal(decodeMethod('v16/control'),'v16/control');
  assert.equal(encodeMethod('dispatch',{}),'v15/dispatch');
  assert.equal(encodeMethod('inspect',{messagesAfter:0}),'v15/inspect');
  assert(!replayableRead('inspect',{waitForUser:true}));
  assert(!replayableRead('routeReady',{}));
});

test('sender reconnect shortens only matching offline retries and respects quota, handoff and delivered rows', () => {
  const store=new Store(dir), notices=new Notices(store);
  const route='s-11111111', now=Date.now();
  const retryAt=now+30000, origin='00000000-0000-4000-8000-000000000001';
  try {
    const make = (id,fields,delivered=0) => {
      let task=store.persist({id,origin,requestKey:id,kind:'execution',status:'review',title:id,mode:'read',
        goal:'example',events:[],commands:[],replyRoute:route,created:new Date().toISOString(),cwd:dir},true);
      task=store.persist({...task,delivery:'retry',noticeRouteWaiting:true,...fields},false,null,{delivered,retryAt});
      return task;
    };
    make('right',{});
    make('reminder',{delivery:'sent',handoffState:'retry',handoffReminderAt:new Date(retryAt).toISOString()},1);
    make('ordinary',{noticeRouteWaiting:false});
    make('quota',{handoffQuotaUntil:new Date(retryAt+1000).toISOString()});
    make('asking',{handoffState:'waiting_user'});
    make('wrong',{replyRoute:'d-11111111'});
    make('already',{delivery:'sent',handoffState:'awaiting'},1);
    const lookup = store.db.prepare('SELECT task_id,retry_at,attempts FROM notices');
    assert.equal(notices.routeReady(route),2);
    assert.equal(notices.routeReady(route),0);
    const rows=lookup.all();
    assert.equal(rows.length,7);
    for(const row of rows) {
      assert.equal(row.retry_at<retryAt,['right','reminder'].includes(row.task_id),row.task_id);
      assert.equal(row.attempts,0);
    }
  } finally { notices.close();store.close(); }
});

test('an unavailable host executable leaves a routed notice pending', async () => {
  const { sendNotice, startNoticeSender, routeUnavailable } = await import('../src/notice-transport.mjs');
  const route='d-12348abc', prior=process.env.CODEX_RELAY_AGENTAPI;
  const close=await startNoticeSender(route, { directory:dir });
  try {
    process.env.CODEX_RELAY_AGENTAPI=join(dir,'unavailable');
    await assert.rejects(sendNotice(route, 'deadbeef-cafe-4fab-8000-111111111111', 'receipt', undefined, true),
      error => error.code===routeUnavailable && /agentapi/.test(error.message));
  } finally {
    if (prior === undefined) delete process.env.CODEX_RELAY_AGENTAPI;
    else process.env.CODEX_RELAY_AGENTAPI=prior;
    await close();
  }
});
