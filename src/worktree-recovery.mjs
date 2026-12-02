// Rebuild only Relay's own refs in a private repository. All source Git operations are read-only.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inside } from './paths.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const objectId = (value, format) => typeof value === 'string' &&
  (format === 'sha256' ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/).test(value);
const failure = message => { throw Error('Worktree recovery: ' + message); };
const changed = () => failure('files, index, or Git refs changed during backup. Pause worktree writes and retry.');
const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const copyBuffer = Buffer.allocUnsafe(128 * 1024);

function git(cwd, args, { input, readFd, writeFd, exits = [0] } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
  const result = spawnSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'submodule.recurse=false', ...args], {
    input, env, stdio: [readFd ?? (input === undefined ? 'ignore' : 'pipe'), writeFd ?? 'pipe', 'pipe'],
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error || !exits.includes(result.status))
    failure('git ' + args[0] + ' failed: ' + (result.error?.message || result.stderr.toString().slice(0, 2000).trim()));
  return result;
}
const gitText = (cwd, args) => decoder.decode(git(cwd, args).stdout).replace(/\r?\n$/, '');
const exists = path => lstatSync(path, { throwIfNoEntry: false });
function directory(path) {
  if (!lstatSync(path).isDirectory()) failure('expected a plain directory at ' + path);
  return path;
}
function plainFile(path) {
  if (!lstatSync(path).isFile()) failure('expected a regular file at ' + path);
  return path;
}
function fresh(path) {
  mkdirSync(path, { mode: 0o700 });
  return path;
}
function safeRelative(path) {
  if (typeof path !== 'string' || !path || path.includes('\0') || isAbsolute(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..' ||
        /^\.git$/i.test(part.normalize('NFD').replace(/\p{Default_Ignorable_Code_Point}/gu, ''))))
    failure('unsafe checkout path ' + JSON.stringify(path));
  return path;
}
const retained = tasks => [...tasks].filter(t => t.worktreePath && !t.worktreeCleanedAt);
function checkTask(t) {
  if (!t.worktree || t.host || typeof t.id !== 'string' || !idPattern.test(t.id) ||
      t.worktreeBranch !== 'codex-relay/' + t.id || typeof t.repoRoot !== 'string' || !isAbsolute(t.repoRoot) ||
      typeof t.cwd !== 'string' || !inside(t.repoRoot, t.cwd) || !isAbsolute(t.worktreePath) ||
      !t.worktreePath.endsWith('/worktrees/' + t.id) || !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(t.baseCommit))
    failure('invalid worktree ownership or Git reference for task ' + t.id);
  if (t.worktreeSubdir !== '') safeRelative(t.worktreeSubdir);
  if (resolve(t.repoRoot, t.worktreeSubdir) !== t.cwd) failure('inconsistent task cwd for ' + t.id);
}

