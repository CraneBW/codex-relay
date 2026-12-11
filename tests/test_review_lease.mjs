import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-review-')));
process.env.CODEX_RELAY_SOCKET_DIR = root;
process.env.CODEX_RELAY_HANDOFF_LEASE_MS = '600000';
process.env.CODEX_RELAY_HANDOFF_REMINDER_MS = '1000';
process.env.CODEX_RELAY_AGENTAPI = join(root, 'notify');
process.env.CODEX_RELAY_REVIEW_PROMPT = join(root, 'review.md');
writeFileSync(join(root, 'context.key'), 'test context key');
writeFileSync(process.env.CODEX_RELAY_REVIEW_PROMPT, 'Review this test result.');
writeFileSync(process.env.CODEX_RELAY_AGENTAPI, '#!/bin/sh\nprintf "%s\\n" "$2" "$3" >> "$CODEX_RELAY_CAPTURE"\n', { mode:0o700 });
process.on('exit', () => rmSync(root, { recursive:true, force:true }));

const { sign, signAdoption } = await import('../src/context.mjs');
const { Notices } = await import('../src/notices.mjs');
const { Store } = await import('../src/store.mjs');
const { Supervisor } = await import('../src/supervisor.mjs');

function fixture(t, fields = {}) {
  const dir = mkdtempSync(join(root, 'case-'));
  const capture = join(dir, 'messages');
  writeFileSync(capture, '');
  process.env.CODEX_RELAY_CAPTURE = capture;
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const owner = randomUUID(), id = randomUUID();
  const context = (origin = owner) => ({ origin, roots:[dir], hostProof:sign(origin, [dir]) });
  const f = { dir, id, owner, context, advance:ms => { clock += ms; }, messages:() => readFileSync(capture, 'utf8') };
  let deliveries = [];
  function open() {
    f.store = new Store(dir);
    f.supervisor = new Supervisor(f.store);
    f.notices = new Notices(f.store);
    // Drive the durable outbox at precise clock boundaries. Deliveries go through the real helper interface.
    f.notices.queueFlush = () => {};
    const deliver = f.notices.deliver.bind(f.notices);
    f.notices.deliver = (...args) => {
      const promise = deliver(...args);
      deliveries.push(promise);
      return promise;
    };
  }
  function close() { f.notices.close(); f.store.close(); }
  open();
  t.after(close);
  f.restart = () => { close(); open(); f.notices.recover(); };
  f.flush = async () => { f.notices.flush(); await Promise.all(deliveries); deliveries = []; };
  f.task = () => f.store.tasks.get(id);
  f.row = () => f.store.db.prepare('SELECT * FROM notices WHERE task_id=?').get(id);
  f.store.persist({ id, origin:owner, cwd:dir, title:'Review fixture', goal:'Check result', requestKey:id,
    kind:'execution', mode:'read', status:'review', created:new Date(clock).toISOString(),
    dependsOn:[], events:[], commands:[], runKey:randomUUID(), ...fields }, true);
  f.event = f.task().noticeId;
  f.inspect = (fields = {}, caller) => f.supervisor.inspect({ ...context(caller), id, ...fields });
  f.review = (fields = {}) => f.inspect({ review:true, expectedNotice:f.event, ...fields });
  f.stop = (kind, evidence, caller) => f.notices.onStop({ ...context(caller), kind, evidence });
  f.accept = () => f.supervisor.control({ ...context(), id, action:'accept', expectedNotice:f.event, note:'Checked fixture.' });
  f.count = () => f.messages().split(f.event).length - 1;
  return f;
}

test('review renews only on explicit progress and expires once on the original event after restart', async t => {
  const f = fixture(t);
  await f.flush();
  const opened = f.review();
  assert.equal(opened.handoffSession, f.owner);
  assert.equal(opened.handoffNoticeId, f.event);
  assert.equal(f.row().retry_at, Date.parse(opened.handoffDeadlineAt));
  f.advance(200000);
  assert.equal(f.inspect().handoffProgressAt, opened.handoffProgressAt);
  assert.throws(() => f.review({ expectedNotice:randomUUID() }), /过期/);
  const renewed = f.review();
  assert.equal(renewed.handoffStartedAt, opened.handoffStartedAt);
  assert.equal(Date.parse(renewed.handoffDeadlineAt) - Date.parse(opened.handoffDeadlineAt), 200000);
  f.restart();
  f.advance(400000);
  await f.flush();
  assert.equal(f.count(), 1);
  f.advance(200000);
  await f.flush();
  await f.flush();
  assert.equal(f.count(), 2);
  assert.equal(f.task().handoffState, 'retry');
  assert.equal(f.task().status, 'review');
  assert.match(f.messages(), /接续已有核对进度/);
  assert.equal(f.task().reviewedNoticeId, f.event);
  f.review();
  assert.equal(f.task().events.filter(e => e.kind === 'handoff_started').length, 1);
  assert.equal(f.task().events.filter(e => e.kind === 'handoff_resumed').length, 1);
  assert.equal((await f.accept()).status, 'done');
  f.advance(600000);
  await f.flush();
  assert.equal(f.count(), 2);
  assert.equal(f.row(), undefined);
});

