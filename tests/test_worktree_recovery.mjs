import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { captureWorktrees, restoreWorktrees } from '../src/worktree-recovery.mjs';
import { createWorktree, planWorktree, worktreeCwd } from '../src/worktrees.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
function fixture(t, clone) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-recovery-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'project'), source = join(root, 'source'), archive = join(root, 'archive');
  const stage = join(root, 'stage'), dest = join(root, 'restored'), sub = join(repo, 'sub');
  [repo, sub, source, archive, stage].forEach(p => mkdirSync(p));
  git(repo, 'init', '-q', '--initial-branch=main');
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@localhost');
  writeFileSync(join(sub, 'tracked'), 'base\n');
  writeFileSync(join(repo, '.gitignore'), 'ignored\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  if (clone) {
    writeFileSync(join(sub, 'tracked'), 'latest\n');
    git(repo, 'commit', '-qam', 'latest');
    git(repo, 'config', 'uploadpack.allowFilter', 'true');
    const origin = join(root, 'origin');
    renameSync(repo, origin);
    git(root, 'clone', '-q', clone, pathToFileURL(origin).href, repo);
  }
  const task = { id: 'task-1', worktree: true, repoRoot: repo, cwd: sub, status: 'review' };
  planWorktree(task, join(source, 'worktrees'));
  createWorktree(task);
  const capture = () => captureWorktrees([task], source, archive);
  const restore = records => restoreWorktrees([task], records, archive, stage, dest).get(task.id);
  return { root, repo, source, task, wt: task.worktreePath, capture, restore, archive, stage, dest };
}

test('offline recovery preserves committed history, binary index, ordinary and ignored files after promotion', t => {
  const { root, repo, source, task, wt, capture, restore, stage, dest } = fixture(t);
  writeFileSync(join(wt, 'committed'), 'branch-only');
  git(wt, 'add', '.'); git(wt, 'commit', '-qm', 'task commit');
  const head = git(wt, 'rev-parse', 'HEAD');
  writeFileSync(join(wt, 'sub/tracked'), 'staged\n'); git(wt, 'add', 'sub/tracked');
  writeFileSync(join(wt, 'sub/tracked'), 'unstaged\n');
  writeFileSync(join(wt, 'binary'), Buffer.from([0, 1, 255])); git(wt, 'add', 'binary');
  writeFileSync(join(wt, 'binary'), Buffer.from([0, 3, 255]));
  git(wt, 'rm', '.gitignore');
  writeFileSync(join(wt, '.gitignore'), 'ignored\n');
  writeFileSync(join(wt, 'ignored'), 'sole copy');
  writeFileSync(join(wt, 'new\nfile'), 'hello'); chmodSync(join(wt, 'new\nfile'), 0o755);
  mkdirSync(join(wt, 'empty'));
  const external = join(root, 'outside');
  writeFileSync(external, 'unchanged'); symlinkSync(external, join(wt, 'outside-link'));
  git(repo, 'branch', 'unrelated');
  const refs = git(repo, 'show-ref'), status = git(wt, 'status', '--porcelain=v1', '-z');
  const records = capture();
  assert.deepEqual(records, [{ id: task.id, state: 'captured', objectFormat: 'sha1', head, branchHead: head, detached: false }]);
  assert.equal(git(repo, 'show-ref'), refs);
  assert.equal(git(wt, 'status', '--porcelain=v1', '-z'), status);
  // Neither original path exists during restore. The files and refs survive independently of them.
  renameSync(repo, repo + '-moved'); renameSync(source, source + '-moved');
  const patch = restore(records);
  renameSync(stage, dest);
  const recovered = { ...task, ...patch }, tree = recovered.worktreePath;
  assert.equal(worktreeCwd(recovered), join(tree, 'sub'));
  assert.equal(git(tree, 'rev-parse', 'HEAD'), head);
  assert.equal(git(recovered.repoRoot, 'rev-parse', 'HEAD'), task.baseCommit);
  assert(!git(recovered.repoRoot, 'branch', '--list', 'unrelated'));
  assert.equal(git(tree, 'show', ':sub/tracked'), 'staged');
  assert.equal(readFileSync(join(tree, 'sub/tracked'), 'utf8'), 'unstaged\n');
  assert.deepEqual(execFileSync('git', ['-C', tree, 'show', ':binary']), Buffer.from([0, 1, 255]));
  assert.deepEqual(readFileSync(join(tree, 'binary')), Buffer.from([0, 3, 255]));
  assert.equal(statSync(join(tree, 'new\nfile')).mode & 0o777, 0o755);
  assert.equal(readFileSync(join(tree, 'ignored'), 'utf8'), 'sole copy');
  assert(statSync(join(tree, 'empty')).isDirectory());
  assert(lstatSync(join(tree, 'outside-link')).isSymbolicLink());
  assert.equal(readlinkSync(join(tree, 'outside-link')), external);
  assert.equal(readFileSync(external, 'utf8'), 'unchanged');
  assert.equal(git(tree, 'status', '--porcelain=v1', '-z'), status);
  assert.equal(patch.recoveryWorktree.originalWorktreePath, wt);
});

test('a task may have a detached HEAD and a distinct retained task branch', t => {
  const { task, wt, capture, restore, stage, dest } = fixture(t);
  git(wt, 'checkout', '-q', '--detach');
  writeFileSync(join(wt, 'detached'), 'only here');
  git(wt, 'add', '.'); git(wt, 'commit', '-qm', 'detached');
  const [record] = capture();
  assert.equal(record.detached, true); assert.notEqual(record.head, record.branchHead);
  const result = restore([record]); renameSync(stage, dest);
  assert.equal(git(result.worktreePath, 'rev-parse', 'HEAD'), record.head);
  assert.equal(git(result.repoRoot, 'rev-parse', task.worktreeBranch), record.branchHead);
  assert.equal(git(result.worktreePath, 'branch', '--show-current'), '');
});

