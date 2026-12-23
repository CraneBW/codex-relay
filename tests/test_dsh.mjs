import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply } from '../dist/dsh.mjs';

const codex = fileURLToPath(new URL('./fake_codex.py', import.meta.url));
const scope = new AbortController().signal;
async function until(check) {
  for (let i = 0; i < 180; i++) {
    const result = await check();
    if (result) return result;
    await delay(50);
  }
  assert.fail('Timed out waiting for a Relay state change');
}

test('DSH dispatches in its session workspace and returns delivery and blockers only to the owner', async t => {
  const directory = realpathSync(mkdtempSync('/tmp/relay-dsh-test-'));
  const project = join(directory, 'project'), state = join(directory, 'state');
  mkdirSync(project);
  const tools = new Map(), agents = new Map(), cleanup = [];
  const warnings = [];
  let readOnly = false, board, guide, sessionEvent;
  const ctx = {
    tools:{ register(tool) { tools.set(tool.name, tool); } },
    agents:{ get(id) { return agents.get(id); }, list() { return [...agents.values()]; } },
    connection:{ fetch:{ register(route) {
      assert.equal(route.path, '/api/codex-relay/board');
      assert.deepEqual(route.methods, ['POST']);
      board = async (endpoint, payload, signal) => (await route.fetch(new Request('http://localhost' + route.path, {
        method:'POST', signal, body:JSON.stringify({ endpoint, payload }),
      }))).json();
    } } },
    on(event, listener) { assert.equal(event, 'session/event'); sessionEvent = listener; },
    effect(start) { cleanup.push(start()); },
    systemPrompt:{ section(value) { guide = value; } },
    sessionPersistence:{ async flush() {} },
    get(name) { if (name === 'sandboxPolicy') return { resolve:() => ({ mode:readOnly ? 'read-only' : 'workspace-write' }) }; },
    logger:{ warn(message) { warnings.push(message); } },
    subprocess:{
      spawn({ argv, cwd, env }) {
        const child = spawn(argv[0], argv.slice(1), { cwd, stdio:['pipe','ignore','inherit'], env:{
          ...process.env, ...env, CODEX_RELAY_CODEX:codex, RELAY_FIXTURE:directory,
          CODEX_RELAY_TARGET_DATA:join(directory, 'targets'), CODEX_RELAY_HANDOFF_REMINDER_MS:'90000',
        } });
        const done = new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }));
        });
        return { stdin:child.stdin, done, terminate:() => child.kill('SIGTERM') };
      },
    },
  };
  const add = id => {
    const messages = [];
    const agent = {
      id, session:{ header:{ cwd:project } }, messages,
      followup() { assert.fail('Relay notice must not enter the user follow-up queue'); },
      steer:message => messages.push(message),
    };
    agents.set(id, agent);
    return agent;
  };
  const first = add('first-session'), second = add('second-session');
  // This test exercises ctx.subprocess fallback. benchmark_service.py also uses
  // the real user service manager in a separate disposable profile.
  const oldMode = process.env.CODEX_RELAY_HOST_MODE;
  process.env.CODEX_RELAY_HOST_MODE = 'inline';
  t.after(() => {
    if (oldMode == null) delete process.env.CODEX_RELAY_HOST_MODE;
    else process.env.CODEX_RELAY_HOST_MODE = oldMode;
  });
  apply(ctx, { stateDir:state });
  assert.equal(guide.name, 'tool:codex-relay');
  assert.match(guide.text, /relay_dispatch.*expectedNotice/s);
  assert.match(guide.text, /持续模式.*effort=persistent/);
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
    const runtime = createHash('sha256').update(state).digest('hex').slice(0, 16);
    rmSync(join('/tmp', `codex-relay-dsh-${process.getuid()}-${runtime}`), { recursive:true, force:true });
    rmSync(directory, { recursive:true, force:true });
  });
  const call = (method, args, agent = first) => tools.get('relay_' + method).execute(args, { agent, signal:scope });
  const spec = { requestKey:'initial', title:'Workspace check', goal:'QUICK', mode:'read', effort:'persistent' };
  const task = await call('dispatch', spec);
  assert.deepEqual([task.model, task.effort], ['gpt-6.3-astra', 'persistent']);
  assert.equal(task.executionCwd, project);
  assert.equal(task.usage, undefined);
  assert.equal((await call('dispatch', spec)).id, task.id);
  const received = await until(() => first.messages[0]);
  assert.deepEqual(received.source, { kind:'codex-relay', form:'notice', summary:'Codex Relay 通知' });
  assert.equal(second.messages.length, 0);
  assert.match(received.content[0].text, /Codex 已交付/);
  const review = await call('inspect', { id:task.id });
  assert.equal(review.status, 'review');
  const page = await board('page', {}, scope);
  assert.match(page.value, /Content-Security-Policy.*Codex 调度台/s);
  const view = await board('board', { selected:task.id }, scope);
  assert.equal(view.ok, true);
  assert.equal(view.value.selected.status, 'review');
  assert.equal(view.value.selected.id, task.id);
  assert.equal((await board('dispatch', spec, scope)).ok, false);
  assert.equal((await board('board', { origin:first.id }, scope)).ok, false);
  assert.equal(review.executionCwd, project);
  assert.match(review.sessionName, /^DSH派出_\d{2}_\d{2}_\d{2}_Workspace check$/);
  assert(received.content[0].text.includes(review.noticeId));
  await assert.rejects(call('inspect', { id:task.id }, second), /没有这项派单/);
  await assert.rejects(call('inspect', { id:task.id, origin:first.id }), /Unrecognized key/);
  const accept = { id:task.id, action:'accept', expectedNotice:review.noticeId, note:'Checked hostname and workspace' };
  await assert.rejects(call('control', accept), /核对这笔任务/);
  const started = await call('inspect', { id:task.id, review:true, expectedNotice:review.noticeId });
  assert.deepEqual(started.result, review.result);
  assert.equal(started.handoffState, 'started');
  assert.equal(started.usage, undefined);
  const accepted = await call('control', accept);
  assert.equal(accepted.status, 'done');
  assert.equal(accepted.id, task.id);
  assert.equal(accepted.result, undefined);
  await call('control', { id:task.id, action:'resume', note:'QUICK check again', model:'gpt-6.3-astra', effort:'max' });
  await until(() => first.messages.length === 2);
  const resumed = await call('inspect', { id:task.id });
  assert.deepEqual([resumed.model, resumed.effort], ['gpt-6.3-astra', 'max']);
  assert.equal(resumed.threadId, review.threadId);
  assert.equal(resumed.sessionName, review.sessionName);
  assert.notEqual(resumed.noticeId, review.noticeId);

  const blocker = await call('dispatch', { ...spec, requestKey:'block', goal:'BLOCK needs input' }, second);
  agents.delete(second.id);
  const blocked = await until(() => {
    const db = new DatabaseSync(join(state, 'tasks.sqlite'), { readOnly:true });
    try {
      const row = db.prepare('SELECT t.body,n.attempts FROM tasks t JOIN notices n ON n.task_id=t.id WHERE t.id=?').get(blocker.id);
      if (!row) return;
      const task = JSON.parse(row.body);
      if (task.delivery === 'retry') return { task, attempts:row.attempts };
    } finally { db.close(); }
  });
  assert.equal(blocked.task.status, 'blocked');
  assert.equal(blocked.attempts, 0);
  assert.match(blocked.task.deliveryError, /原 DSH 对话尚未加载/);
  assert.equal(second.messages.length, 0);
  assert.equal(first.messages.length, 2);
  agents.set(second.id, second);
  const liveBlocker = await call('dispatch', { ...spec, requestKey:'live-blocker', goal:'BLOCK needs input' }, second);
  const directBlocker = await until(() => second.messages.find(message => message.content[0].text.includes(liveBlocker.id)));
  assert.equal(directBlocker.source.form, 'notice');
  assert.equal((await call('inspect', { id:liveBlocker.id }, second)).status, 'blocked');
  assert.equal(first.messages.length, 2);
  const userMessage = (agent, text, kind = 'user') => sessionEvent(agent.session, {
    type:'user/message', data:{ source:{ kind }, content:[{ type:'text', text }] },
  });
  await assert.rejects(call('inspect', { id:liveBlocker.id }), /当前 DSH 对话没有这项派单/);
  await assert.rejects(call('adopt', { id:liveBlocker.id }), /请先明确/);
  userMessage(first, '接管 ' + liveBlocker.id, 'codex-relay');
  await assert.rejects(call('adopt', { id:liveBlocker.id }), /请先明确/);
  userMessage(first, liveBlocker.id + ' ' + resumed.id + ' 这两个任务阻塞');
  sessionEvent(first.session, { type:'turn/end' });
  userMessage(first, '接管这两个任务‘');
  const moved = await call('adopt', { id:liveBlocker.id });
  assert.equal(moved.adoptedCount, 1);
  await until(() => first.messages.find(message => message.content[0].text.includes(liveBlocker.id)));
  const taken = await call('inspect', { id:liveBlocker.id });
  assert.equal(taken.noticeId, moved.tasks[0].noticeId);
  assert.equal(taken.status, 'blocked');
  await assert.rejects(call('inspect', { id:liveBlocker.id }, second), /当前 DSH 对话没有这项派单/);
  sessionEvent(first.session, { type:'turn/end' });
  await assert.rejects(call('adopt', { scope:'conversation' }), /请先明确/);
  userMessage(first, '查看之前派出去的任务');
  assert.equal((await call('adopt', { scope:'conversation' })).adoptedCount, 1);
  const full = await call('dispatch', { ...spec, requestKey:'explicit-full', mode:'write', permission:'full' });
  const fullReview = await until(async () => {
    const view = await call('inspect', { id:full.id });
    return view.status === 'review' ? view : null;
  });
  assert.equal(fullReview.permission, 'full');
  assert.equal(fullReview.sandbox, 'danger-full-access');
  assert.equal(fullReview.approvalPolicy, 'never');
  await call('control', { id:full.id, action:'resume', note:'QUICK verify again', permission:'default' });
  const changed = await until(async () => {
    const view = await call('inspect', { id:full.id });
    return view.status === 'review' && view.noticeId !== fullReview.noticeId ? view : null;
  });
  assert.equal(changed.permission, 'default');
  assert.equal(changed.threadId, fullReview.threadId);
  readOnly = true;
  await assert.rejects(call('dispatch', { ...spec, mode:'write' }), /DSH 会话为只读/);
  await assert.rejects(call('dispatch', { ...spec, permission:'full' }), /DSH 会话为只读/);
  for (const view of [resumed, changed])
    await call('inspect', { id:view.id, review:true, expectedNotice:view.noticeId });
  const readReceipt = { id:resumed.id, expectedNotice:resumed.noticeId, note:'Checked the follow-up evidence' };
  const writeReceipt = { id:changed.id, expectedNotice:changed.noticeId, note:'Checked the writable follow-up' };
  await assert.rejects(call('control', { action:'accept', items:[readReceipt, writeReceipt] }), /无法继续或验收这个写入/);
  assert.equal((await call('inspect', { id:resumed.id })).status, 'review');
  assert.equal((await call('control', { action:'accept', items:[readReceipt] })).tasks[0].status, 'done');
  assert.equal((await call('inspect', { id:changed.id })).status, 'review');
  assert.equal(statSync(state).mode & 0o077, 0);
  assert.deepEqual(warnings, []);
});
