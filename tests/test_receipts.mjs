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
  assert.equal(conversationReceipt('dispatch', {}, { id:'task', status:'queued', cwd:'/project' }).executionCwd,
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