function refState(task, hasCheckout) {
  const { repoRoot, worktreePath, worktreeBranch } = task;
  if (!hasCheckout && !exists(repoRoot)) return {};
  if (realpathSync(gitText(repoRoot, ['rev-parse', '--show-toplevel'])) !== repoRoot)
    failure('repository root differs from task ' + task.id);
  const ref = 'refs/heads/' + worktreeBranch;
  const branch = git(repoRoot, ['rev-parse', '--verify', '--quiet', ref + '^{commit}'], { exits: [0, 1] });
  // A missing ref is normal during a planned or interrupted worktree creation.
  const branchHead = branch.status ? null : decoder.decode(branch.stdout).trim();
  if (!hasCheckout && !branchHead) return {};
  const format = gitText(repoRoot, ['rev-parse', '--show-object-format']);
  if (!['sha1', 'sha256'].includes(format) || !objectId(task.baseCommit, format) ||
      (branchHead !== null && !objectId(branchHead, format))) failure('unknown Git object format or ref');
  git(repoRoot, ['cat-file', '-e', task.baseCommit + '^{commit}']);
  const refs = { objectFormat: format, branchHead };
  function includeShallowBoundaries() {
    if (gitText(repoRoot, ['rev-parse', '--is-shallow-repository']) === 'true') {
      const path = gitText(repoRoot, ['rev-parse', '--path-format=absolute', '--git-path', 'shallow']);
      const tips = [...new Set([task.baseCommit, refs.head, branchHead].filter(Boolean))];
      const boundaries = readFileSync(plainFile(path), 'utf8').trimEnd().split('\n');
      if (boundaries.some(oid => !objectId(oid, format))) failure('invalid Git shallow boundary');
      refs.shallow = boundaries.filter(oid => tips.some(tip =>
        git(repoRoot, ['merge-base', '--is-ancestor', oid, tip], { exits: [0, 1] }).status === 0));
    }
    return refs;
  }
  if (!hasCheckout) return includeShallowBoundaries();
  plainFile(join(worktreePath, '.git'));
  const common = cwd => realpathSync(gitText(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const admin = realpathSync(gitText(worktreePath, ['rev-parse', '--absolute-git-dir']));
  const commonRoot = common(repoRoot);
  if (common(worktreePath) !== commonRoot || dirname(admin) !== join(commonRoot, 'worktrees') ||
      realpathSync(gitText(worktreePath, ['rev-parse', '--show-toplevel'])) !== worktreePath ||
      resolve(admin, readFileSync(plainFile(join(admin, 'gitdir')), 'utf8').replace(/\r?\n$/, '')) !== join(worktreePath, '.git') ||
      !gitText(repoRoot, ['worktree', 'list', '--porcelain', '-z']).split('\0').includes('worktree ' + worktreePath))
    failure('checkout registration differs from task ' + task.id);
  // A recovery copy includes the normal index and refs. In-progress Git commands have separate continuation state.
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply',
    'sequencer', 'BISECT_START', 'index.lock']) {
    if (exists(join(admin, name))) failure('finish the active Git operation (' + name + ') before backup');
  }
  const symbolic = git(worktreePath, ['symbolic-ref', '--quiet', 'HEAD'], { exits: [0, 1] });
  const detached = symbolic.status === 1;
  if (!detached && decoder.decode(symbolic.stdout).trim() !== ref) failure('unexpected worktree branch for ' + task.id);
  const head = gitText(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!objectId(head, format) || (!detached && head !== branchHead)) changed();
  Object.assign(refs, { head, detached });
  return includeShallowBoundaries();
}

// Keep paths in a simple validated index representation. Preserve binary blobs through the pack.
function checkIndex(data, format) {
  const entries = decoder.decode(data).split('\0');
  if (entries.pop() !== '') failure('malformed Git index listing');
  const blobs = new Set();
  for (const line of entries) {
    const match = /^(100644|100755|120000) ([a-f0-9]+) 0\t([\s\S]+)$/.exec(line);
    if (!match || !objectId(match[2], format))
      failure('resolve unmerged entries or remove nested Git worktrees/submodules before backup or restore');
    safeRelative(match[3]);
    blobs.add(match[2]);
  }
  return blobs;
}

function indexState(cwd) {
  // --debug flags contain intent-to-add, skip-worktree and assume-unchanged bits. fsmonitor-valid
  // and transient in-memory flags are performance hints, not user indexing state.
  const debug = decoder.decode(git(cwd, ['ls-files', '--debug', '-z']).stdout);
  let offset = 0;
  while (offset < debug.length) {
    const nul = debug.indexOf('\0', offset);
    const end = debug.indexOf('flags: ', nul + 1);
    const next = debug.indexOf('\n', end + 7);
    if (nul < 0 || end < 0 || next < 0) failure('unrecognized Git index flags');
    if (Number.parseInt(debug.slice(end + 7, next), 16) & 0x60008000)
      failure('special Git index flags (intent-to-add, skip-worktree, assume-unchanged) require normalization before backup');
    offset = next + 1;
  }
  return git(cwd, ['ls-files', '--stage', '-z']).stdout;
}

