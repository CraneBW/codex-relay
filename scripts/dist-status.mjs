import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { payload as geminiSources } from './gemini-payload.mjs';

const outputs = ['dist/entry.cjs', 'dist/server.cjs', 'dist/dsh.mjs', 'dist/dsh-client.js', 'dist/desktop-notice.cjs', 'dist/board.html', 'dist/THIRD-PARTY-NOTICES.txt'];
const buildManifest = 'dist/build-manifest.json';
export const runtimeManifest = 'dist/runtime-manifest.json';
export const provenanceName = 'release-provenance.json';
const trees = ['rules', 'skills', 'sidecars', 'src', 'scripts', 'docs/demo'];
const topFiles = ['plugin.json', 'cordis.patch.yml', 'mcp_config.json', 'hooks.json', 'package.json', 'package-lock.json', 'README.md', 'docs/release.md'];
const extraFiles = new Set(['docs/board-performance.md', 'docs/relay-incidents.md', 'docs/relay-efficiency.md',
  'docs/gemini-web.md', 'docs/resilience.md', 'docs/entrypoints.md',
  ...geminiSources.map(name => 'integrations/gemini/' + name)]);
export const unbundledEntries = ['sidecars/events/host.mjs', 'sidecars/events/worker.mjs', 'scripts/context.mjs', 'scripts/handoff.mjs',
  'scripts/file-lists.mjs', 'scripts/managed-worker.mjs', 'scripts/service-runtime.mjs',
  'scripts/doctor.mjs', 'scripts/recovery.mjs', 'scripts/install.mjs', 'scripts/check-dist.mjs', 'scripts/package.mjs'];
const required = [...topFiles, ...outputs, ...unbundledEntries, buildManifest, 'rules/AGENTS.md',
  'skills/codex-playbook/SKILL.md', 'sidecars/events/sidecar.json', 'scripts/run-node.sh',
  'scripts/build.mjs', 'scripts/dist-status.mjs', 'scripts/install-transaction.mjs',
  'scripts/release-archive.py', 'src/discussion-review.md', 'src/target-runner.cjs'];
const earlierRequired = required.filter(name => !['sidecars/events/host.mjs','scripts/managed-worker.mjs',
  'scripts/file-lists.mjs','scripts/service-runtime.mjs','dist/entry.cjs'].includes(name));
