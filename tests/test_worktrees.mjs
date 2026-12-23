import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { maxDiffSize } from '../src/diffs.mjs';
import { Store } from '../src/store.mjs';
import { linkedDesktopWorkspace, captureWorktreeDiff, createWorktree, mergeWorktree, planWorktree, removeWorktree } from '../src/worktrees.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-worktrees-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), state = join(dir, 'state');
  mkdirSync(repo); mkdirSync(state);
  git(repo, 'init', '-q'); git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@localhost');
  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
  writeFileSync(join(repo, 'old.txt'), 'preserve this content\n'.repeat(10));
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  const store = new Store(state);
  t.after(() => store.close());
  let count = 0;
  const task = (fields = {}) => ({
    id: 'id-' + ++count, requestKey: 'key-' + count, origin: 'test', title: 'Worktree task', cwd: repo, repoRoot: repo,
    mode: 'write', lease: true, worktree: true, status: 'review', events: [], dependsOn: [], ...fields,
  });
  const checkout = fields => {
    const record = task(fields);
    planWorktree(record, store.worktreesDir);
    createWorktree(record);
    return record;
  };
  return { repo, store, task, checkout };
}

test('worktree leases do not cause write blocking in either direction', t => {
  const { store, task } = fixture(t);
  const isolated = task({ status: 'running' }), shared = task({ status: 'running', worktree: false });
  store.persist(isolated); store.persist(shared);
  assert.equal(store.view(isolated).holdsWriteLock, false);
  assert.deepEqual(store.writeOwners(), [shared]);
  assert.deepEqual(store.writeBlockers(task()), []);
  assert.deepEqual(store.writeBlockers(task({ worktree: false }), [isolated, shared]), [shared]);
});

test('canonical diff preserves the original index and complete renamed, binary and large patches', t => {
  const { checkout } = fixture(t);
  const record = checkout();
  const wt = record.worktreePath;
  git(wt, 'mv', 'old.txt', 'renamed 中文.txt');
  writeFileSync(join(wt, 'a-long.txt'), '文'.repeat(maxDiffSize + 10));
  writeFileSync(join(wt, 'z-binary.dat'), Buffer.from([0, 1, 255]));
  const status = git(wt, 'status', '--porcelain');
  captureWorktreeDiff(record);
  assert.equal(git(wt, 'status', '--porcelain'), status);
  assert.ok(record.diff.length > maxDiffSize);
  assert.equal(record.diffTruncated, false);
  assert.match(record.diff,/z-binary/);
  assert.deepEqual(record.changedFiles, [
    { path: 'a-long.txt', kind: 'add', additions: 1, deletions: 0 },
    { path: 'renamed 中文.txt', kind: 'rename', additions: 0, deletions: 0 },
    { path: 'z-binary.dat', kind: 'add', additions: 0, deletions: 0 },
  ]);
});

test('accept preserves ignored files in the destination and leaves HEAD alone for no-op tasks', t => {
  const { checkout, repo } = fixture(t);
  const empty = checkout(), before = git(repo, 'rev-parse', 'HEAD');
  mergeWorktree(empty);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(empty.changedFiles, []);
  const changed = checkout();
  writeFileSync(join(repo, 'ignored.txt'), 'local private file\n');
  writeFileSync(join(changed.worktreePath, 'ignored.txt'), 'add by task\n');
  git(changed.worktreePath, 'add', '-f', 'ignored.txt');
  assert.throws(() => mergeWorktree(changed), error => error.mergeStatus === 'blocked' && /ignored.txt/.test(error.message));
  assert.equal(git(repo, 'rev-parse', 'HEAD'), before);
  assert.equal(changed.changedFiles[0].path, 'ignored.txt');
  assert.equal(git(changed.worktreePath, 'show', ':ignored.txt'), 'add by task');
});