function stamp(st) {
  return [st.dev, st.ino, st.size, st.mode, st.mtimeNs, st.ctimeNs].join('/');
}
function inventory(root) {
  const entries = [];
  function visit(dir, prefix) {
    const names = readdirSync(dir, { encoding: 'buffer' }).map(b => decoder.decode(b)).sort();
    for (const name of names) {
      if (!prefix && name === '.git') continue;
      const path = safeRelative(prefix + name), src = join(dir, name);
      const st = lstatSync(src, { bigint: true });
      const type = st.isDirectory() ? 'directory' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : null;
      if (!type) failure('special file in checkout: ' + path);
      const entry = { path, type, mode: Number(st.mode & 0o777n), stamp: stamp(st) };
      if (type === 'link') entry.target = readlinkSync(src, { encoding: 'buffer' }).toString('base64');
      entries.push(entry);
      if (type === 'directory') visit(src, path + '/');
    }
  }
  visit(root, '');
  return entries;
}
function copyRegular(from, to, sourceStamp) {
  const src = openSync(from, noFollow);
  try {
    const st = fstatSync(src, { bigint: true });
    if (!st.isFile() || (sourceStamp && stamp(st) !== sourceStamp)) changed();
    const dst = openSync(to, 'wx', 0o600);
    try {
      let count;
      while ((count = readSync(src, copyBuffer, 0, copyBuffer.length)) > 0) {
        let written = 0;
        while (written < count) written += writeSync(dst, copyBuffer, written, count - written);
      }
    } finally { closeSync(dst); }
    if (stamp(st) !== stamp(fstatSync(src, { bigint: true }))) changed();
  } finally { closeSync(src); }
}

function savePack(root, path, oids) {
  const partial = git(root, ['config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$'], { exits: [0, 1] });
  if (partial.status === 0) {
    // Require a self-contained offline pack even if the source allows fetching missing objects on demand.
    const sink = openSync('/dev/null', 'w');
    try { git(root, ['rev-list', '--objects', '--missing=error', '--stdin'], { input: [...oids].join('\n') + '\n', writeFd: sink }); }
    finally { closeSync(sink); }
  }
  const fd = openSync(path, 'wx', 0o600);
  try { git(root, ['pack-objects', '--stdout', '--revs'], { input: [...oids].join('\n') + '\n', writeFd: fd }); }
  finally { closeSync(fd); }
}
const indexDigest = bytes => createHash('sha256').update(bytes).digest('hex');
function inventoryDigest(files) {
  const hash = createHash('sha256');
  for (const entry of files) hash.update(JSON.stringify(entry)).update('\0');
  return hash.digest('hex');
}

