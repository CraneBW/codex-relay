import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { dispatcherLabel } from './reply-route.mjs';
import { storeDiff } from './diffs.mjs';
import { unlinkIfPresent } from './file-cleanup.mjs';
import { inside, realWorkspacePath } from './paths.mjs';

function git(cwd, args, { index, output, exits = [0] } = {}) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  // Resolve Git's administration paths from the requested checkout, even if the worker inherited a Git environment.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']) delete env[key];
  if (index) env.GIT_INDEX_FILE = index;
  const command = spawnSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', env, timeout: 30000, maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', output ?? 'pipe', 'pipe'],
  });
  if (command.error || !exits.includes(command.status)) {
    const detail = command.error?.message || command.stderr.trim() || `退出码 ${command.status}`;
    throw Error(`Git ${args[0]} 失败。 ${detail.slice(0, 2000)}`);
  }
  return command;
}
const gitText = (cwd, args, options) => git(cwd, args, options).stdout.replace(/\r?\n$/, '');
const gitPath = (cwd, name) => gitText(cwd, ['rev-parse', '--path-format=absolute', '--git-path', name]);

export function worktreeRepo(cwd) {
  try {
    if (gitText(cwd, ['rev-parse', '--is-inside-work-tree']) === 'true')
      return realWorkspacePath(gitText(cwd, ['rev-parse', '--show-toplevel']));
  } catch (error) {
    throw Error(`Worktree 写任务的 cwd 必须位于 Git 仓库的工作区。 ${cwd}\n${error.message}`);
  }
  throw Error(`Worktree 写任务的 cwd 必须位于 Git 仓库的工作区。 ${cwd}`);
}

// The desktop can mount a parent of several repositories. A worktree path or
// a .git pointer alone is not evidence of membership. Resolve both directions
// and ask the authorized repository for its live registrations.
function gitPointer(file, prefix = '') {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 16384) throw Error('无效的 Git 工作树登记。');
  const line = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  if (!line.startsWith(prefix) || line.includes('\n')) throw Error('无效的 Git 工作树登记。');
  return realWorkspacePath(resolve(dirname(file), line.slice(prefix.length)));
}

export function linkedDesktopWorkspace(root, cwd, profile) {
  try {
    if (realWorkspacePath(root) !== root || realWorkspacePath(cwd) !== cwd) return false;
    const managed = join(realWorkspacePath(profile), 'worktrees');
    if (!inside(managed, cwd)) return false;
    const parts = relative(managed, cwd).split(sep);
    if (parts.length < 2 || parts.some(p => p.toLowerCase() === '.git')) return false;
    const tree = join(managed, parts[0], parts[1]);
    const marker = join(tree, '.git');
    const admin = gitPointer(marker, 'gitdir: ');
    const common = dirname(dirname(admin));
    if (basename(dirname(admin)) !== 'worktrees' || basename(common) !== '.git') return false;
    root = realWorkspacePath(root);
    const primary = dirname(common);
    const anchor = inside(root, primary) ? primary : worktreeRepo(root);
    if (realWorkspacePath(gitText(anchor, ['rev-parse','--path-format=absolute','--git-common-dir'])) !== common ||
        gitPointer(join(admin, 'gitdir')) !== marker) return false;
    // A conversation scoped to a repository subdirectory keeps that scope.
    const scope = inside(root, primary) ? tree : join(tree, relative(anchor, root));
    if (!inside(scope, cwd) || !inside(tree, scope)) return false;
    const records = gitText(anchor, ['worktree','list','--porcelain','-z']).split('\0\0');
    if (!records.some(entry => {
      const [path, ...fields] = entry.split('\0');
      return path === 'worktree ' + tree && !fields.some(f => /^(prunable|bare)( |$)/.test(f));
    })) return false;
    return worktreeRepo(cwd) === tree &&
      realWorkspacePath(gitText(cwd, ['rev-parse','--absolute-git-dir'])) === admin &&
      realWorkspacePath(gitText(cwd, ['rev-parse','--path-format=absolute','--git-common-dir'])) === common;
  } catch { return false; }
}

