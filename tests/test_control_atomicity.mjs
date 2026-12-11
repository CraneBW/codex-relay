import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'relay-control-')));
process.env.CODEX_RELAY_SOCKET_DIR = base;
writeFileSync(join(base, 'context.key'), 'k'.repeat(32), { mode:0o600 });
process.on('exit', () => rmSync(base, { recursive:true, force:true }));
const { sign } = await import('../src/context.mjs');
const { Notices } = await import('../src/notices.mjs');
const { Store } = await import('../src/store.mjs');
const { Supervisor } = await import('../src/supervisor.mjs');

const origin = randomUUID();

function environment(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

async function until(check, message, timeout = 5000) {
  const deadline = performance.now() + timeout;
  while (!check()) {
    assert.ok(performance.now() < deadline, message);
    await delay(10);
  }
}

// Keep the runner's original task reference through interrupt and settlement, as execute() does.
class TestSupervisor extends Supervisor {
  starts = [];
  interrupts = [];
  execute(task) {
    const { promise:closed, resolve } = Promise.withResolvers();
    task.threadId ??= randomUUID();
    task.turnId = randomUUID();
    task.status = 'running';
    this.store.persist(task);
    this.starts.push(task.id);
    const rpc = { request:async method => {
      this.interrupts.push({ method, intent:task.intent?.kind, current:this.store.tasks.get(task.id) === task,
        statuses:[...this.store.tasks.values()].map(t => t.status) });
      this.finish(task.id);
    } };
    this.runs.set(task.id, { task, rpc, closed, ended:closed, resolve });
  }
  finish(id, outcome) {
    const run = this.runs.get(id);
    this.runs.delete(id);
    if (outcome) run.task.savedOutcome = { outcome, summary:'Checkpoint', evidence:'Evidence', disagreement:'' };
    this.settle(run.task, false);
    run.resolve();
    this.schedule();
  }
}

function fixture(t, Worker = TestSupervisor) {
  const dir = mkdtempSync(join(base, 'case-'));
  const store = new Store(dir);
  t.after(() => store.close());
  const supervisor = new Worker(store);
  const context = (caller = origin) => ({ origin:caller, roots:[dir], hostProof:sign(caller, [dir]) });
  const dispatch = (key, fields = {}, discussion = false) => supervisor.dispatch({ ...context(), cwd:dir,
    requestKey:key, title:key, goal:'Check the result', question:'What happened?', position:'Check the evidence',
    ...fields }, discussion);
  const control = (id, action, fields = {}, caller = origin) => supervisor.control({ ...context(caller), id, action, ...fields });
  const inspect = (id, worker = supervisor) => worker.inspect({ ...context(), id });

  function snapshot(ids, worker = supervisor) {
    const checkpoint = worker.store.db.prepare('SELECT body FROM tasks WHERE id=?');
    return structuredClone(ids.map(id => ({
      detail:inspect(id, worker), task:worker.store.tasks.get(id),
      checkpoint:JSON.parse(checkpoint.get(id).body),
      notices:worker.store.db.prepare('SELECT * FROM notices WHERE task_id=? ORDER BY id').all(id),
    })));
  }
  function reopened(ids) {
    const disk = new Store(dir);
    try { return snapshot(ids, new TestSupervisor(disk)); } finally { disk.close(); }
  }
  return { dir, store, supervisor, dispatch, control, inspect, snapshot, reopened };
}

// A task write can fail after other statements in its transaction, such as transcript inserts.
function refuseUpdate(store, faultId, status) {
  store.db.exec(`CREATE TEMP TRIGGER refuse_control BEFORE UPDATE ON tasks
    WHEN OLD.id = '${faultId}' AND json_extract(NEW.body, '$.status') = '${status}'
    BEGIN SELECT RAISE(ABORT, 'control write refused'); END`);
  return () => store.db.exec('DROP TRIGGER refuse_control');
}

test('opening a review group rolls back a refused row and still opens healthy members', async t => {
  const f = fixture(t);
  const ids = [];
  for (const [key, outcome] of [['ready','done'], ['block','blocked'], ['stale','done']]) {
    const { id } = await f.dispatch(key, { mode:'read' });
    f.supervisor.finish(id, outcome);
    ids.push(id);
  }
  const [ready, block, stale] = ids;
  const context = { origin, roots:[f.dir], hostProof:sign(origin, [f.dir]), include:[] };
  const review = id => ({ id, expectedNotice:f.inspect(id).noticeId, action:'review' });
  const acknowledge = { ...review(block), action:'acknowledge' };
  const before = f.snapshot([block, stale]);
  const allow = refuseUpdate(f.store, block, 'blocked');
  try {
    const { tasks } = f.supervisor.inspect({ ...context,
      items:[review(ready), acknowledge, { ...review(stale), expectedNotice:randomUUID() }] });
    assert.equal(tasks[0].task.handoffState, 'started');
    assert.equal(tasks[0].task.noticeId, review(ready).expectedNotice);
    assert.match(tasks[1].error, /control write refused/);
    assert.match(tasks[2].error, /通知已过期/);
    assert.deepEqual(f.snapshot([block, stale]), before);
    assert.deepEqual(f.reopened([block, stale]), before);
    assert.equal(f.reopened([ready])[0].task.handoffState, 'started');
  } finally { allow(); }
  const retried = f.supervisor.inspect({ ...context, items:[acknowledge, review(stale)] });
  assert.deepEqual(retried.tasks.map(row => [row.id, row.task.handoffState]), [[block, 'started'], [stale, 'started']]);
});

async function checkRefusedControl(f, ids, faultId, status, control) {
  const before = f.snapshot(ids);
  const revision = f.store.revision;
  const allow = refuseUpdate(f.store, faultId, status);
  try {
    await assert.rejects(control, /control write refused/);
    assert.deepEqual(f.snapshot(ids), before, 'immediate inspection after refusal');
    assert.deepEqual(f.reopened(ids), before, 'reopened store after refusal');
    assert.equal(f.store.revision, revision);
  } finally {
    allow();
  }
}

async function supersedeClaim(t, f, id, change) {
  const child = randomUUID();
  const helper = join(f.dir, 'agentapi');
  writeFileSync(helper, `#!/bin/sh
cd "$(dirname "$0")" || exit 1
[ "$1" = get-conversation-metadata ] && [ "$2" = "${child}" ] || exit 2
touch entered
while [ ! -f release ]; do sleep 0.02; done
printf '%s\\n' '{"response":{"conversationMetadata":{"metadata":{"parentConversationId":"${origin}","nestingDepth":1}}}}'
`, { mode:0o700 });
  environment(t, { CODEX_RELAY_AGENTAPI:helper });
  const claim = f.control(id, 'claim', { note:'Child claim attachment' }, child).then(() => null, error => error);
  try {
    await until(() => existsSync(join(f.dir, 'entered')), 'the lineage lookup has started', 4000);
    await change();
  } finally {
    writeFileSync(join(f.dir, 'release'), '');
  }
  assert.ok((await claim) instanceof Error, 'the superseded claim must fail');
  return child;
}

test('batch acceptance checks each owner, review, and event and keeps successful writes', async t => {
  const f = fixture(t);
  const other = randomUUID();
  const context = caller => ({ origin:caller, roots:[f.dir], hostProof:sign(caller, [f.dir]) });
  const ready = async (key, { caller = origin, reviewed = true } = {}) => {
    const scope = context(caller);
    const { id } = await f.dispatch(key, { mode:'read', ...scope });
    f.supervisor.finish(id, 'done');
    const { noticeId:expectedNotice } = f.supervisor.inspect({ ...scope, id });
    if (reviewed) f.supervisor.inspect({ ...scope, id, expectedNotice, review:true });
    return { id, expectedNotice, note:'Checked ' + key + ' evidence' };
  };
  const first = await ready('first');
  const refused = await ready('storage failure');
  const unreviewed = await ready('unchecked', { reviewed:false });
  const foreign = await ready('foreign', { caller:other });
  const stale = await ready('previous event');
  const last = await ready('last');
  const batch = items => f.supervisor.control({ ...context(origin), action:'accept', items });

  await assert.rejects(batch([first, first]), /不同任务/);
  await assert.rejects(batch([first, { ...last, note:'  ' }]), /核对依据/);
  assert.equal(f.inspect(first.id).status, 'review');
  const allow = refuseUpdate(f.store, refused.id, 'done');
  try {
    const { tasks } = await batch([first, refused, unreviewed, foreign, { ...stale, expectedNotice:randomUUID() }, last]);
    assert.deepEqual(tasks.map(row => row.id), [first.id, refused.id, unreviewed.id, foreign.id, stale.id, last.id]);
    assert.equal(tasks[0].status, 'done');
    assert.match(tasks[1].error, /control write refused/);
    assert.match(tasks[2].error, /核对这笔任务/);
    assert.match(tasks[3].error, /没有这项派单/);
    assert.match(tasks[4].error, /通知已过期/);
    assert.equal(tasks[5].status, 'done');
  } finally {
    allow();
  }
  const ids = [first.id, refused.id, unreviewed.id, stale.id, last.id];
  const after = f.snapshot(ids);
  assert.deepEqual(after.map(row => row.task.status), ['done','review','review','review','done']);
  assert.deepEqual(after.filter(row => row.task.status === 'done').map(row => row.task.current), [first.note, last.note]);
  assert.deepEqual(f.reopened(ids), after);
  assert.equal(f.supervisor.inspect({ ...context(other), id:foreign.id }).status, 'review');
  assert.ok((await batch([first, refused, last])).tasks.every(row => row.status === 'done'));
  assert.equal(f.inspect(first.id).events.filter(event => event.kind === 'accepted').length, 1);
});

test('an acceptance retry joins worktree cleanup after the merge is already done', async t => {
  const f = fixture(t);
  const { id } = await f.dispatch('worktree merge', { mode:'read' });
  f.supervisor.finish(id, 'done');
  const task = f.store.tasks.get(id);
  const expectedNotice = task.noticeId;
  const pending = Promise.withResolvers();
  f.supervisor.acceptances.set(id, pending.promise);
  try {
    await assert.rejects(f.control(id, 'accept'), /验收正在进行/);
    const merged = f.store.persist({ ...task, mode:'write', worktree:true, status:'done', mergeStatus:'merged' });
    await assert.rejects(f.control(id, 'accept', { expectedNotice:randomUUID() }), /通知已过期/);
    const batched = await f.supervisor.control({ origin, roots:[f.dir], hostProof:sign(origin, [f.dir]),
      action:'accept', items:[{ id, expectedNotice, note:'Checked merge result' }] });
    assert.equal(batched.tasks[0].status, 'done');
    const retried = f.control(id, 'accept');
    pending.resolve(merged);
    assert.equal((await retried).mergeStatus, 'merged');
  } finally {
    pending.resolve(f.store.tasks.get(id));
    f.supervisor.acceptances.delete(id);
  }
});

test('a claim awaiting lineage cannot revive a discussion cancelled by its upstream', async t => {
  const f = fixture(t);
  const { id:root } = await f.dispatch('upstream', { delegate:'subagent' }, true);
  const { id } = await f.dispatch('downstream', { dependsOn:[root], delegate:'subagent' }, true);
  const original = f.snapshot([id])[0];
  const child = await supersedeClaim(t, f, id, async () => {
    await f.control(root, 'cancel', { cascade:true });
    assert.equal(f.inspect(id).status, 'cancelled');
  });
  const [final] = f.snapshot([id]);
  assert.equal(final.detail.status, 'cancelled');
  assert.equal(final.detail.delegateOrigin, null);
  assert.equal(final.detail.awaitingDelegate, false);
  assert.equal(final.task.runKey, original.task.runKey);
  assert.equal(final.checkpoint.prompt, original.checkpoint.prompt);
  assert.deepEqual(final.detail.discussion, original.detail.discussion);
  assert.deepEqual(final.detail.events.map(e => e.kind), [...original.detail.events.map(e => e.kind), 'cancelled']);
  assert.deepEqual(f.reopened([id]), [final]);
  assert.deepEqual(f.supervisor.starts, []);
  const fresh = await f.dispatch('fresh-discussion', { delegate:'subagent' }, true);
  assert.equal((await f.control(fresh.id, 'claim', {}, child)).delegateOrigin, child);
  assert.deepEqual(f.supervisor.starts, [fresh.id]);
});

test('a delayed claim cannot take a new round delegated at the same timestamp', async t => {
  t.mock.timers.enable({ apis:['Date'], now:Date.UTC(2026, 0, 1) });
  const f = fixture(t);
  const { id } = await f.dispatch('redelegate', { delegate:'subagent' }, true);
  const first = f.snapshot([id])[0];
  let next;
  const child = await supersedeClaim(t, f, id, async () => {
    const handedOver = await f.control(id, 'handover', { note:'Owner will run the first round' });
    assert.equal(handedOver.status, 'running');
    f.supervisor.finish(id, 'blocked');
    await f.control(id, 'resume', { delegate:'subagent', note:'New question for the next round' });
    [next] = f.snapshot([id]);
    assert.equal(next.task.updated, first.task.updated);
    assert.notEqual(next.task.runKey, first.task.runKey);
    assert.equal(next.detail.status, 'queued');
    assert.equal(next.detail.awaitingDelegate, true);
  });
  assert.deepEqual(f.snapshot([id]), [next]);
  assert.deepEqual(f.reopened([id]), [next]);
  assert.deepEqual(f.supervisor.starts, [id]);
  assert.equal((await f.control(id, 'claim', {}, child)).delegateOrigin, child);
  assert.deepEqual(f.supervisor.starts, [id, id]);
});

test('a steer reply for a finished turn cannot change the resumed run', async t => {
  const f = fixture(t);
  const { id } = await f.dispatch('late-steer');
  const first = f.inspect(id), reply = Promise.withResolvers();
  let request;
  f.supervisor.runs.get(id).rpc.request = (method, params) => {
    request = { method, turnId:params.expectedTurnId };
    return reply.promise;
  };
  const steer = f.control(id, 'steer', { note:'Applies to the first turn' });
  let resumed;
  try {
    assert.deepEqual(request, { method:'turn/steer', turnId:first.turnId });
    f.supervisor.finish(id, 'blocked');
    await f.control(id, 'resume', { note:'Continue in a new turn' });
    [resumed] = f.snapshot([id]);
    assert.equal(resumed.detail.status, 'running');
    assert.notEqual(resumed.detail.turnId, first.turnId);
  } finally { reply.resolve({ turnId:first.turnId }); }
  await assert.rejects(steer, /轮次已变更/);
  assert.deepEqual(f.snapshot([id]), [resumed]);
  assert.deepEqual(f.reopened([id]), [resumed]);
});

test('ask_user publishes one question after SQLite recovers', async t => {
  const f = fixture(t);
  const { id } = await f.dispatch('question');
  f.supervisor.finish(id, 'done');
  environment(t, { CODEX_RELAY_AGENTAPI:'/usr/bin/true' });
  const outbox = new Notices(f.store);
  try {
    const notice = f.store.db.prepare('SELECT * FROM notices WHERE task_id=?').get(id);
    await outbox.deliver([notice], origin, new AbortController().signal);
  } finally { outbox.close(); }
  const note = 'Which database should we use?';
  const before = f.inspect(id), expectedNotice = before.noticeId;
  assert.deepEqual([before.status, before.delivery], ['review', 'sent']);
  assert.equal(f.snapshot([id])[0].notices[0].delivered, 1);
  const ask = () => f.control(id, 'ask_user', { note, expectedNotice });
  await checkRefusedControl(f, [id], id, 'waiting_user', ask);
  const result = await ask();
  assert.equal(result.status, 'waiting_user');
  assert.deepEqual(result.events.filter(e => e.kind === 'user').map(e => e.text), [note]);
  assert.deepEqual(f.snapshot([id])[0].notices, []);
  assert.deepEqual(f.reopened([id]), f.snapshot([id]));
});

test('resume publishes one new discussion round and starts it once after SQLite recovers', async t => {
  const f = fixture(t);
  const { id } = await f.dispatch('discussion', {}, true);
  f.supervisor.finish(id, 'blocked');
  const previousKey = f.store.tasks.get(id).runKey;
  const note = 'Compare with the second measurement';
  const expectedNotice = f.inspect(id).noticeId;
  assert.equal(f.snapshot([id])[0].notices[0].delivered, 0);
  const resume = () => f.control(id, 'resume', { note, expectedNotice, notifyGroup:'followup' });
  await checkRefusedControl(f, [id], id, 'queued', resume);
  assert.deepEqual(f.supervisor.starts, [id]);
  await resume();
  const result = f.inspect(id);
  assert.notEqual(f.store.tasks.get(id).runKey, previousKey);
  assert.equal(result.status, 'running');
  assert.equal(result.notifyGroup, 'followup');
  assert.deepEqual(result.discussion.filter(m => m.body === note).map(m => m.actor), ['main']);
  assert.deepEqual(result.events.filter(e => e.kind === 'host').map(e => e.text), [note]);
  assert.deepEqual(f.supervisor.starts, [id, id]);
  assert.deepEqual(f.reopened([id]), f.snapshot([id]));
});

test('a committed resume remains queued when starting is refused and runs once after the fault clears', async t => {
  const f = fixture(t);
  const { id } = await f.dispatch('resume-start');
  f.supervisor.finish(id, 'blocked');
  const note = 'Continue with the new input';
  const previous = f.store.tasks.get(id).runKey;
  const allow = refuseUpdate(f.store, id, 'starting');
  let queuedKey;
  try {
    const result = await f.control(id, 'resume', { note });
    assert.equal(result.status, 'queued');
    assert.match(result.schedulingError, /control write refused/);
    queuedKey = f.store.tasks.get(id).runKey;
    assert.notEqual(queuedKey, previous);
    assert.deepEqual(f.supervisor.starts, [id]);
    assert.deepEqual(f.reopened([id]), f.snapshot([id]));
  } finally { allow(); }
  await until(() => f.inspect(id).status === 'running', 'scheduler must automatically retry a committed queued round');
  assert.deepEqual(f.supervisor.starts, [id, id]);
  assert.equal(f.store.tasks.get(id).runKey, queuedKey);
  assert.deepEqual(f.inspect(id).events.filter(e => e.kind === 'host').map(e => e.text), [note]);
  assert.deepEqual(f.reopened([id]), f.snapshot([id]));
});

test('a refused terminal cancel write leaves a blocked task available for retry', async t => {
  const f = fixture(t);
  const { id } = await f.dispatch('cancel');
  f.supervisor.finish(id, 'blocked');
  const cancel = () => f.control(id, 'cancel', { note:'Stop here' });
  await checkRefusedControl(f, [id], id, 'cancelled', cancel);
  await cancel();
  const result = f.inspect(id);
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.events.filter(e => e.kind === 'cancelled').map(e => e.text), ['Stop here']);
  assert.deepEqual(f.reopened([id]), f.snapshot([id]));
});