test('a missing checkout explicitly preserves the remaining task branch without fabricating files', t => {
  const { task, wt, capture, restore, repo, stage, dest } = fixture(t);
  writeFileSync(join(wt, 'committed'), 'branch-only');
  git(wt, 'add', '.'); git(wt, 'commit', '-qm', 'last');
  git(repo, 'worktree', 'remove', wt);
  const records = capture(), result = restore(records); renameSync(stage, dest);
  assert.equal(records[0].state, 'missing');
  assert.equal(result.recoveryWorktree.state, 'missing');
  assert(!existsSync(result.worktreePath));
  assert.equal(git(result.repoRoot, 'show', task.worktreeBranch + ':committed'), 'branch-only');
});

test('missing plans without surviving refs remain missing', t => {
  const { task, wt, capture, restore, repo } = fixture(t);
  git(repo, 'worktree', 'remove', wt); git(repo, 'branch', '-D', task.worktreeBranch);
  const records = capture();
  assert.deepEqual(records, [{ id: task.id, state: 'missing' }]);
  assert.equal(restore(records).recoveryWorktree.state, 'missing');
});

test('capture requires an owned checkout and a matching task branch', t => {
  const { source, archive, task, repo, wt } = fixture(t);
  for (const fields of [{ id: '../escape' }, { worktreePath: repo }, { worktreeBranch: 'main' },
    { worktreeSubdir: '../elsewhere' }])
    assert.throws(() => captureWorktrees([{ ...task, ...fields }], source, archive), /Worktree recovery/);
  git(wt, 'checkout', '-qb', 'another');
  assert.throws(() => captureWorktrees([task], source, archive), /unexpected worktree branch/);
  renameSync(wt, wt + '-real'); symlinkSync(wt + '-real', wt);
  assert.throws(() => captureWorktrees([task], source, archive), /plain directory/);
});

test('nested Git metadata and special files fail backup before reading their contents', t => {
  const { wt, archive, capture } = fixture(t);
  mkdirSync(join(wt, 'nested')); mkdirSync(join(wt, 'nested/.git'));
  assert.throws(capture, /unsafe checkout path/);
  rmSync(join(wt, 'nested'), { recursive: true });
  rmSync(archive, { recursive: true }); mkdirSync(archive);
  execFileSync('mkfifo', [join(wt, 'fifo')]);
  assert.throws(capture, /special file/);
});

test('restore rejects file traversal, symlink-parent writes and Git administration names', t => {
  const { root, task, archive, capture, restore, stage } = fixture(t);
  const records = capture(), path = join(archive, task.id, 'files.json');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  for (const name of ['../../outside/test', '/outside', '.GiT/config', 'redirect/victim']) {
    writeFileSync(path, JSON.stringify([
      { type: 'link', path: 'redirect', target: Buffer.from(outside).toString('base64'), mode: 0o777 },
      { type: 'directory', path: name, mode: 0o700 },
    ]));
    assert.throws(() => restore(records), /checkout (path|mode)/);
    assert(!existsSync(join(outside, 'victim')));
    rmSync(stage, { recursive: true }); mkdirSync(stage);
  }
  assert.throws(() => restore([{ ...records[0], head: '--all' }]), /invalid snapshot Git references/);
});

test('archive component symlinks are rejected during restore', t => {
  const { task, archive, capture, restore } = fixture(t);
  const records = capture(), path = join(archive, task.id, 'index.entries');
  renameSync(path, path + '-real'); symlinkSync(path + '-real', path);
  assert.throws(() => restore(records), /regular file/);
});

test('all captured worktrees share a consistency check before publication', t => {
  const { task, wt, source, archive, repo } = fixture(t);
  const second = { ...task, id: 'task-2' };
  planWorktree(second, join(source, 'worktrees')); createWorktree(second);
  const branch = second.worktreeBranch;
  // Emulate an independent edit after task one has been packed, while task two is starting.
  let edited = false;
  Object.defineProperty(second, 'worktreeBranch', { get() {
    if (!edited) { writeFileSync(join(wt, 'between-tasks'), 'concurrent edit'); edited = true; }
    return branch;
  } });
  const before = git(repo, 'show-ref');
  assert.throws(() => captureWorktrees([task, second], source, archive), /changed during backup/);
  assert.equal(git(repo, 'show-ref'), before);
});

test('shallow history restores with its original boundary', t => {
  const { task, capture, restore, stage, dest } = fixture(t, '--depth=1');
  const records = capture();
  assert.deepEqual(records[0].shallow, [task.baseCommit]);
  const fields = restore(records);
  renameSync(stage, dest);
  assert.equal(git(fields.worktreePath, 'rev-parse', '--is-shallow-repository'), 'true');
  assert.equal(git(fields.worktreePath, 'rev-list', '--count', 'HEAD'), '1');
});

test('an offline partial clone with missing reachable history fails backup', t => {
  const { capture, repo } = fixture(t, '--filter=blob:none');
  assert.match(git(repo, 'rev-list', '--objects', '--missing=print', 'HEAD'), /\n\?[0-9a-f]+/);
  assert.throws(capture, /Worktree recovery: git (rev-list|pack-objects) failed/);
});
