import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, writeSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';

const root = realpathSync(mkdtempSync('/tmp/relay-git-review-'));
process.env.CODEX_RELAY_SOCKET_DIR = root;
process.env.CODEX_RELAY_TARGET_DATA = join(root, 'target-leases');
writeFileSync(join(root, 'context.key'), 'fixture key');
process.on('exit', () => rmSync(root, {recursive:true, force:true}));
const { sign } = await import('../src/context.mjs');
const { Store } = await import('../src/store.mjs');
const { Supervisor } = await import('../src/supervisor.mjs');
const { runWorktreeJob } = await import('../src/worktree-job.mjs');
const { createWorktree, legacyWorktreePlan, mergeWorktree, planWorktree, worktreeCwd } = await import('../src/worktrees.mjs');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {encoding:'utf8'}).trim();

function fixture(t) {
  const state = mkdtempSync(join(root, 'state-')), repo = join(state, 'project');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@localhost');
  writeFileSync(join(repo, 'base'), 'origin\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  const store = new Store(state), sup = new Supervisor(store);
  t.after(() => store.close());
  const origin = randomUUID(), roots = [repo], context = { origin, roots, hostProof:sign(origin, roots) };
  const plan = () => {
    const id = randomUUID();
    const task = { id, origin, requestKey:id, cwd:repo, repoRoot:repo, title:'patch', model:'gpt-6.2-sol',
      effort:'high', worktree:true, kind:'execution', mode:'write', status:'running', commands:[], events:[],
      created:new Date().toISOString(), savedOutcome:{outcome:'done', summary:'done'} };
    planWorktree(task, store.worktreesDir);
    return task;
  };
  const deliver = async (filename = 'result', content = 'first\n') => {
    const task = plan();
    createWorktree(task); task.worktreePhase = 'used';
    writeFileSync(join(task.worktreePath, filename), content);
    store.persist(task);
    await sup.captureDelivery(task); sup.settle(task, false);
    assert.equal(task.status, 'review');
    return task;
  };
  const review = id => sup.inspect({...context, id, review:true, expectedNotice:store.tasks.get(id).noticeId});
  const accept = (id, notice, more = {}) => sup.control({...context, id, action:'accept', expectedNotice:notice, note:'verified', ...more});
  return {repo, state, store, sup, context, plan, deliver, review, accept};
}

test('creation job replays an uncreated plan, partial branch, empty directory and completed add', async t => {
  const f = fixture(t);
  for (const phase of ['planned', 'branch', 'empty', 'checkout']) {
    const task = f.plan();
    f.store.persist(task);
    if (phase === 'branch') git(f.repo, 'branch', task.worktreeBranch, task.baseCommit);
    if (phase === 'empty') mkdirSync(task.worktreePath);
    if (phase === 'checkout') {
      createWorktree(task); task.worktreePhase = 'planned';
      writeFileSync(join(task.worktreePath, 'existing'), 'keep');
    }
    const { result } = await runWorktreeJob('create', task);
    assert.equal(task.worktreePhase, 'planned');
    task.worktreePhase = result;
    assert.equal(worktreeCwd(task), task.worktreePath);
    assert.equal(task.worktreePhase, 'created');
    if (phase === 'checkout') assert.equal(readFileSync(join(task.worktreePath, 'existing'), 'utf8'), 'keep');
  }
  const legacy = f.plan(); delete legacy.worktreePhase;
  assert(legacyWorktreePlan(legacy)); legacy.threadId = randomUUID(); assert(!legacyWorktreePlan(legacy));
  const used = f.plan(); createWorktree(used); rmSync(used.worktreePath, {recursive:true});
  assert(!legacyWorktreePlan(used)); assert.throws(() => worktreeCwd(used), /已丢失/);

  const diverged = f.plan();
  git(f.repo, 'commit', '--allow-empty', '-qm', 'different base');
  const head = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'branch', diverged.worktreeBranch, head);
  await assert.rejects(runWorktreeJob('create', diverged), /偏离创建计划，已保留现场/);
  assert.equal(diverged.worktreePhase, 'planned');
  assert.equal(git(f.repo, 'rev-parse', diverged.worktreeBranch), head);
  assert(!existsSync(diverged.worktreePath));
});