test('accept protects a case-insensitive Mac checkout from colliding paths', t => {
  const { checkout, repo } = fixture(t);
  const guardApplies = process.platform === 'darwin' && existsSync(join(repo, 'OLD.txt'));
  // Keep the original Unicode spellings in the Git trees.
  git(repo, 'config', 'core.precomposeUnicode', 'false');
  const record = checkout();
  mkdirSync(join(repo, 'logs'));
  mkdirSync(join(record.worktreePath, 'Logs'));
  const names = [['notes.txt', 'Notes.txt'], ['logs/main.txt', 'Logs/task.txt']];
  if (guardApplies) names.push(['Straße.txt', 'STRASSE.txt'], ['café.txt', 'cafe\u0301.txt']);
  for (const [main, task] of names) {
    writeFileSync(join(repo, main), 'main\n');
    writeFileSync(join(record.worktreePath, task), 'task\n');
  }
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'destination changes');
  const head = git(repo, 'rev-parse', 'HEAD');

  if (guardApplies) {
    const conflicts = ['notes.txt', 'Notes.txt', 'logs', 'Logs', 'Straße.txt', 'STRASSE.txt', 'café.txt', 'cafe\u0301.txt'];
    assert.throws(() => mergeWorktree(record), error => {
      assert.equal(error.mergeStatus, 'conflict');
      assert.deepEqual(error.conflicts.sort(), conflicts.sort());
      return true;
    });
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  } else {
    mergeWorktree(record);
    assert.notEqual(git(repo, 'rev-parse', 'HEAD'), head);
    for (const [, task] of names) assert.equal(readFileSync(join(repo, task), 'utf8'), 'task\n');
  }
  assert.equal(git(repo, 'status', '--porcelain'), '');
  for (const [main, task] of names) {
    assert.equal(readFileSync(join(repo, main), 'utf8'), 'main\n');
    assert.equal(readFileSync(join(record.worktreePath, task), 'utf8'), 'task\n');
  }
});

test('prune cleans expired retained worktrees and tolerates an already removed checkout', t => {
  const { checkout, repo, store } = fixture(t);
  const retained = checkout({ status: 'done', mergeStatus: 'skipped' });
  const removed = checkout({ status: 'cancelled' });
  const live = checkout();
  for (const record of [retained, removed, live]) store.persist(record);
  removeWorktree(removed);
  assert.equal(store.prune(1, Date.now() + 2 * 86400000), 2);
  assert(!existsSync(retained.worktreePath));
  assert(!git(repo, 'branch', '--list', retained.worktreeBranch, removed.worktreeBranch));
  assert(existsSync(live.worktreePath));
  assert.deepEqual([...store.tasks.keys()], [live.id]);
});

test('desktop resolves registered worktrees of a nested mounted repository and only its authorized scope', t => {
  const { repo } = fixture(t);
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'relay-desktop-wt-')));
  t.after(() => rmSync(profile, { recursive:true, force:true }));
  const tree = join(profile, 'worktrees', 's1-guides-1221', 'lumix-s1');
  const sibling = join(profile, 'worktrees', 's1-movie-1221', 'lumix-s1');
  for (const path of [tree, sibling]) git(repo, 'worktree', 'add', '-q', '--detach', path);
  const from = (dir, path) => linkedDesktopWorkspace(dir, path, profile);
  assert.equal(from(repo, tree), true);
  assert.equal(from(realpathSync(join(repo, '..')), tree), true);
  assert.equal(from(sibling, tree), true);
  for (const path of [repo, tree]) mkdirSync(join(path, 'docs'));
  assert.equal(from(join(repo,'docs'), join(tree,'docs')), true);
  assert.equal(from(join(repo,'docs'), tree), false);
  assert.equal(from(repo, join(tree,'.git')), false);
  assert.equal(from(profile, tree), false);
  const fake = join(profile, 'worktrees', 'other', 'lumix-s1');
  mkdirSync(fake,{recursive:true});
  writeFileSync(join(fake,'.git'),readFileSync(join(tree,'.git')));
  assert.equal(from(repo, fake), false);
  symlinkSync(profile, join(tree, 'outside'));
  assert.equal(from(repo, join(tree, 'outside')), false);
  const nested = join(tree, 'docs');
  git(nested,'init','-q');
  assert.equal(from(repo, nested), false);
  writeFileSync(join(tree,'.git'),readFileSync(join(sibling,'.git')));
  assert.equal(from(repo, tree), false);
});