for (const activeRoot of [false, true]) {
  test(`cancel rolls back a cascade with a refused descendant write and a ${activeRoot ? 'running' : 'blocked'} root`, async t => {
    const f = fixture(t);
    const { id:root } = await f.dispatch('root');
    const { id:child } = await f.dispatch('child', { dependsOn:[root] });
    const { id:leaf } = await f.dispatch('leaf', { dependsOn:[child] });
    const ids = [root, child, leaf];
    const run = f.supervisor.runs.get(root), runnerTask = run.task;
    let watchdogClears = 0;
    if (activeRoot) run.idleTimer = { clear() { watchdogClears++; } };
    if (!activeRoot) f.supervisor.finish(root, 'blocked');
    const cancel = () => f.control(root, 'cancel', { cascade:true });
    await checkRefusedControl(f, ids, leaf, 'cancelled', cancel);
    assert.deepEqual(f.supervisor.interrupts, []);
    assert.equal(watchdogClears, 0);
    if (activeRoot) assert.equal(f.store.tasks.get(root), runnerTask);
    await cancel();
    if (activeRoot) assert.deepEqual(f.supervisor.interrupts, [{ method:'turn/interrupt', intent:'cancel',
      current:true, statuses:['stopping', 'cancelled', 'cancelled'] }]);
    assert.equal(watchdogClears, Number(activeRoot));
    for (const id of ids) {
      const result = f.inspect(id);
      assert.equal(result.status, 'cancelled');
      assert.equal(result.events.filter(e => e.kind === 'cancelled').length, 1);
    }
    assert.deepEqual(f.supervisor.starts, [root]);
    assert.deepEqual(f.reopened(ids), f.snapshot(ids));
  });
}