test('accept stays on the dispatched branch, allows newer compatible commits, and checks detached HEAD', async t => {
  const f = fixture(t), task = await f.deliver(), reviewed = f.review(task.id);
  const main = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'switch', '-q', '-c', 'other');
  await assert.rejects(f.accept(task.id, reviewed.noticeId), /refs\/heads\/main/);
  assert.equal(git(f.repo, 'rev-parse', 'main'), main);
  assert.equal(git(f.repo, 'rev-parse', 'other'), main);
  assert(!existsSync(join(f.repo,'result')));
  git(f.repo, 'switch', '-q', 'main');
  writeFileSync(join(f.repo, 'later'), 'unrelated'); git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'other work');
  assert.equal((await f.accept(task.id, reviewed.noticeId)).status, 'done');
  assert.equal(readFileSync(join(f.repo,'result'),'utf8'), 'first\n');
  git(f.repo, 'switch', '-q', '--detach');
  const detached = await f.deliver('d'), event = f.review(detached.id);
  assert.equal(event.worktreeTarget.ref, null);
  git(f.repo, 'switch', '-q', 'main');
  await assert.rejects(f.accept(detached.id, event.noticeId), /目标已改变/);
});

test('changed worktree issues a fresh notice and an old-to-new Diff; legacy checkouts require a new review', async t => {
  const f = fixture(t), initialHead = git(f.repo, 'rev-parse', 'HEAD');
  const task = await f.deliver(), old = f.review(task.id);
  assert.equal(git(f.repo, 'cat-file', '-t', old.deliveryTree), 'tree');
  assert.equal(git(f.repo, 'rev-parse', 'refs/codex-relay/tasks/' + task.id + '/trees/' + old.deliveryTree), old.deliveryTree);
  writeFileSync(join(task.worktreePath,'result'), 'second\n');
  await assert.rejects(f.accept(task.id, old.noticeId), /交付后有新改动/);
  const fresh = f.review(task.id);
  assert.match(fresh.worktreeReviewDelta.diff, /-first\n\+second/); assert.notEqual(fresh.noticeId, old.noticeId);
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), initialHead);
  await assert.rejects(f.accept(task.id, old.noticeId), /过期/);
  assert.equal((await f.accept(task.id, fresh.noticeId)).status, 'done');
  assert.equal(readFileSync(join(f.repo,'result'),'utf8'), 'second\n');
  const treeRef = 'refs/codex-relay/tasks/' + task.id + '/trees/' + old.deliveryTree;
  assert.equal(git(f.repo, 'rev-parse', treeRef), old.deliveryTree);
  assert.equal(f.store.prune(1, Date.now() + 3 * 86400000), 1);
  assert.equal(git(f.repo, 'for-each-ref', '--format=%(refname)', treeRef), '');

  const legacy = await f.deliver('legacy');
  delete legacy.deliveryTree; delete legacy.worktreeTarget; f.store.persist(legacy);
  const stale = f.review(legacy.id);
  await assert.rejects(f.accept(legacy.id, stale.noticeId), /旧版任务/);
  const upgrade = f.review(legacy.id);
  assert.equal(upgrade.worktreeTarget.ref, 'refs/heads/main'); assert.notEqual(stale.noticeId, upgrade.noticeId);
  assert.equal((await f.accept(legacy.id, upgrade.noticeId)).status, 'done');
});

test('in-flight merge can be inspected and joined; another merge waits without blocking the event loop', async t => {
  const f = fixture(t);
  const a = await f.deliver('a'), b = await f.deliver('b'), first = f.review(a.id), second = f.review(b.id);
  const bin = join(f.state,'bin'), mark = join(f.state,'running'), release = join(f.state,'go');
  mkdirSync(bin);
  const realGit = execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  const realPath = process.env.PATH;
  writeFileSync(join(bin, 'git'), '#!/bin/sh\ncase " $* " in *" status "*)\necho entered >> "$RELAY_GIT_TEST_MARK"\n' +
    'i=0; while [ ! -f "$RELAY_GIT_TEST_RELEASE" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i+1)); done\n;; esac\nexec "$RELAY_GIT_TEST_GIT" "$@"\n', {mode:0o700});
  Object.assign(process.env,{PATH:bin+':'+realPath, RELAY_GIT_TEST_MARK:mark, RELAY_GIT_TEST_RELEASE:release,RELAY_GIT_TEST_GIT:realGit});
  t.after(() => { process.env.PATH = realPath; for(const k of ['RELAY_GIT_TEST_MARK','RELAY_GIT_TEST_RELEASE','RELAY_GIT_TEST_GIT']) delete process.env[k]; });
  const pending = await f.accept(a.id, first.noticeId, {waitForMerge:false});
  assert.deepEqual([pending.status, pending.worktreeAcceptance.status, pending.worktreeAcceptance.id], ['review','running',first.noticeId]);
  const retry = f.accept(a.id, first.noticeId);
  const queued = f.accept(b.id, second.noticeId);
  try {
    for (let i = 0; i < 400 && !existsSync(mark); i++) await wait(10);
    assert(existsSync(mark)); assert.equal(readFileSync(mark,'utf8'), 'entered\n');
    const readAt = performance.now();
    assert.equal(f.store.board({selected:a.id}).selected.worktreeAcceptance.status, 'running');
    assert.equal(f.sup.inspect({...f.context,id:b.id}).worktreeAcceptance.status, 'running');
    assert(performance.now() - readAt < 500, 'board and inspect should complete promptly while Git is gated');
    await assert.rejects(f.sup.control({...f.context,id:a.id,action:'resume',note:'other'}), /验收正在进行/);
  } finally { writeFileSync(release,'go'); }
  assert.deepEqual((await Promise.all([retry, queued])).map(x=>x.status), ['done','done']);
  assert.equal(git(f.repo,'rev-list','--count','HEAD'), '3');
  assert.equal((await f.accept(a.id, first.noticeId)).worktreeAcceptance.commit, git(f.repo,'rev-parse','HEAD^'));
});