const json = (root, name) => JSON.parse(readFileSync(join(root, name), 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const fingerprint = file => digest(readFileSync(file));
const excluded = name => name === '__pycache__' || name === '.DS_Store' || name.startsWith('._');
const sorted = paths => [...new Set(paths)].sort();

function validPath(name) {
  return typeof name === 'string' && !name.includes('\\') && !name.includes('\0') &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && !excluded(part)) &&
    (topFiles.includes(name) || extraFiles.has(name) || name === 'README.en.md' || outputs.includes(name) ||
      name === buildManifest || trees.some(tree => name.startsWith(tree + '/')));
}

// Walk only plain files and directories. A symlink anywhere in a manifest path must never
// make packaging or installation copy bytes from outside the plugin.
function plainFile(root, name) {
  let path = root;
  const parts = name.split('/');
  for (let i = 0; i < parts.length; i++) {
    path = join(path, parts[i]);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw Error('安装包包含非普通文件 ' + name);
  }
  return true;
}

function walk(root, name) {
  const stat = lstatSync(join(root, name), { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isFile()) return [name];
  if (!stat.isDirectory()) throw Error('安装包包含非普通文件 ' + name);
  return readdirSync(join(root, name)).filter(n => !excluded(n)).flatMap(n => walk(root, name + '/' + n));
}

function sourceNames(root) {
  return sorted([...required, ...extraFiles, ...trees.flatMap(name => walk(root, name)),
    ...walk(root, 'README.en.md')]);
}

function hashes(root, names) {
  return Object.fromEntries(sorted(names).map(name => {
    if (!validPath(name)) throw Error('无效的发布文件路径 ' + name);
    if (!plainFile(root, name)) throw Error('安装包缺少 ' + name);
    return [name, fingerprint(join(root, name))];
  }));
}

export function buildInputHashes(root) {
  return hashes(root, ['package.json', 'package-lock.json', 'scripts/build.mjs', ...walk(root, 'src')]);
}

// The host launches these relative to different working directories. Resolve every
// declared target, including both nested PreToolUse hooks and the direct Stop command.
export function checkHostEntries(root, files, { requireStop = true } = {}) {
  const checkCommand = (spec, base, label) => {
    if (spec.command !== '/bin/sh' || !Array.isArray(spec.args) || spec.args.length < 2)
      throw Error(label + ' 的启动命令格式异常');
    for (const token of spec.args) {
      if (typeof token !== 'string' || !/^(?:\$\{PLUGIN_ROOT\}\/)?[\w./-]+$/.test(token) || token.startsWith('/'))
        throw Error(label + ' 的入口路径无效 · ' + token);
      const name = token.startsWith('${PLUGIN_ROOT}/') ? token.slice('${PLUGIN_ROOT}/'.length) : normalize(join(base, token));
      if (!Object.hasOwn(files, name)) throw Error(label + ' 引用了缺失的入口 ' + name);
    }
  };
  const mcp = json(root, 'mcp_config.json').mcpServers;
  if (!mcp?.relay) throw Error('mcp_config.json 缺少 relay 入口');
  for (const spec of Object.values(mcp)) checkCommand(spec, '.', 'mcp_config.json');
  for (const name of Object.keys(files).filter(name => name.startsWith('sidecars/') && name.endsWith('/sidecar.json')))
    checkCommand(json(root, name), dirname(name), name);
  const hooks = json(root, 'hooks.json');
  const relay = hooks['codex-relay-context'];
  for (const event of requireStop ? ['PreToolUse', 'Stop'] : ['PreToolUse'])
    if (!Array.isArray(relay?.[event]) || !relay[event].length) throw Error('hooks.json 缺少 ' + event + ' 入口');
  function checkHook(hook) {
    if (Array.isArray(hook.hooks) && hook.hooks.length) return hook.hooks.forEach(checkHook);
    if (hook.type !== 'command' || typeof hook.command !== 'string') throw Error('hooks.json 的命令格式异常');
    const [command, ...args] = hook.command.trim().split(/\s+/);
    checkCommand({ command, args }, '.', 'hooks.json');
  }
  for (const group of Object.values(hooks))
    for (const [event, entries] of Object.entries(group))
      if (event !== 'enabled') entries.forEach(checkHook);
}

function runtimeRecord(version, files) {
  const schemaVersion = 1;
  const buildId = digest(JSON.stringify({ schemaVersion, version, files }));
  return { schemaVersion, version, buildId, files };
}

const serialize = value => JSON.stringify(value, null, 2) + '\n';

function releaseVersion(root) {
  const { version } = json(root, 'package.json');
  if (typeof version !== 'string' || !version || json(root, 'plugin.json').version !== version)
    throw Error('plugin.json 与 package.json 版本不一致');
  const lock = json(root, 'package-lock.json');
  if (lock.version !== version || lock.packages?.['']?.version !== version)
    throw Error('package-lock.json 与 package.json 版本不一致');
  return version;
}

export function writeDistManifest(root, inputs) {
  writeFileSync(join(root, buildManifest), serialize({ ...inputs, ...hashes(root, outputs) }));
  const files = hashes(root, sourceNames(root));
  checkHostEntries(root, files);
  const version = releaseVersion(root);
  writeFileSync(join(root, runtimeManifest), serialize(runtimeRecord(version, files)));
}

function inspect(root, previousInstall = false) {
  // A verified 0.4.x receipt predates managed workers and adapter distribution.
  // Require all its own hashes and declared entry points, without imposing
  // 0.5.x additions on the previous generation during rollback.
  const installed = existsSync(join(root, '.codex-relay-installed.json'));
  const earlier = previousInstall && installed && plainFile(root,'package.json') &&
    /^0\.4\.\d+$/.test(json(root,'package.json').version);
  const priorEntry = earlier || previousInstall && installed && plainFile(root,'package.json') &&
    /^0\.5\.\d+$/.test(json(root,'package.json').version);
  const generationFiles = names => priorEntry ? names.filter(name => !['dist/entry.cjs','docs/entrypoints.md'].includes(name)) : names;
  const mandatory = earlier ? earlierRequired : generationFiles([...required, ...extraFiles]);
  const missing = [...mandatory, runtimeManifest].filter(name => !plainFile(root, name));
  if (missing.length) return { missing, changed: [] };
  const recorded = json(root, runtimeManifest);
  const version = releaseVersion(root);
  if (recorded.schemaVersion !== 1 || !recorded.files || Array.isArray(recorded.files) ||
      typeof recorded.files !== 'object' || recorded.version !== version)
    throw Error(runtimeManifest + ' 的构建信息无效');
  let provenance;
  if (Object.hasOwn(recorded, 'provenanceSha256')) {
    if (!plainFile(root, provenanceName)) return { missing: [provenanceName], changed: [] };
    if (recorded.provenanceSha256 !== fingerprint(join(root, provenanceName)))
      throw Error(provenanceName + ' 的校验和不符');
    provenance = json(root, provenanceName);
    if (provenance.version !== version || provenance.buildId !== recorded.buildId ||
        (provenance.commit !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(provenance.commit)))
      throw Error(provenanceName + ' 与构建清单不一致');
  }
  const names = Object.keys(recorded.files);
  if (names.some(name => !validPath(name))) throw Error(runtimeManifest + ' 包含无效路径');
  const sealed = Object.fromEntries(sorted(names).map(name => [name, recorded.files[name]]));
  if (runtimeRecord(version, sealed).buildId !== recorded.buildId) throw Error(runtimeManifest + ' 的 buildId 不符');
  // Installed trees may also contain a user's untracked files. Only the receipt's
  // managed release should be verified, included in the build ID or rolled back.
  const expected = installed ? sorted([...mandatory, ...names]) : sorted([...sourceNames(root), ...names]);
  for (const name of expected) if (!plainFile(root, name)) missing.push(name);
  if (missing.length) return { missing, changed: [] };
  const files = hashes(root, expected);
  checkHostEntries(root, files);

  const build = json(root, buildManifest);
  const buildFiles = sorted(['package.json', 'package-lock.json', 'scripts/build.mjs', ...generationFiles(outputs),
    ...expected.filter(name => name.startsWith('src/'))]);
  const changed = sorted([...expected.filter(name => sealed[name] !== files[name]),
    ...buildFiles.filter(name => build[name] !== files[name]),
    ...Object.keys(build).filter(name => !buildFiles.includes(name))]);
  return { missing, changed, files, buildFiles, version, provenance };
}

export function distStatus(root) {
  const { missing, changed } = inspect(root);
  return { missing, changed };
}

// A release archive carries its commit outside committed dist/ to avoid a
// self-referential Git hash. Local dirty and standalone builds keep a null commit.
function checkoutCommit(root, names) {
  if (!existsSync(join(root, '.git'))) return null;
  const git = args => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  const status = git(['status', '--porcelain', '--untracked-files=all']);
  if (status.status !== 0 || status.stdout.trim()) return null;
  // Ignored files can be staged into a release by the manifest builder too.
  // Only claim Git provenance when the checkout tracks every packaged file.
  const tracked = git(['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', ...names]);
  if (tracked.status !== 0) return null;
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}']);
  return head.status === 0 ? head.stdout.trim() : null;
}

export function verifiedPayload(root, { allowStale = false, previousInstall = false } = {}) {
  const { missing, changed, files, buildFiles, version, provenance } = inspect(root, previousInstall);
  if (missing.length) throw Error('安装包缺少 ' + missing.join('、') + '。请先运行 npm run build。');
  if (changed.length && (!allowStale || changed.some(name => !buildFiles.includes(name))))
    throw Error('构建清单与当前文件不符（' + changed.join('、') + '）。请先运行 npm run build。');
  const manifest = runtimeRecord(version, files);
  const manifestText = changed.length ? serialize(manifest) : readFileSync(join(root, runtimeManifest), 'utf8');
  const managed = { ...files, [runtimeManifest]: digest(manifestText) };
  let commit = null;
  if (!changed.length) {
    commit = provenance ? provenance.commit : checkoutCommit(root, Object.keys(managed));
    if (provenance) managed[provenanceName] = fingerprint(join(root, provenanceName));
  }
  return { files: managed, version, buildId: manifest.buildId, commit, manifestText };
}