test('a quota stop after an older delivery defers reminders until reset and preserves acceptance', async t => {
  const f = fixture(t, { mode:'write', lease:true });
  const assertReviewLock = () => {
    const view = f.inspect();
    assert.equal(view.status, 'review');
    assert.equal(view.noticeId, f.event);
    assert.equal(view.holdsWriteLock, true);
    assert.deepEqual(f.store.writeOwners().map(owner => owner.id), [f.id]);
  };
  await f.flush();
  f.review();
  assertReviewLock();
  f.advance(100000);
  const resetAt = Date.now() + 5000;
  assert.deepEqual(f.stop('error', undefined, randomUUID()), {});
  assert.equal(f.task().handoffState, 'started');
  assert.deepEqual(f.stop('quota', { model:'test-model', resetAt }), {});
  assert.equal(f.task().handoffState, 'retry');
  assert.match(f.task().handoffError, /test-model/);
  assertReviewLock();
  f.restart();
  assertReviewLock();
  f.stop('quota', { resetAt:resetAt - 3000 });
  assert.equal(Date.parse(f.task().handoffQuotaUntil), resetAt + 2000);
  assert.equal(f.row().retry_at, resetAt + 2000);
  assert.deepEqual(f.stop('idle'), {});
  f.advance(6999);
  await f.flush();
  assert.equal(f.count(), 1);
  f.advance(1);
  await f.flush();
  assert.equal(f.count(), 2);
  assertReviewLock();
  assert.equal((await f.accept()).status, 'done');
  assert.equal(f.inspect().holdsWriteLock, false);
  assert.deepEqual(f.store.writeOwners(), []);
});

test('host error and healthy idle recover an opened event without duplicate stop continuations', async t => {
  const f = fixture(t);
  await f.flush();
  f.review();
  assert.deepEqual(f.stop('error'), {});
  const scheduled = f.row().retry_at;
  assert.deepEqual(f.stop('error'), {});
  assert.equal(f.row().retry_at, scheduled);
  f.advance(1000);
  await f.flush();
  assert.equal(f.count(), 2);
  f.review();
  const continuation = f.stop('idle');
  assert.ok(continuation.reason.includes(f.event));
  assert.deepEqual(f.stop('idle'), {});
  await f.flush();
  assert.equal(f.count(), 2);
  assert.equal((await f.accept()).status, 'done');
});

test('a reminder already in flight cannot overwrite a renewed review', async t => {
  const f = fixture(t);
  await f.flush();
  f.review();
  f.advance(600000);
  const sending = f.flush();
  assert.equal(f.notices.inFlight.size, 1);
  const reopened = f.review();
  await sending;
  assert.equal(f.task().handoffState, 'started');
  assert.equal(f.row().retry_at, Date.parse(reopened.handoffDeadlineAt));
  assert.equal(f.task().handoffReminders, 0);
  assert.equal((await f.accept()).status, 'done');
});

test('intentional human review survives restarts and host events and accepts the original result', async t => {
  const f = fixture(t);
  await f.flush();
  assert.throws(() => f.inspect({ waitForUser:true }), /人工验收/);
  assert.throws(() => f.review({ waitForUser:true, expectedNotice:randomUUID() }), /过期/);
  const waiting = f.review({ waitForUser:true });
  assert.equal(waiting.status, 'review');
  assert.equal(waiting.handoffState, 'waiting_user');
  assert.equal(waiting.handoffDeadlineAt, null);
  assert.equal(f.row().retry_at, 0);
  f.restart();
  f.advance(3 * 86400000);
  for (const kind of ['error', 'idle', 'quota'])
    assert.deepEqual(f.stop(kind, { resetAt:Date.now() + 10000 }), {});
  await f.flush();
  assert.equal(f.count(), 1);
  assert.equal(f.review().handoffState, 'waiting_user');
  assert.equal(f.review({ waitForUser:false }).handoffState, 'started');
  assert.ok(f.row().retry_at > Date.now());
  f.review({ waitForUser:true });
  assert.equal((await f.accept()).status, 'done');
  assert.equal(f.task().handoffSession, undefined);
  await f.flush();
  assert.equal(f.count(), 1);
});