// Verify the checkout's two Git pointers without running Git in each directory.
export function registeredTree(root, tree, branch) {
  try {
    const marker = join(tree,'.git'), admin = gitPointer(marker,'gitdir: ');
    if (realWorkspacePath(tree) !== tree || basename(dirname(admin)) !== 'worktrees' ||
        gitPointer(join(admin,'gitdir')) !== marker) return false;
    const common = gitPointer(join(admin,'commondir'));
    const gitDir = join(root,'.git');
    const repo = lstatSync(gitDir).isDirectory() ? realWorkspacePath(gitDir) : gitPointer(gitDir,'gitdir: ');
    const base = existsSync(join(repo,'commondir')) ? gitPointer(join(repo,'commondir')) : repo;
    if (base !== common || dirname(admin) !== join(common,'worktrees')) return false;
    const head = readFileSync(join(admin,'HEAD'),'utf8').trim();
    return branch ? head === 'ref: refs/heads/' + branch : /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head);
  } catch { return false; }
}

export function worktreeDestination(cwd) {
  const ref = git(cwd, ['symbolic-ref', '-q', 'HEAD'], { exits:[0, 1] }).stdout.trim() || null;
  return { ref, head:gitText(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']) };
}

function checkDestination(task) {
  const current = worktreeDestination(task.repoRoot), expected = task.worktreeTarget;
  if (!expected || expected.ref !== current.ref || (!expected.ref && expected.head !== current.head))
    throw mergeError('blocked', '主工作区目标已改变，请切回派单时的目标 ' +
      (expected?.ref ?? expected?.head ?? '（尚未绑定）') + ' 后重新验收。');
  return current.head;
}

export function planWorktree(task, directory) {
  const parent = join(realWorkspacePath(dirname(directory)), basename(directory));
  const error = 'Worktree 数据目录必须位于项目仓库之外。共享调度使用 CODEX_RELAY_HUB，旧版独立目录使用 CODEX_RELAY_DATA。';
  if (inside(task.repoRoot, parent)) throw Error(error);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = realWorkspacePath(parent);
  if (inside(task.repoRoot, root) || root !== parent) throw Error(error);
  task.worktreeTarget ??= worktreeDestination(task.repoRoot);
  const { ref, head } = task.worktreeTarget;
  Object.assign(task, { baseCommit: gitText(task.repoRoot, ['rev-parse', '--verify', (ref || head) + '^{commit}']),
    worktreePhase:'planned',
    worktreeBranch: 'codex-relay/' + task.id, worktreePath: join(root, task.id),
    worktreeSubdir: relative(task.repoRoot, task.cwd) });
}

export function legacyWorktreePlan(task) {
  if (task.worktreePhase || !task.worktreePath || existsSync(task.worktreePath) || task.threadId || task.turnId ||
      task.turns || task.deliveryTree || task.commands?.length || task.result?.outcome === 'done') return false;
  const registered = gitText(task.repoRoot, ['worktree', 'list', '--porcelain', '-z']).split('\0');
  return !registered.includes('worktree ' + task.worktreePath);
}

export function createWorktree(task) {
  const entry = lstatSync(task.worktreePath, { throwIfNoEntry:false });
  if (entry && (!entry.isDirectory() || readdirSync(task.worktreePath).length)) {
    checkWorktree(task);
  } else {
    const ref = 'refs/heads/' + task.worktreeBranch;
    const branch = git(task.repoRoot, ['show-ref', '--verify', '--quiet', ref], { exits:[0, 1] }).status === 0;
    if (branch && gitText(task.repoRoot, ['rev-parse', ref]) !== task.baseCommit)
      throw Error('已存在的任务分支偏离创建计划，已保留现场。');
    // Git may have created the branch before the worker exited. Ordinary add refuses a branch used elsewhere.
    git(task.repoRoot, branch ? ['worktree', 'add', '--', task.worktreePath, task.worktreeBranch] :
      ['worktree', 'add', '-b', task.worktreeBranch, '--', task.worktreePath, task.baseCommit]);
  }
  task.worktreePhase = 'created';
}

export function checkWorktree(task) {
  const { repoRoot, worktreePath } = task;
  if (!existsSync(worktreePath)) throw Error(`任务 Worktree 已丢失，请让${dispatcherLabel(task)}恢复原目录。 ${worktreePath}`);
  const commonDir = cwd => realWorkspacePath(gitText(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  if (worktreeRepo(worktreePath) !== worktreePath || commonDir(worktreePath) !== commonDir(repoRoot) ||
      git(worktreePath, ['symbolic-ref', '-q', 'HEAD'], { exits:[0, 1] }).stdout.trim() !== 'refs/heads/' + task.worktreeBranch)
    throw Error(`任务 Worktree 与原仓库不匹配。 ${worktreePath}`);
}

export function worktreeCwd(task) {
  checkWorktree(task);
  const { worktreePath, worktreeSubdir } = task;
  const execCwd = join(worktreePath, worktreeSubdir);
  if (!existsSync(execCwd) || !statSync(execCwd).isDirectory() || !inside(worktreePath, realWorkspacePath(execCwd)))
    throw Error(`派单子目录在任务 Worktree 中不可用。 ${execCwd}`);
  return realWorkspacePath(execCwd);
}

function snapshot(task) {
  checkWorktree(task);
  const cwd = task.worktreePath;
  const index = gitPath(cwd, 'codex-relay-index'), original = gitPath(cwd, 'index');
  try {
    if (existsSync(original)) copyFileSync(original, index);
    else git(cwd, ['read-tree', 'HEAD'], { index });
    if (git(cwd, ['ls-files', '-u', '-z'], { index }).stdout)
      throw Error('任务 Worktree 的索引存在未解决的冲突，请先完成冲突处理。');
    // The temporary index includes staged additions, while the current files supply their latest contents.
    git(cwd, ['add', '-A', '--', '.'], { index });
    return gitText(cwd, ['write-tree'], { index });
  } finally {
    unlinkIfPresent(index);
    unlinkIfPresent(index + '.lock');
  }
}

function changedFiles(cwd, base, tree) {
  const rows = gitText(cwd, ['diff', '--raw', '--numstat', '-z', '--find-renames', '--no-ext-diff',
    '--no-textconv', '--ignore-submodules=dirty', base, tree]).split('\0');
  const files = [];
  let i = 0;
  while (rows[i]?.startsWith(':')) {
    const status = rows[i++].split(' ').at(-1)[0];
    const kind = { A: 'add', D: 'delete', R: 'rename' }[status] || 'update';
    let path = rows[i++];
    if (kind === 'rename') path = rows[i++];
    files.push({ path, kind, additions: 0, deletions: 0 });
  }
  // The numstat section follows the raw section, in the same order, with NUL-separated rename paths.
  for (const file of files) {
    const entry = rows[i++];
    const [, additions, deletions, path] = /^(\S+)\t(\S+)\t([\s\S]*)$/.exec(entry);
    if (!path) i += 2;
    file.additions = Number(additions) || 0;
    file.deletions = Number(deletions) || 0;
  }
  return files;
}

function readPatch(cwd, base, tree) {
  const path = gitPath(cwd, 'codex-relay-diff');
  const fd = openSync(path, 'w+');
  try {
    git(cwd, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--ignore-submodules=dirty',
      '--src-prefix=a/', '--dst-prefix=b/', base, tree], { output: fd });
    return { text:readFileSync(path, 'utf8'), truncated:false };
  } finally {
    closeSync(fd);
    unlinkIfPresent(path);
  }
}
const receiptRef = task => 'refs/codex-relay/tasks/' + task.id + '/accept/' + task.worktreeAcceptance.id;

export function captureWorktreeDiff(task) {
  const tree = snapshot(task), cwd = task.worktreePath;
  const patch = readPatch(cwd, task.baseCommit, tree);
  storeDiff(task, task.turnId, patch.text, changedFiles(cwd, task.baseCommit, tree), patch.truncated);
  if (task.deliveryTree && task.deliveryTree !== tree) {
    const delta = readPatch(cwd, task.deliveryTree, tree);
    task.worktreeReviewDelta = { from:task.deliveryTree, to:tree, diff:delta.text, diffLength:delta.text.length,
      diffReplyKey:'delta:' + createHash('sha256').update(delta.text, 'utf16le').digest('hex'), truncated:false };
  }
  // A tree made from unstaged files is otherwise unreachable and can disappear during Git GC.
  git(cwd, ['update-ref', 'refs/codex-relay/tasks/' + task.id + '/trees/' + tree, tree]);
  task.deliveryTree = tree;
  return tree;
}

function commitTree(cwd, tree, parent, message) {
  return gitText(cwd, ['-c', 'user.name=Codex Relay', '-c', 'user.email=codex-relay@localhost',
    'commit-tree', tree, '-p', parent, '-m', message]);
}

function mergeError(status, message, conflicts = []) {
  return Object.assign(Error(message), { mergeStatus: status, conflicts });
}

function checkDestinationPaths(cwd, tree) {
  if (process.platform !== 'darwin') return;
  const marker = lstatSync(join(cwd, '.git'), { throwIfNoEntry: false });
  const alias = lstatSync(join(cwd, '.GIT'), { throwIfNoEntry: false });
  if (!marker || !alias || marker.dev !== alias.dev || marker.ino !== alias.ino) return;

  // Include directories: distinct Git subtrees can also collapse to one path on disk.
  const paths = gitText(cwd, ['ls-tree', '-r', '-t', '--name-only', '-z', tree]).split('\0').filter(Boolean);
  const seen = new Map(), conflicts = new Set();
  for (const path of paths) {
    // Normalize composed spellings and fold case variants such as ß/SS while keeping dotless i distinct.
    const key = path.normalize('NFD').toLowerCase().replace(/[^\u0131]+/gu, part => part.toUpperCase()).normalize('NFD');
    const existing = seen.get(key);
    if (existing === undefined) seen.set(key, path);
    else { conflicts.add(existing); conflicts.add(path); }
  }
  if (conflicts.size)
    throw mergeError('conflict', '合并结果包含在主工作区重叠的文件或目录名称。请调整名称后重新验收。', [...conflicts]);
}

export function assertMergeSource(task) {
  if (task.recoveryWorktree)
    throw mergeError('blocked', '工作树来自恢复副本。请人工核查并合入原仓库，再使用 skip 验收。');
}

export function mergeWorktree(task) {
  assertMergeSource(task);
  const cwd = task.repoRoot;
  const operation = task.worktreeAcceptance;
  if (operation) {
    const recorded = git(cwd, ['rev-parse', '--verify', '--quiet', receiptRef(task) + '^{commit}'], { exits:[0, 1] }).stdout.trim();
    const target = task.worktreeTarget?.ref || 'HEAD';
    if (recorded && (task.worktreeTarget?.ref || !worktreeDestination(cwd).ref) &&
        git(cwd, ['merge-base', '--is-ancestor', recorded, target], { exits:[0, 1] }).status === 0)
      return recorded;
  }
  const head = checkDestination(task);
  const dirty = gitText(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])
    .split('\0').filter(Boolean).map(line => line.slice(3));
  if (existsSync(gitPath(cwd, 'MERGE_HEAD')) || existsSync(gitPath(cwd, 'CHERRY_PICK_HEAD')) ||
      existsSync(gitPath(cwd, 'REVERT_HEAD')) || existsSync(gitPath(cwd, 'rebase-merge')) || existsSync(gitPath(cwd, 'rebase-apply')))
    throw mergeError('blocked', '主工作区正在合并、变基或应用提交，请由' + dispatcherLabel(task) + '完成当前 Git 操作后重新验收。');
  const reviewed = task.deliveryTree;
  const tree = operation ? snapshot(task) : captureWorktreeDiff(task);
  if (operation && tree !== reviewed) {
    captureWorktreeDiff(task);
    throw mergeError('changed', '任务工作树在交付后有新改动，已生成新的待验收结果。');
  }
  const record = commit => {
    if (operation) git(cwd, ['update-ref', receiptRef(task), commit]);
    return commit;
  };
  const headTree = gitText(cwd, ['rev-parse', head + '^{tree}']);
  // Give both snapshots the same frozen parent, even if the destination branch has since been rebased.
  const ours = commitTree(cwd, headTree, task.baseCommit, 'Codex Relay destination snapshot');
  const theirs = commitTree(cwd, tree, task.baseCommit, 'Codex Relay task snapshot ' + task.id);
  const merged = git(cwd, ['merge-tree', '--write-tree', '--name-only', '-z', ours, theirs], { exits: [0, 1] });
  const [mergedTree, ...entries] = merged.stdout.split('\0');
  if (merged.status === 1) {
    const end = entries.indexOf('');
    const conflicts = entries.slice(0, end < 0 ? entries.length : end);
    throw mergeError('conflict', 'Worktree 合并冲突，请由' + dispatcherLabel(task) + '处理冲突文件后重新验收，或已在主工作区手工合入后用 skip 验收。', conflicts);
  }
  if (mergedTree === headTree) { checkDestination(task); return record(head); }
  checkDestinationPaths(cwd, mergedTree);
  const changes = gitText(cwd, ['diff', '--name-only', '--no-renames', '-z', headTree, mergedTree]).split('\0').filter(Boolean);
  const overlaps = dirty.filter(path => changes.some(change => inside(path, change) || inside(change, path)));
  if (overlaps.length)
    throw mergeError('blocked', '主工作区有会被合并覆盖的未提交改动，请由' + dispatcherLabel(task) + '保存或处理现场后重新验收。', overlaps);
  const commit = commitTree(cwd, mergedTree, head, 'Codex Relay: ' + task.title + '\n\n任务 ' + task.id);
  if (checkDestination(task) !== head)
    throw mergeError('blocked', '主工作区 HEAD 在验收期间发生变化，请重新验收。');
  // Git checks the index and filesystem again, including ignored files, before updating the checkout.
  record(commit);
  try { git(cwd, ['-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', commit]); }
  catch (error) {
    throw mergeError('blocked', '主工作区无法安全更新，请由' + dispatcherLabel(task) + '检查 Git 状态和本地文件。\n' + error.message);
  }
  return commit;
}

function removeReviewRefs(task) {
  const refs = gitText(task.repoRoot, ['for-each-ref', '--format=%(refname)', 'refs/codex-relay/tasks/' + task.id + '/']);
  for (const ref of refs.split('\n').filter(Boolean)) git(task.repoRoot, ['update-ref', '-d', ref]);
}

const archiveRoot = task => join(dirname(task.worktreePath), '.accepted', task.id);

function retainMergedCheckout(task) {
  const cwd = task.worktreePath;
  const archive = join(archiveRoot(task), task.worktreeAcceptance?.id || task.noticeId || 'legacy');
  if (!existsSync(archive)) {
    if (!existsSync(cwd)) throw Error('找不到待归档的验收副本，已保留任务分支。');
    checkWorktree(task);
    if (!task.deliveryTree) throw Error('旧版验收记录缺少已核对的 Git 树，已保留目录。');
    if (gitText(cwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']))
      throw Error('工作树含有被 Git 忽略的本地文件，已保留原目录。');
    if (snapshot(task) !== task.deliveryTree)
      throw Error('工作树在验收后还有新的本地改动，已保留原目录。');
    const staged = new Set(gitText(cwd, ['diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD']).split('\0').filter(Boolean));
    const unapplied = gitText(cwd, ['diff', '--cached', '--no-renames', '--name-only', '-z', task.deliveryTree]).split('\0');
    if (unapplied.some(path => staged.has(path)))
      throw Error('索引含有仅存在于暂存区的改动，已保留原目录。');
    mkdirSync(dirname(archive), {recursive:true, mode:0o700});
    if (realWorkspacePath(dirname(archive)) !== dirname(archive)) throw Error('归档路径发生变化，已保留工作树。');
    // Preserve the checkout, its real index and late writes through open file descriptors until retention expires.
    git(task.repoRoot, ['worktree', 'move', '--', cwd, archive]);
  }
  if (worktreeRepo(archive) !== archive ||
      realWorkspacePath(gitPath(archive, 'objects')) !== realWorkspacePath(gitPath(task.repoRoot, 'objects')))
    throw Error('验收归档与任务仓库不匹配，已保留现场。');
  const head = gitText(archive, ['rev-parse', '--verify', 'HEAD']);
  const branch = git(archive, ['symbolic-ref', '-q', 'HEAD'], {exits:[0, 1]}).stdout.trim();
  const ref = 'refs/heads/' + task.worktreeBranch;
  if (branch && branch !== ref) throw Error('归档工作树已切换分支，已保留现场。');
  // Detaching the ref directly preserves the exact index bytes and never checks out files.
  if (branch) git(archive, ['update-ref', '--no-deref', 'HEAD', head, head]);
  if (git(task.repoRoot, ['show-ref', '--verify', '--quiet', ref], {exits:[0, 1]}).status === 0) {
    const entries = gitText(task.repoRoot, ['worktree', 'list', '--porcelain', '-z']).split('\0');
    if (entries.includes('branch ' + ref)) throw Error('任务分支已在另一工作树中打开，已保留分支。');
    git(task.repoRoot, ['update-ref', '-d', ref, head]);
  }
  return archive;
}

export function removeWorktree(task, { prune = false } = {}) {
  if (!task.worktree || !task.worktreePath) return;
  const { repoRoot, worktreePath, worktreeBranch } = task;
  if (task.recoveryWorktree && (!task.recoveryWorktree.originalRepoRoot || repoRoot === task.recoveryWorktree.originalRepoRoot ||
      worktreePath === task.recoveryWorktree.originalWorktreePath))
    throw Error('恢复记录可能仍指向原仓库，已保留现场。');
  if (!prune && task.worktreeCleanedAt) return;
  if (prune && task.worktreeCleanedAt && !existsSync(repoRoot)) return;
  if (!prune && task.mergeStatus === 'merged') return retainMergedCheckout(task);
  const entries = gitText(repoRoot, ['worktree', 'list', '--porcelain', '-z']).split('\0');
  if (prune) {
    const prefix = 'worktree ' + archiveRoot(task) + '/';
    for (const entry of entries.filter(line => line.startsWith(prefix)))
      git(repoRoot, ['worktree', 'remove', '--force', '--', entry.slice('worktree '.length)]);
  }
  if (!task.worktreeCleanedAt) {
    if (entries.includes('worktree ' + worktreePath))
      git(repoRoot, ['worktree', 'remove', '--force', '--', worktreePath]);
    const branch = git(repoRoot, ['branch', '--list', '--format=%(refname:short)', '--', worktreeBranch]).stdout;
    if (branch) git(repoRoot, ['branch', '-D', '--', worktreeBranch]);
  }
  if (prune || task.status === 'cancelled') removeReviewRefs(task);
}