// archiveDir must be a new, empty directory reserved by the caller, outside sourceDataDir.
export function captureWorktrees(tasks, sourceDataDir, archiveDir) {
  const archive = realpathSync(directory(archiveDir)), source = realpathSync(directory(sourceDataDir));
  if (inside(source, archive) || readdirSync(archive).length) failure('expected an empty, separate archive directory');
  const records = [], checks = [];
  for (const task of retained(tasks)) {
    checkTask(task);
    const parent = join(source, 'worktrees'), path = join(parent, task.id);
    if (task.worktreePath !== path) failure('worktree path outside the source data directory for ' + task.id);
    if (exists(parent)) directory(parent);
    const present = !!exists(path);
    if (present) directory(path);
    const refs = refState(task, present);
    const record = { id: task.id, state: present ? 'captured' : 'missing', ...refs };
    const check = { task, present, refs };
    if (refs.objectFormat) {
      const dest = fresh(join(archive, task.id));
      const objects = new Set([task.baseCommit, refs.head, refs.branchHead].filter(Boolean));
      if (present) {
        const index = indexState(path);
        check.index = indexDigest(index);
        for (const oid of checkIndex(index, refs.objectFormat)) objects.add(oid);
        writeFileSync(join(dest, 'index.entries'), index, { flag: 'wx', mode: 0o600 });
        const files = inventory(path);
        check.files = inventoryDigest(files);
        const payload = fresh(join(dest, 'files'));
        for (const [i, entry] of files.entries()) {
          if (entry.type === 'file') copyRegular(join(path, entry.path), join(payload, String(i)), entry.stamp);
        }
        const manifest = files.map(({ stamp: _stamp, ...item }) => item);
        writeFileSync(join(dest, 'files.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
      }
      savePack(task.repoRoot, join(dest, 'history.pack'), objects);
    }
    records.push(record);
    checks.push(check);
  }
  // All initial observations precede this pass, so even independent tasks share one snapshot interval.
  for (const { task, present, refs, index, files } of checks) {
    const path = task.worktreePath;
    if (exists(dirname(path))) directory(dirname(path));
    if (!!exists(path) !== present) changed();
    if (present) {
      directory(path);
      if (indexDigest(indexState(path)) !== index || inventoryDigest(inventory(path)) !== files) changed();
    }
    if (JSON.stringify(refState(task, present)) !== JSON.stringify(refs)) changed();
  }
  return records;
}

function restoreFiles(from, checkout) {
  const files = JSON.parse(readFileSync(plainFile(join(from, 'files.json')), 'utf8'));
  if (!Array.isArray(files)) failure('invalid checkout file list');
  const payload = directory(join(from, 'files'));
  const dirs = new Map([['.', 0o700]]);
  for (const [i, entry] of files.entries()) {
    const path = safeRelative(entry?.path), dest = join(checkout, path);
    if (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777 || !dirs.has(dirname(path)))
      failure('invalid checkout mode or parent for ' + path);
    // Exact and case-folding collisions both fail. In particular, no saved symlink is ever a parent.
    if (exists(dest)) failure('colliding checkout path ' + path);
    if (entry.type === 'directory') { fresh(dest); dirs.set(path, entry.mode); }
    else if (entry.type === 'file') {
      copyRegular(plainFile(join(payload, String(i))), dest);
      chmodSync(dest, entry.mode);
    } else if (entry.type === 'link' && typeof entry.target === 'string') {
      const target = Buffer.from(entry.target, 'base64');
      if (!target.length || target.includes(0) || target.toString('base64') !== entry.target)
        failure('invalid symbolic link ' + path);
      symlinkSync(target, dest);
    } else failure('unsupported checkout entry ' + path);
  }
  dirs.delete('.');
  for (const [path, mode] of [...dirs].reverse()) chmodSync(join(checkout, path), mode);
}

function importPack(repo, path) {
  const fd = openSync(plainFile(path), noFollow);
  try { git(repo, ['index-pack', '--strict', '--stdin'], { readFd: fd }); }
  finally { closeSync(fd); }
}
function validateRecord(record, task) {
  const { state, objectFormat, head, branchHead, detached } = record;
  if (!['missing', 'captured'].includes(state)) failure('invalid worktree snapshot state');
  if (record.shallow !== undefined && (!Array.isArray(record.shallow) || !objectFormat ||
      record.shallow.some(oid => !objectId(oid, objectFormat)))) failure('invalid shallow Git metadata');
  if (state === 'missing' && objectFormat === undefined && head === undefined && branchHead === undefined && detached === undefined) return;
  if (!['sha1', 'sha256'].includes(objectFormat) || !objectId(task.baseCommit, objectFormat) ||
      (branchHead !== null && !objectId(branchHead, objectFormat)) ||
      (state === 'captured' && (!objectId(head, objectFormat) || typeof detached !== 'boolean' || (!detached && head !== branchHead))) ||
      (state === 'missing' && (!branchHead || head !== undefined || detached !== undefined)))
    failure('invalid snapshot Git references for ' + task.id);
}

function checkPrivateCwd(root, subdir) {
  let path = root;
  for (const component of subdir.split('/').filter(Boolean)) {
    path = join(path, component);
    const stat = exists(path);
    if (!stat) return; // A task may already have deleted its working directory.
    if (!stat.isDirectory()) failure('task working directory crosses a non-directory or symbolic link: ' + subdir);
  }
}

// Source project paths in task bodies are retained only as provenance. Restore reads no original Git repository.
export function restoreWorktrees(tasks, metadata, archiveDir, stageDataDir, finalDataDir) {
  const archive = realpathSync(directory(archiveDir)), stage = realpathSync(directory(stageDataDir));
  const kept = retained(tasks);
  if (!Array.isArray(metadata) || metadata.length !== kept.length || !isAbsolute(finalDataDir) ||
      inside(archive, stage) || inside(stage, archive)) failure('invalid worktree restore layout');
  const expected = metadata.filter(record => record?.objectFormat).map(record => record.id);
  if (!isDeepStrictEqual(readdirSync(archive).sort(), expected.sort())) failure('unexpected or missing worktree archive payload');
  const records = new Map(metadata.map(record => [record?.id, record]));
  const overrides = new Map();
  if (!kept.length) return overrides;
  const repos = fresh(join(stage, 'recovery-repos')), trees = fresh(join(stage, 'worktrees'));
  for (const task of kept) {
    checkTask(task);
    const record = records.get(task.id);
    if (!record || overrides.has(task.id)) failure('missing or repeated worktree snapshot for ' + task.id);
    validateRecord(record, task);
    const repo = join(repos, task.id), checkout = join(trees, task.id);
    const finalRepo = join(finalDataDir, 'recovery-repos', task.id), finalTree = join(finalDataDir, 'worktrees', task.id);
    if (record.objectFormat) {
      const from = directory(join(archive, task.id));
      fresh(repo);
      git(repo, ['init', '-q', '--template=', '--initial-branch=recovery-base', '--object-format=' + record.objectFormat]);
      if (record.shallow?.length) writeFileSync(join(repo, '.git', 'shallow'), record.shallow.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
      importPack(repo, join(from, 'history.pack'));
      git(repo, ['reset', '--hard', task.baseCommit]);
      checkPrivateCwd(repo, task.worktreeSubdir);
      if (record.branchHead) git(repo, ['update-ref', 'refs/heads/' + task.worktreeBranch, record.branchHead]);
      if (record.state === 'captured') {
        // Git 2.48+ stores both worktree pointers relative to each other. Older Git needs an absolute back-link.
        git(repo, ['-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '--no-checkout',
          ...(record.detached ? ['--detach'] : []), '--', checkout, record.detached ? record.head : task.worktreeBranch]);
        const index = readFileSync(plainFile(join(from, 'index.entries')));
        checkIndex(index, record.objectFormat);
        git(checkout, ['read-tree', '--empty']);
        git(checkout, ['update-index', '-z', '--index-info'], { input: index });
        if (!git(checkout, ['ls-files', '--stage', '-z']).stdout.equals(index)) failure('restored Git index differs');
        git(checkout, ['write-tree']); // Validate that every staged blob exists in the private repository.
        restoreFiles(from, checkout);
        checkPrivateCwd(checkout, task.worktreeSubdir);
        const admin = gitText(checkout, ['rev-parse', '--absolute-git-dir']);
        if (dirname(admin) !== join(repo, '.git', 'worktrees')) failure('unexpected private Git administration path');
        if (isAbsolute(readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd())) {
          writeFileSync(join(checkout, '.git'), 'gitdir: ' + relative(checkout, admin) + '\n');
          writeFileSync(join(admin, 'gitdir'), join(finalTree, '.git') + '\n');
        }
      }
    }
    overrides.set(task.id, {
      repoRoot: finalRepo, worktreePath: finalTree, cwd: join(finalRepo, task.worktreeSubdir),
      executionCwd: join(finalTree, task.worktreeSubdir),
      recoveryWorktree: { originalRepoRoot: task.recoveryWorktree?.originalRepoRoot ?? task.repoRoot,
        originalCwd: task.recoveryWorktree?.originalCwd ?? task.cwd,
        originalWorktreePath: task.recoveryWorktree?.originalWorktreePath ?? task.worktreePath, state: record.state },
    });
  }
  return overrides;
}