test('recovery arms a legacy opened discussion using its original progress time and run token', async t => {
  const f = fixture(t, { kind:'discussion', reviewRequired:true });
  await f.flush();
  const startedAt = new Date(Date.now() - 610000).toISOString();
  const task = f.task();
  f.store.persist({ ...task, handoffState:'started', handoffStartedAt:startedAt, handoffReminderAt:null,
    reviewedRunKey:task.runKey }, false, null, { retryAt:0 });
  f.restart();
  assert.equal(f.task().handoffSession, f.owner);
  assert.equal(f.task().handoffStartedAt, startedAt);
  await f.flush();
  assert.equal(f.count(), 2);
  assert.equal(f.task().noticeId, f.event);
  assert.equal((await f.accept()).status, 'done');
  assert.equal(f.inspect({ include:['activity'] }).events.filter(e => e.kind === 'accepted').length, 1);
});

test('manual review before first delivery keeps its deadline on success and permanent send failure', async t => {
  const f = fixture(t);
  const review = f.review();
  await f.flush();
  assert.equal(f.count(), 1);
  assert.equal(f.task().handoffState, 'started');
  assert.equal(f.row().retry_at, Date.parse(review.handoffDeadlineAt));

  const failed = fixture(t);
  const early = failed.review();
  failed.notices.maxAttempts = 1;
  failed.notices.recordDelivery(failed.task(), failed.row(), Error('test send failure'));
  assert.equal(failed.task().delivery, 'failed');
  assert.equal(failed.row().retry_at, Date.parse(early.handoffDeadlineAt));
  failed.restart();
  failed.advance(600000);
  await failed.flush();
  assert.equal(failed.count(), 1);
  assert.equal(failed.task().delivery, 'sent');
  assert.equal((await failed.accept()).status, 'done');
});

test('adoption drops the original processing claim and transfers the same notice to its new owner', async t => {
  const f = fixture(t);
  await f.flush();
  f.review();
  const next = randomUUID();
  f.supervisor.adopt({ ...f.context(next), id:f.id, adoptionProof:signAdoption(next, [f.dir], f.id) });
  assert.equal(f.task().handoffSession, undefined);
  assert.equal(f.task().reviewedNoticeId, undefined);
  assert.deepEqual(f.stop('idle'), {});
  await f.flush();
  assert.ok(f.messages().includes(next));
  assert.equal(f.count(), 2);
  const reviewed = f.inspect({ review:true, expectedNotice:f.event }, next);
  assert.equal(reviewed.handoffSession, next);
  assert.deepEqual(f.stop('error'), {});
  assert.equal(f.task().handoffState, 'started');
});

test('human review transfers without a wakeup and requires an explicit review from its new owner', async t => {
  const f = fixture(t);
  await f.flush();
  f.review({ waitForUser:true });
  const next = randomUUID();
  f.supervisor.adopt({ ...f.context(next), id:f.id, adoptionProof:signAdoption(next, [f.dir], f.id) });
  f.restart();
  assert.equal(f.task().handoffState, 'waiting_user');
  assert.equal(f.task().reviewedNoticeId, undefined);
  assert.equal(f.task().handoffSession, undefined);
  const acceptance = { ...f.context(next), id:f.id, action:'accept', expectedNotice:f.event, note:'User confirmed.' };
  await assert.rejects(f.supervisor.control(acceptance), /核对/);
  assert.throws(() => f.review(), /没有这项派单/);
  assert.deepEqual(f.stop('idle', undefined, next), {});
  await f.flush();
  assert.equal(f.count(), 1);
  const reviewed = f.inspect({ review:true, expectedNotice:f.event }, next);
  assert.equal(reviewed.handoffSession, next);
  assert.equal(reviewed.handoffState, 'waiting_user');
  assert.equal((await f.supervisor.control(acceptance)).status, 'done');
  await f.flush();
  assert.equal(f.count(), 1);
});