test('a real runner reports a refused terminal write and a plain cancel retry settles the stopped turn',
  { timeout:10000 }, async t => {
    const f = fixture(t, Supervisor);
    environment(t, { CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py', import.meta.url)), RELAY_FIXTURE:f.dir });
    try {
      const { id } = await f.dispatch('live-cancel', { goal:'HOLD', mode:'read' });
      await until(() => {
        const task = f.inspect(id);
        return task.status === 'running' && task.turnId && task.command?.status === 'failed';
      }, 'fixture must start and hold its Codex turn');
      const { threadId, turnId } = f.inspect(id);
      const allow = refuseUpdate(f.store, id, 'cancelled');
      try {
        await assert.rejects(f.control(id, 'cancel'), /control write refused/);
        assert.equal(f.supervisor.runs.has(id), false);
        const current = f.inspect(id);
        assert.equal(current.status, 'stopping');
        assert.equal(current.events.filter(e => e.kind === 'cancelled').length, 0);
        assert.deepEqual(f.reopened([id]), f.snapshot([id]));
      } finally { allow(); }
      const result = await f.control(id, 'cancel');
      assert.equal(result.status, 'cancelled');
      assert.equal(result.events.filter(e => e.kind === 'cancelled').length, 1);
      assert.deepEqual(f.reopened([id]), f.snapshot([id]));
      const turns = JSON.parse(readFileSync(join(f.dir, threadId + '.history'), 'utf8'));
      assert.deepEqual(turns.map(t => [t.id, t.status]), [[turnId, 'interrupted']]);
    } finally { await f.supervisor.stop(); }
  });


test('a natural completion retries a refused SQLite terminal checkpoint without another turn', async t => {
  const f = fixture(t, Supervisor);
  environment(t,{ CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py',import.meta.url)), RELAY_FIXTURE:f.dir });
  try {
    const {id} = await f.dispatch('live-finish', {goal:'HOLD',mode:'read'});
    await until(() => f.inspect(id).status === 'running' && f.inspect(id).command?.status === 'failed', 'runner did not start');
    const {threadId,turnId} = f.inspect(id);
    const allow = refuseUpdate(f.store, id, 'review');
    try {
      await f.control(id,'steer',{note:'finish'}).catch(()=>{});
      await until(() => f.supervisor.runs.get(id)?.retryingSettlement, 'missing terminal retry');
    } finally { allow(); }
    await until(() => f.inspect(id).status === 'review', 'completion did not commit after SQLite recovered');
    const history = JSON.parse(readFileSync(join(f.dir,threadId+'.history'),'utf8'));
    assert.deepEqual(history.map(turn => [turn.id,turn.status]), [[turnId,'completed']]);
    assert.equal(f.inspect(id).events.filter(event=>event.kind==='review').length,1);
    assert.deepEqual(f.reopened([id]), f.snapshot([id]));
  } finally { await f.supervisor.stop(); }
});

test('a completion-event checkpoint can fail without killing the worker or replaying the turn', async t => {
  const f = fixture(t, Supervisor);
  environment(t,{ CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py',import.meta.url)), RELAY_FIXTURE:f.dir });
  f.store.db.exec(`CREATE TRIGGER fail_observed_completion BEFORE UPDATE ON tasks
    WHEN json_type(NEW.body,'$.savedOutcome')='object' BEGIN SELECT RAISE(ABORT,'refuse completed checkpoint'); END`);
  try {
    const {id} = await f.dispatch('observed-completion', {goal:'QUICK', mode:'read'});
    await until(() => f.inspect(id).status === 'review','completed event did not settle');
    const view = f.inspect(id);
    const history = JSON.parse(readFileSync(join(f.dir,view.threadId+'.history'),'utf8'));
    assert.equal(history.length,1);
    assert.equal(history[0].status,'completed');
    assert.equal(view.result.outcome,'done');
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM notices WHERE task_id=?').get(id).n,1);
  } finally { await f.supervisor.stop(); }
});

test('an uncommitted thread identity cannot start a model turn', async t => {
  const f = fixture(t, Supervisor);
  environment(t,{ CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py',import.meta.url)), RELAY_FIXTURE:f.dir });
  f.store.db.exec(`CREATE TRIGGER fail_start_checkpoint BEFORE UPDATE ON tasks
    WHEN json_extract(NEW.body,'$.status')='starting' AND json_extract(NEW.body,'$.threadId') IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'refuse thread identity'); END`);
  try {
    const {id} = await f.dispatch('start-checkpoint',{goal:'QUICK',mode:'read'});
    await until(() => f.inspect(id).status === 'blocked','thread checkpoint should block the unsubmitted turn');
    const task = f.inspect(id);
    assert.ok(task.threadId); assert.equal(task.turns,0);
    f.store.db.exec('DROP TRIGGER fail_start_checkpoint');
    await f.control(id,'resume',{note:'QUICK retry the unsubmitted work'});
    await until(() => f.inspect(id).status === 'review','reopened thread did not complete');
    assert.equal(f.inspect(id).threadId,task.threadId);
    assert.equal(f.inspect(id).turns,1);
  } finally { await f.supervisor.stop(); }
});

test('observed turn startup and intermediate command events retry the state, not the event', async t => {
  const f = fixture(t,Supervisor);
  environment(t,{ CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py',import.meta.url)), RELAY_FIXTURE:f.dir });
  try {
    const {id} = await f.dispatch('start-events',{goal:'HOLD',mode:'read'});
    await until(() => f.inspect(id).status === 'running' && f.inspect(id).command?.status === 'failed','missing command event');
    const task = f.store.tasks.get(id), run = f.supervisor.runs.get(id);
    f.store.db.exec(`CREATE TRIGGER fail_observations BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT,'refuse observation'); END`);
    const identity = {threadId:task.threadId,turnId:task.turnId};
    try {
      f.supervisor.message(task,run,{method:'turn/started',params:{...identity,turn:{id:task.turnId}}});
      assert.ok(run.nextObservationWrite > Date.now());
      run.nextObservationWrite = 0;
      f.supervisor.message(task,run,{method:'item/completed',params:{...identity,
        item:{id:'second',type:'commandExecution',status:'completed',command:'second',exitCode:0}}});
      assert.ok(run.nextObservationWrite > Date.now());
    } finally { f.store.db.exec('DROP TRIGGER fail_observations'); }
    await f.control(id,'steer',{note:'finish'}).catch(()=>{});
    await until(() => f.inspect(id).status === 'review','lost turn after progress checkpoint failure');
    assert.equal(f.inspect(id).turns,1);
    assert.equal(f.inspect(id).commands.filter(command=>command.id==='second').length,1);
  } finally { await f.supervisor.stop(); }
});

for (const [name,fields,match] of [
  ['native input',{goal:'NATIVE'},/等待处理/],
  ['command timeout',{goal:'HOLD COMMAND_STALL',commandTimeoutMs:120},/卡死/],
]) {
  test('a refused stopping checkpoint still interrupts ' + name, async t => {
    const f=fixture(t,Supervisor);
    environment(t,{CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py',import.meta.url)),RELAY_FIXTURE:f.dir});
    f.store.db.exec(`CREATE TRIGGER fail_stop BEFORE UPDATE ON tasks WHEN json_extract(NEW.body,'$.status')='stopping'
      BEGIN SELECT RAISE(ABORT,'refuse autonomous stop'); END`);
    try {
      const {id}=await f.dispatch(name,{...fields,mode:'read'});
      await until(()=>f.inspect(id).status==='blocked','run did not stop after the storage error',10000);
      const view=f.inspect(id);
      assert.match(view.result.summary,match);
      assert.equal(view.turns,1);
      const history=JSON.parse(readFileSync(join(f.dir,view.threadId+'.history'),'utf8'));
      assert.equal(history[0].status,'interrupted');
    } finally { await f.supervisor.stop(); }
  });
}

test('a failed discussion reply transaction retries the reply and its notice together', async t => {
  const f=fixture(t,Supervisor);
  environment(t,{CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py',import.meta.url)),RELAY_FIXTURE:f.dir});
  f.store.db.exec(`CREATE TRIGGER fail_reply BEFORE INSERT ON discussion_messages WHEN NEW.speaker='Astra Max'
    BEGIN SELECT RAISE(ABORT,'refuse discussion reply'); END`);
  try {
    const {id}=await f.dispatch('reply-checkpoint',{question:'QUICK discussion'},true);
    await until(()=>f.supervisor.runs.get(id)?.retryingSettlement,'reply was not retried');
    const count=table=>f.store.db.prepare('SELECT count(*) n FROM '+table+' WHERE task_id=?').get(id).n;
    assert.equal(count('notices'),0); assert.equal(count('discussion_messages'),1);
    f.store.db.exec('DROP TRIGGER fail_reply');
    await until(()=>f.inspect(id).status==='review','reply did not settle');
    assert.equal(count('notices'),1); assert.equal(count('discussion_messages'),2);
    assert.equal(f.inspect(id).turns,1);
  } finally { await f.supervisor.stop(); }
});


test('shutdown drains all real runners when the final SQLite checkpoints stay unavailable', async t => {
  const f=fixture(t,Supervisor);
  environment(t,{CODEX_RELAY_CODEX:fileURLToPath(new URL('./fake_codex.py',import.meta.url)),RELAY_FIXTURE:f.dir});
  const ids=[];
  try {
    for (const key of ['shutdown-a','shutdown-b']) ids.push((await f.dispatch(key,{goal:'HOLD',mode:'read'})).id);
    await until(()=>ids.every(id=>f.inspect(id).status==='running' && f.inspect(id).turnId),'both runners must start');
    f.store.db.exec(`CREATE TRIGGER fail_shutdown BEFORE UPDATE ON tasks
      WHEN json_extract(NEW.body,'$.status') IN ('stopping','queued') BEGIN SELECT RAISE(ABORT,'refuse final shutdown'); END`);
    await assert.rejects(f.supervisor.stop(),/refuse final shutdown/);
    assert.equal(f.supervisor.runs.size,0);
    for (const id of ids) {
      const history=JSON.parse(readFileSync(join(f.dir,f.inspect(id).threadId+'.history'),'utf8'));
      assert.deepEqual(history.map(turn=>turn.status),['interrupted']);
    }
  } finally { await f.supervisor.stop(); }
});