test('restart reconciles a committed Git merge before SQLite finalization without double-committing', async t => {
  const f=fixture(t), task=await f.deliver(), event=f.review(task.id);
  const fresh=f.store.tasks.get(task.id);
  fresh.worktreeAcceptance={id:event.noticeId,noticeId:event.noticeId,status:'running',note:'checked before shutdown'};
  f.store.persist(fresh);
  const oid=mergeWorktree(fresh);
  writeFileSync(join(fresh.worktreePath,'late.txt'),'created by user after merge\n');
  const reopened = new Store(f.state); t.after(()=>reopened.close());
  const restored=new Supervisor(reopened);
  await restored.recover(); await Promise.all(restored.acceptances.values());
  const done=reopened.tasks.get(task.id);
  assert.equal(done.status,'done'); assert.equal(done.worktreeAcceptance.commit,oid);
  assert.equal(git(f.repo,'rev-list','--count','HEAD'),'2');
  assert.match(done.worktreeCleanupError,/保留/);
  assert.equal(readFileSync(join(done.worktreePath,'late.txt'),'utf8'),'created by user after merge\n');
  assert.equal(reopened.prune(30,Date.now()+31*86400000),0);
  assert.equal(readFileSync(join(done.worktreePath,'late.txt'),'utf8'),'created by user after merge\n');
});

test('an overlapping machine-side writer blocks the merge, then a new epoch completes the same notice', async t => {
  const f = fixture(t), item = await f.deliver(), event = f.review(item.id);
  const { reserveTarget, releaseTarget } = await import('../src/execution.mjs');
  const writer = randomUUID();
  await reserveTarget(f.repo, writer, 1);
  try {
    await assert.rejects(f.accept(item.id, event.noticeId), /占用|写锁/);
    assert(!existsSync(join(f.repo, 'result')));
  } finally { await releaseTarget(f.repo, writer, 1); }
  const failureEpoch = f.store.tasks.get(item.id).worktreeEpoch;
  const finished = await f.accept(item.id, event.noticeId);
  assert.equal(finished.status, 'done');
  assert.equal(f.store.tasks.get(item.id).worktreeEpoch, failureEpoch + 1);
  assert.equal(f.store.tasks.get(item.id).worktreeAcceptance.releasePending, false);
  await reserveTarget(f.repo, writer, 2); await releaseTarget(f.repo, writer, 2);
});

test('automatic cleanup preserves ignored files and index-only versions in the original checkout', async t => {
  const f = fixture(t);
  writeFileSync(join(f.repo, '.gitignore'), '*.local\n'); git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'ignore drafts');
  const ignored = await f.deliver('one'), ie = f.review(ignored.id);
  writeFileSync(join(ignored.worktreePath, 'draft.local'), 'private draft');
  const kept = await f.accept(ignored.id, ie.noticeId);
  assert.equal(kept.status,'done'); assert.match(kept.worktreeCleanupError, /忽略/);
  assert.equal(readFileSync(join(ignored.worktreePath,'draft.local'),'utf8'),'private draft');
  const staged = await f.deliver('two'), se = f.review(staged.id);
  writeFileSync(join(staged.worktreePath,'two'),'index-only notes'); git(staged.worktreePath,'add','two');
  writeFileSync(join(staged.worktreePath,'two'),'first\n');
  const saved = await f.accept(staged.id, se.noticeId);
  assert.equal(saved.status,'done'); assert.match(saved.worktreeCleanupError,/暂存区/);
  assert.equal(git(staged.worktreePath,'show',':two'),'index-only notes');
  assert.equal(readFileSync(join(f.repo,'two'),'utf8'),'first\n');
  const later = Date.now() + 31*86400000;
  assert.equal(f.store.prune(30,later),0);
  assert.equal(readFileSync(join(ignored.worktreePath,'draft.local'),'utf8'),'private draft');
  assert.equal(git(staged.worktreePath,'show',':two'),'index-only notes');
  assert(f.store.tasks.has(staged.id) && f.store.tasks.has(ignored.id));
});

