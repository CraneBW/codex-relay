import { test } from 'node:test';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { checkPreviousWorker,prepareUpgrade,waitForWorker } from '../scripts/service-ready.mjs';
import { WorkerClient } from '../src/worker-client.mjs';
import { environment, repo, success } from './release-fixture.mjs';

test('terminal dispatch and follow-up are local, scoped and bound to the reviewed event', async t => {
  const dir = realpathSync(mkdtempSync('/tmp/relay-terminal-'));
  const env = { ...environment(dir), CODEX_RELAY_CODEX:join(repo,'tests/fake_codex.py'),
    RELAY_FIXTURE:dir, CODEX_RELAY_TARGET_DATA:join(dir,'targets') };
  const data = join(env.HOME,'.local/state/codex-relay-cli');
  const socket = join('/tmp','codex-relay-cli-'+process.getuid()+'-'+createHash('sha256').update(data).digest('hex').slice(0,12));
  const cwd = join(dir,'Gemini 本地项目');
  mkdirSync(cwd); mkdirSync(env.CODEX_HOME);
  const entry = join(repo,'scripts/relay.mjs');
  const worker = spawn(process.execPath,[entry,'--worker'],{env,stdio:['ignore','ignore','inherit']});
  const exited = once(worker,'exit');
  t.after(async () => {
    worker.kill('SIGTERM'); await exited;
    for (const file of [socket,dir]) rmSync(file,{recursive:true,force:true});
  });
  const run = (...args) => spawnSync(process.execPath,[entry,...args,'--json'],{env,cwd,timeout:10000,encoding:'utf8'});
  const call = (...args) => JSON.parse(success(run(...args)));
  for(let i=0;i<40 && run('health').status!==0;i++) await delay(40);
  const health = call('health');
  assert.ok(health.capabilities.includes('terminal.local'));
  const client = new WorkerClient(join(socket,'events.sock'));
  try {
    await assert.rejects(client.request('prepareUpgrade',{buildId:health.buildId}),/校验/);
  } finally { client.close(); }
  const lease=await prepareUpgrade(socket,data);
  try {
    assert.equal(call('health').buildId,health.buildId);
    assert.match(run('dispatch','--key','forbidden','QUICK').stderr,/切换后台/);
    await assert.rejects(prepareUpgrade(socket,data),/另一安装进程/);
    assert.equal(call('list').total,0);
  } finally { lease.close(); }
  await waitForWorker(join(socket,'events.sock'),health.buildId,300);
  await assert.rejects(waitForWorker(join(socket,'events.sock'),'old-build',100),/目标版本/);
  const input = ['dispatch','--key','one','--effort','persistent','QUICK read'];
  const job = call(...input);
  assert.deepEqual([job.cwd,job.mode,job.effort],[cwd,'read','persistent']);
  assert.equal(call(...input).id,job.id);
  const first = call('wait',job.id,'--timeout','6');
  assert.equal(first.status,'review');
  assert.ok(first.result.summary);
  assert.equal(call('reply',job.id).result.summary, first.result.summary);
  assert.equal(call('list').total,1);
  assert.equal(call('list','-C',dir).total,0);
  assert.equal(run('reply',job.id,'-C',dir).status,1);
  assert.equal(run('accept',job.id,'--notice',first.noticeId,'unchecked').status,1);
  const next = call('reply',job.id,'--wait','QUICK second');
  assert.equal(next.threadId,first.threadId);
  assert.notEqual(next.noticeId,first.noticeId);
  assert.equal(call('review',job.id).noticeId,next.noticeId);
  assert.equal(run('accept',job.id,'--notice',first.noticeId,'stale').status,1);
  assert.equal(call('accept',job.id,'--notice',next.noticeId,'verified').status,'done');
  const second = call('dispatch','--write','--wait','QUICK write');
  assert.deepEqual([second.mode,second.status],['write','review']);
  assert.equal(run('dispatch','--mode','invalid','QUICK').status,1);
  const blocked = call('gemini','BLOCK needs details');
  assert.equal(blocked.next.action,'resolve');
  assert.ok(blocked.next.followup.includes(blocked.noticeId));
  assert.ok(call('inbox').tasks.some(t=>t.id===blocked.id));
  assert.equal(run('gemini','--follow-up',blocked.id,'--notice',first.noticeId,'QUICK wrong').status,1);
  const fixed = call('gemini','--follow-up',blocked.id,'--notice',blocked.noticeId,'QUICK verified details');
  assert.equal(fixed.next.action, 'verify');
  assert.equal(fixed.threadId,blocked.threadId);
  assert.ok(fixed.next.accept.includes(fixed.noticeId));
  assert.equal(call('accept',fixed.id,'--notice',fixed.noticeId,'verified resolving the blocker').status,'done');
  assert.equal(call('gemini','--watch',fixed.id).next.action,'report');
  const review = call('gemini','--position','check both sides','QUICK LONG_ASTRA');
  assert.equal(review.next.action,'verify');
  assert.equal(review.model,'gpt-6.3-astra');
  assert.ok(review.result.previewOnly && review.readPages.length);
  let text = '', offset = 0;
  do {
    const part = call('read',review.id,'--key',review.result.replyKey,'--offset',String(offset));
    text += part.text; offset = part.nextOffset;
  } while (offset !== null);
  assert.ok(text.endsWith('建议尾') && text.includes('证据尾'));
  assert.equal(call('accept',review.id,'--notice',review.noticeId,'compared evidence').status,'done');
  const held = call('dispatch','--timeout','0','HOLD');
  assert.equal(held.waitTimedOut,true);
  await assert.rejects(prepareUpgrade(socket,data),/活动任务/);
  assert.throws(()=>checkPreviousWorker(data),/活动任务/);
  assert.equal(call('cancel',held.id).status,'cancelled');
});
