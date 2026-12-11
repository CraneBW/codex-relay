import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationReceipt } from '../src/receipts.mjs';

test('queued task receipts keep execution, ownership, and permission decisions', () => {
  const task = { id:'task', status:'queued', threadId:'original', noticeId:null, host:'arch', cwd:'/before-ssh',
    executionCwd:'/resolved-project', sessionName:'反重力派出_12_11_08_检查', mode:'read', permission:'default',
    waitInfo:{ kind:'upstream', blockers:[{ id:'upstream' }] }, schedulingError:'retrying',
    model:'gpt-6.2-sol', effort:'low', notifyGroup:'batch', delegateOrigin:'delegate', awaitingDelegate:true,
    usage:{ totalTokens:100 }, result:{ evidence:'from a prior turn' } };
  const { cwd, usage, result, noticeId, ...expected } = task;
  assert.deepEqual(conversationReceipt('dispatch', {}, task), expected);
  assert.deepEqual(conversationReceipt('control', { action:'resume', include:[] }, task), expected);
  assert.equal(conversationReceipt('dispatch', {}, { id:'task', status:'queued', cwd:'/project' }).cwd,
    '/project');
});

test('acceptance receipts keep Git outcomes and omit previously reviewed evidence and the echoed note', () => {
  const task = { id:'task', status:'done', noticeId:'notice', threadId:'thread', current:'reviewer note',
    result:{ evidence:'already reviewed' }, usage:{ totalTokens:350 } };
  assert.deepEqual(conversationReceipt('control', { action:'accept' }, task), {
    id:'task', status:'done', noticeId:'notice', threadId:'thread',
  });
  const git = { ...task, worktree:true, mergeStatus:'merged', worktreeAcceptance:{ id:'acceptance', status:'merged', commit:'sha' },
    worktreeArchive:'/retained' };
  const receipt = conversationReceipt('control', { action:'accept' }, git);
  assert.equal(receipt.mergeStatus, 'merged');
  assert.deepEqual(receipt.worktreeAcceptance, git.worktreeAcceptance);
  assert.equal(receipt.worktreeArchive, '/retained');
  assert.equal(receipt.result, undefined);
});

test('full detail, unresolved operations and exceptional receipts are preserved', () => {
  const review = { id:'task', status:'review', reviewPrompt:'main review', result:{ evidence:'report' },
    mergeStatus:'conflict', conflicts:['file'] };
  const blocked = { ...review, status:'blocked' };
  const done = { ...review, status:'done' };
  const transferred = { id:'task', requestKey:'key', transferred:true };
  const batch = { tasks:[{ id:'task', status:'done' }, { id:'other', error:'not reviewed' }] };
  assert.equal(conversationReceipt('inspect', { review:true }, review), review);
  assert.equal(conversationReceipt('control', { action:'accept' }, review), review);
  assert.equal(conversationReceipt('control', { action:'resume' }, blocked), blocked);
  assert.equal(conversationReceipt('control', { action:'accept', include:['full'] }, done), done);
  assert.equal(conversationReceipt('dispatch', {}, transferred), transferred);
  assert.equal(conversationReceipt('control', { action:'accept' }, batch), batch);
});

test('review receipts retain evidence, permission, active handoff and explicit evidence requests', () => {
  const evidence = { summary:'summary', evidence:'production test', disagreement:'other explanation' };
  const task = { id:'task', status:'review', kind:'discussion', noticeId:'current', executionCwd:'/workspace',
    sessionName:'Relay session', mode:'read', permission:'default', sandbox:'read-only', goal:'question',
    result:evidence, reviewPrompt:'review instructions', handoffState:'waiting_user', handoffNoticeId:'current',
    handoff:{ note:'delegate position' }, acceptanceCriteria:['check output'], command:{ status:'completed', code:0 },
    changedFiles:[], current:evidence.summary, created:'earlier', usage:{ totalTokens:5 }, dependsOn:[],
    worktreeReviewDelta:{ changedFiles:['test.js'] }, diffAvailable:true, diffTruncated:false };
  const receipt = conversationReceipt('inspect', { review:true }, task);
  const { current, created, usage, dependsOn, handoffNoticeId, ...expected } = task;
  assert.deepEqual(receipt, expected);
  assert.equal(conversationReceipt('inspect', { review:true, include:['activity'] }, task), task);
  const patch = { ...task, diff:'patch content' };
  assert.equal(conversationReceipt('inspect', { review:true }, patch), patch);
  assert.equal(conversationReceipt('inspect', { id:task.id }, task), task);
});

test('grouped handoff keeps the shared review guide and each member’s result or error', () => {
  const failure = { id:'stale', error:'expired notice' };
  const blocked = { id:'block', status:'blocked', result:{ evidence:'fatal error', summary:'missing input' },
    current:'needs a user decision', deliveryError:'route unavailable', timeouts:{ idleTimeoutMs:500 },
    created:'old timestamp' };
  const batch = { tasks:[{ id:'block', task:blocked }, failure], reviewPrompt:'one shared guide' };
  const result = conversationReceipt('inspect', { items:[{},{}] }, batch);
  assert.equal(result.reviewPrompt, batch.reviewPrompt);
  assert.equal(result.tasks[1], failure);
  const { created, ...expected } = blocked;
  assert.deepEqual(result.tasks[0].task, expected);
  assert.equal(conversationReceipt('inspect', { items:[], include:['full'] }, batch), batch);
});