test('a late write via a held descriptor survives immediate cleanup in a registered archive', async t => {
  const f=fixture(t), task=await f.deliver(), event=f.review(task.id);
  const fd=openSync(join(task.worktreePath,'result'),'a');
  let done;
  try { done=await f.accept(task.id,event.noticeId); writeSync(fd,'late note\n'); }
  finally { closeSync(fd); }
  assert.equal(done.status,'done'); assert(done.worktreeArchive); assert(!existsSync(task.worktreePath));
  assert.equal(readFileSync(join(done.worktreeArchive,'result'),'utf8'),'first\nlate note\n');
  assert.equal(readFileSync(join(f.repo,'result'),'utf8'),'first\n');
  assert.equal(git(f.repo,'branch','--list',task.worktreeBranch),'');
  assert.equal(f.store.prune(1,Date.now()+3*86400000),1); assert(!existsSync(done.worktreeArchive));
});

test('restored acceptance never releases the live target lease or replays the original Git operation', async t => {
  const f=fixture(t), privateCopy=fixture(t), task=await f.deliver(), event=f.review(task.id);
  const { reserveTarget, releaseTarget }=await import('../src/execution.mjs');
  const epoch=5, lockId='merge/'+task.id;
  await reserveTarget(f.repo,lockId,epoch);
  try {
    const head=git(f.repo,'rev-parse','HEAD'), privateHead=git(privateCopy.repo,'rev-parse','HEAD');
    const restored={...structuredClone(f.store.tasks.get(task.id)), repoRoot:privateCopy.repo, cwd:privateCopy.repo,
      worktreePath:join(privateCopy.repo,'restored'), worktreeEpoch:epoch,
      recoveryWorktree:{originalRepoRoot:f.repo,originalWorktreePath:task.worktreePath},
      worktreeAcceptance:{id:event.noticeId,noticeId:event.noticeId,status:'running',releasePending:true,epoch,note:'old request'}};
    privateCopy.store.persist(restored);
    for(let i=0;i<2;i++) {
      const reopened=new Store(privateCopy.state), sup=new Supervisor(reopened);
      try {
        await sup.recover();
        assert.equal(sup.acceptances.size,0);
        assert.equal(reopened.tasks.get(task.id).worktreeAcceptance.status,'manual');
        assert.equal(git(f.repo,'rev-parse','HEAD'),head);
        assert.equal(git(privateCopy.repo,'rev-parse','HEAD'),privateHead);
        await assert.rejects(reserveTarget(f.repo,randomUUID(),1), /占用|写锁/);
      } finally { reopened.close(); }
    }
    const checked=new Store(privateCopy.state), controller=new Supervisor(checked);
    try {
      const roots=[privateCopy.repo], origin=task.origin, ctx={origin,roots,hostProof:sign(origin,roots),id:task.id,expectedNotice:event.noticeId};
      await assert.rejects(controller.control({...ctx,action:'accept',note:'attempt merge'}), /恢复副本/);
      await assert.rejects(controller.control({...ctx,action:'accept',mergeStrategy:'skip',note:'before review'}), /核对/);
      controller.inspect({...ctx,review:true});
      const skipped=await controller.control({...ctx,action:'accept',mergeStrategy:'skip',note:'恢复内容已人工核对'});
      assert.equal(skipped.status,'done'); assert.equal(skipped.mergeStatus,'skipped');
    } finally { checked.close(); }
  } finally { await releaseTarget(f.repo,lockId,epoch); }
});

test('an expired merge awaiting its first archive is protected even without an error string', async t => {
  const f = fixture(t), task = await f.deliver('late');
  const item = f.store.tasks.get(task.id);
  f.store.persist({...item, status:'done', mergeStatus:'merged', worktreeCleanedAt:null, worktreeCleanupError:null});
  const later = Date.now() + 31*86400000;
  assert(!f.store.pruneCandidates(30,later).some(row => row.id === task.id));
  assert.equal(f.store.prune(30,later),0);
  assert.equal(readFileSync(join(task.worktreePath,'late'),'utf8'),'first\n');
});
