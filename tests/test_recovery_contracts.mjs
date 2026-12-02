import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { captureWorktrees, restoreWorktrees } from '../src/worktree-recovery.mjs';
import { createWorktree, planWorktree } from '../src/worktrees.mjs';
import { backupRelay, restoreRelay } from '../src/recovery.mjs';
import { Store } from '../src/store.mjs';

const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding:'utf8' }).trim();
function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'relay-contract-')));
  t.after(() => rmSync(base, { recursive:true, force:true }));
  const repo = join(base,'project'), data = join(base,'data');
  mkdirSync(data); mkdirSync(repo); git(repo,'init','-q','-b','main');
  git(repo,'config','user.name','Test'); git(repo,'config','user.email','test@example.invalid');
  writeFileSync(join(repo,'f'),'base'); git(repo,'add','.'); git(repo,'commit','-qm','base');
  const task = { id:'id-1', worktree:true, cwd:repo, repoRoot:repo, origin:'origin', requestKey:'one', kind:'execution',
    title:'one', goal:'one', mode:'write', status:'review', lease:true, events:[], dependsOn:[], turnId:'turn-1',
    threadId:'thread-1', runKey:'run-1', created:new Date().toISOString() };
  planWorktree(task, join(data,'worktrees')); createWorktree(task);
  return { base, repo, data, task };
}
function reviewTree(task, content) {
  writeFileSync(join(task.worktreePath,'f'), content); git(task.worktreePath,'add','f');
  const tree = git(task.worktreePath, 'write-tree');
  git(task.repoRoot, 'update-ref', 'refs/codex-relay/tasks/' + task.id + '/trees/' + tree, tree);
  git(task.worktreePath, 'reset','--quiet','HEAD','--','f');
  return tree;
}
function archiveCheckout(task, data, notice) {
  const dir = join(data, 'worktrees', '.accepted', task.id);
  mkdirSync(dir, { recursive:true });
  const path = join(dir, notice);
  git(task.repoRoot,'worktree','move',task.worktreePath, path);
  const head=git(path,'rev-parse','HEAD');
  git(path,'update-ref','--no-deref','HEAD',head,head);
  git(task.repoRoot,'update-ref','-d','refs/heads/'+task.worktreeBranch,head);
  return path;
}

test('an interrupted merge restores into private state, retaining its immutable reviewed tree and receipt at a second backup', async t => {
  const { base, task, repo, data } = fixture(t);
  const head = git(repo,'rev-parse','HEAD');
  task.deliveryTree = reviewTree(task,'approved bytes');
  const first = task.deliveryTree;
  task.deliveryTree = reviewTree(task,'revised approved bytes');
  task.worktreeReviewDelta = { from:first, to:task.deliveryTree };
  writeFileSync(join(task.worktreePath,'f'),'later unrelated bytes');
  const store = new Store(data);
  store.persist(task,true);
  task.worktreeTarget = {ref:'refs/heads/main',head}; task.worktreeEpoch=9;
  task.reviewedNoticeId=task.noticeId; task.worktreeAcceptance={id:task.noticeId,noticeId:task.noticeId,status:'running',epoch:9,releasePending:true,note:'verify',commit:head};
  Object.assign(task,{targetEpoch:4,targetId:'old-machine',targetActive:true,targetReleasePending:true,targetAttempt:'original'});
  git(repo,'update-ref','refs/codex-relay/tasks/'+task.id+'/accept/'+task.noticeId,head);
  store.persist(task); store.close();
  const a=join(base,'archive'), dest=join(base,'restored'), runtime=join(base,'socket');
  await backupRelay({dataDir:data,out:a});
  renameSync(repo,repo+'-away'); renameSync(data,data+'-away');
  const result=await restoreRelay({from:a,to:dest,socketDir:runtime});
  assert.equal(result.worktrees[0].state,'captured');
  let db=new Store(dest);const saved=db.tasks.get(task.id); db.close();
  for (const key of ['worktreeTarget','worktreeEpoch','worktreeAcceptance','targetId','targetEpoch','targetActive','targetReleasePending','targetAttempt'])
    assert.equal(saved[key],null,key);
  for (const key of ['threadId','turnId','runKey','noticeId','reviewedNoticeId','origin'])
    assert.equal(saved[key],task[key],key);
  assert.deepEqual(saved.recoveryWorktree.originalOperations.worktreeAcceptance,task.worktreeAcceptance);
  assert.equal(saved.recoveryWorktree.originalOperations.targetId,'old-machine');
  assert.equal(git(saved.repoRoot,'show',first+':f'),'approved bytes');
  assert.equal(git(saved.repoRoot,'show',saved.deliveryTree+':f'),'revised approved bytes');
  assert.equal(git(saved.repoRoot,'rev-parse','refs/codex-relay/tasks/'+task.id+'/accept/'+task.noticeId),head);
  assert.equal(readFileSync(join(saved.worktreePath,'f'),'utf8'),'later unrelated bytes');
  const b=join(base,'archive-2'), dest2=join(base,'restored-2');
  await backupRelay({dataDir:dest,out:b});await restoreRelay({from:b,to:dest2,socketDir:runtime});
  db=new Store(dest2);const twice=db.tasks.get(task.id);db.close();
  assert.equal(git(twice.repoRoot,'show',first+':f'),'approved bytes');
  assert.deepEqual(twice.recoveryWorktree.originalOperations,saved.recoveryWorktree.originalOperations);
});

test('all retained accepted worktrees keep late writes, staged-only data and immutable trees across two restorations', async t => {
  const { base, task, repo, data } = fixture(t);
  const first = reviewTree(task,'round one'), firstPath=archiveCheckout(task,data,'notice-1');
  writeFileSync(join(firstPath,'f'),'round one staged');git(firstPath,'add','f');
  writeFileSync(join(firstPath,'f'),'round one working');
  createWorktree(task);
  task.deliveryTree=reviewTree(task,'round two');
  const handle=openSync(join(task.worktreePath,'f'),'a');
  const last=archiveCheckout(task,data,'notice-2');
  try { writeSync(handle,' local save'); } finally { closeSync(handle); }
  writeFileSync(join(last,'local.bin'),Buffer.from([0,123,255]));
  // The service stopped after detaching the archive, before pruning its task branch.
  const remainingHead = git(repo,'rev-parse','HEAD');
  git(repo,'update-ref','refs/heads/'+task.worktreeBranch,remainingHead);
  Object.assign(task,{status:'done',mergeStatus:'merged',worktreeCleanedAt:new Date().toISOString(),worktreeArchive:last,lease:false});
  let db=new Store(data);db.persist(task);db.close();
  let source=data;
  for(const seq of [1,2]) {
    const arc=join(base,'archive-'+seq), dst=join(base,'dest-'+seq);
    const b=await backupRelay({dataDir:source,out:arc});
    assert.deepEqual(b.worktrees[0].accepted.map(e=>e.notice),['notice-1','notice-2']);
    if(seq===1){renameSync(repo,repo+'-away');renameSync(data,data+'-away');}
    const result=await restoreRelay({from:arc,to:dst,socketDir:join(base,'socket')});
    db=new Store(dst);const row=db.tasks.get(task.id);db.close();
    assert.equal(result.worktrees[0].path,row.worktreeArchive);
    assert.equal(row.worktreeArchive,join(dst,'worktrees','.accepted',task.id,'notice-2'));
    assert.equal(row.worktreeCleanedAt,task.worktreeCleanedAt);
    assert.equal(existsSync(row.worktreePath),false);
    const previous=join(dst,'worktrees','.accepted',task.id,'notice-1');
    assert.equal(git(previous,'show',':f'),'round one staged');
    assert.equal(readFileSync(join(previous,'f'),'utf8'),'round one working');
    assert.equal(readFileSync(join(row.worktreeArchive,'f'),'utf8'),'round two local save');
    assert.deepEqual(readFileSync(join(row.worktreeArchive,'local.bin')),Buffer.from([0,123,255]));
    assert.equal(git(row.repoRoot,'show',first+':f'),'round one');
    assert.equal(git(row.repoRoot,'rev-parse','refs/heads/'+task.worktreeBranch),remainingHead);
    source=dst;
  }
});

test('a legacy archive without an accepted payload preserves provenance without referencing the source during cleanup', t => {
  const { base, task, data } = fixture(t);
  const input=join(base,'old-archive'), stage=join(base,'stage'), dest=join(base,'fresh');
  mkdirSync(input);mkdirSync(stage);
  task.worktreeArchive=archiveCheckout(task,data,'old'); task.worktreeCleanedAt='previously cleaned';
  const fields=restoreWorktrees([task],[],input,stage,dest).get(task.id);
  assert.equal(fields.worktreeArchive,null);
  assert.equal(fields.recoveryWorktree.state,'accepted-unavailable');
  assert.equal(fields.recoveryWorktree.originalArchive,task.worktreeArchive);
  assert.equal(fields.worktreePath,join(dest,'worktrees',task.id));
  const bad=join(base,'bad');mkdirSync(bad);
  renameSync(join(data,'worktrees','.accepted'),bad+'/contents');
  symlinkSync(bad+'/contents',join(data,'worktrees','.accepted'));
  assert.throws(()=>captureWorktrees([task],data,input),/plain directory/);
});
