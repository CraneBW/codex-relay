import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { distStatus, fingerprint } from '../scripts/dist-status.mjs';
import { copyRelease, environment, put, seal } from './release-fixture.mjs';

const receiptName = '.codex-relay-installed.json';
const launcher = 'scripts/run-node.sh';
function fixture(t) {
  const dir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'relay-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'release'), config = join(dir, 'config');
  const installed = join(config, 'plugins', 'codex-relay'), configFile = join(config, 'config.json');
  copyRelease(source);
  const env = environment(dir);
  const payload = ['plugin.json', 'mcp_config.json', 'hooks.json', 'rules/AGENTS.md', 'skills/codex-playbook/SKILL.md',
    'sidecars/events/worker.mjs', 'src/example.mjs', 'dist/server.cjs', 'dist/board.html',
    'dist/THIRD-PARTY-NOTICES.txt', 'package.json', 'package-lock.json', 'README.md', 'docs/demo/01-cover.png', 'tests/regress.py'];
  put(source, 'src/example.mjs', 'export const example = 1;');
  put(source, 'tests/regress.py', 'test file');
  const sourceTime = new Date('2025-01-01T00:00:00Z'), distTime = new Date('2025-01-02T00:00:00Z');
  for (const name of payload) {
    const stamp = name.startsWith('dist/') ? distTime : sourceTime;
    utimesSync(join(source, name), stamp, stamp);
  }
  seal(source);
  const run = ({ flags = [], preload = [], env: overrides = {} } = {}) => spawnSync(process.execPath,
    [...preload, join(source, 'scripts', 'install.mjs'), '--config-dir', config, ...flags],
    { cwd: dir, encoding: 'utf8', timeout: 5000, env: { ...env, ...overrides } });
  const install = options => {
    const result = run(options);
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    return result;
  };
  const contents = file => readFileSync(file, 'utf8');
  const receipt = () => JSON.parse(contents(join(installed, receiptName)));
  const addLegacy = name => {
    put(installed, name, name);
    const previous = receipt();
    previous[name] = createHash('sha256').update(name).digest('hex');
    put(installed, receiptName, JSON.stringify(previous));
  };
  return { dir, env, source, config, configFile, installed, put, run, install, contents, receipt, payload, addLegacy };
}

test('first install includes runtime and documentation, and reinstall preserves existing config and files', t => {
  const f = fixture(t);
  f.install();
  assert.deepEqual(JSON.parse(f.contents(f.configFile)), { sidecars: { 'codex-relay/events': { enabled: true } } });
  for (const name of f.payload.filter(name => !name.startsWith('tests/'))) {
    const sourceHash = fingerprint(join(f.source, name));
    assert.equal(fingerprint(join(f.installed, name)), sourceHash);
    assert.equal(f.receipt()[name], sourceHash);
  }
  assert.equal(existsSync(join(f.installed, 'tests')), false);
  assert.deepEqual(distStatus(f.installed), { missing: [], changed: [] });
  const installedLauncher = join(f.installed, launcher);
  // A private checkout can be 0700. Preserve its permissions and require the
  // owner's executable bit regardless of the umask used during extraction.
  assert.equal(statSync(installedLauncher).mode & 0o777,statSync(join(f.source,launcher)).mode & 0o777);
  assert.ok(statSync(installedLauncher).mode & 0o100);
  const launch = spawnSync(installedLauncher, ['--version'], { encoding: 'utf8', timeout: 5000, env: f.env });
  assert.equal(launch.status, 0, launch.error?.message || launch.stderr);
  assert.equal(launch.stdout.trim(), process.version);
  const watched = [f.configFile, join(f.installed, 'dist/server.cjs'), join(f.installed, 'README.md'), installedLauncher];
  const metadata = () => watched.map(file => [statSync(file).ino, statSync(file).mtimeMs]);
  const before = metadata(), receipt = f.receipt();
  f.install();
  assert.deepEqual(metadata(), before);
  assert.deepEqual(f.receipt(), receipt);
  assert.deepEqual(readdirSync(f.config).sort(), ['config.json', 'plugins']);
});

test('upgrade removes unchanged files tracked by older releases and prunes empty directories', t => {
  const f = fixture(t);
  f.install();
  f.addLegacy('tests/regress.py');
  f.addLegacy('rules/legacy/nested/old.md');
  f.addLegacy('rules/shared/old.md');
  f.addLegacy('rules/interrupted/nested/missing.md');
  rmSync(join(f.installed, 'rules/interrupted/nested/missing.md'));
  f.put(f.installed, 'rules/shared/user.md', 'user');
  f.put(f.source, 'README.md', 'upgraded');
  seal(f.source);
  const installedLauncher = join(f.installed, launcher);
  chmodSync(installedLauncher, 0o644);
  chmodSync(join(f.source,launcher), 0o700);
  f.install();
  for (const path of ['tests', 'rules/legacy', 'rules/shared/old.md', 'rules/interrupted'])
    assert.equal(existsSync(join(f.installed, path)), false, path);
  assert.equal(f.contents(join(f.installed, 'rules/shared/user.md')), 'user');
  assert.equal(f.contents(join(f.installed, 'README.md')), 'upgraded');
  assert.equal(statSync(installedLauncher).mode & 0o777, 0o700);
  assert.equal(Object.hasOwn(f.receipt(), 'tests/regress.py'), false);
  const incomplete = f.run({ flags: ['--rollback'] });
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /旧版备份不完整.*rules\/interrupted\/nested\/missing\.md/);
  assert.equal(f.contents(join(f.installed, 'README.md')), 'upgraded');
  f.install();
});

test('local edits to retained and removed files both stop the upgrade before writes', t => {
  const f = fixture(t);
  f.install();
  f.addLegacy('tests/keep.py');
  const receipt = f.receipt();
  const oldReadme = f.contents(join(f.installed, 'README.md'));
  f.put(f.source, 'README.md', 'upgraded');
  seal(f.source);
  f.put(f.installed, 'tests/keep.py', 'local test');
  let result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /本地修改.*tests\/keep\.py/);
  assert.equal(f.contents(join(f.installed, 'tests/keep.py')), 'local test');
  f.put(f.installed, 'tests/keep.py', 'tests/keep.py');
  f.put(f.installed, 'rules/AGENTS.md', 'local rules');
  result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /本地修改.*rules\/AGENTS\.md/);
  assert.equal(f.contents(join(f.installed, 'rules/AGENTS.md')), 'local rules');
  assert.equal(f.contents(join(f.installed, 'README.md')), oldReadme);
  assert.equal(f.contents(join(f.installed, 'tests/keep.py')), 'tests/keep.py');
  assert.deepEqual(f.receipt(), receipt);
});

test('install accepts checkout timestamps and skips Finder metadata', t => {
  const f = fixture(t);
  const checkedOut = new Date('2025-01-03T00:00:00Z');
  utimesSync(join(f.source, 'src/example.mjs'), checkedOut, checkedOut);
  f.put(f.source, 'src/.DS_Store', 'Finder metadata');
  f.put(f.source, 'src/._example.mjs', 'AppleDouble metadata');
  f.install();
  assert.equal(existsSync(join(f.installed, 'src/.DS_Store')), false);
  assert.equal(existsSync(join(f.installed, 'src/._example.mjs')), false);
  assert.deepEqual(distStatus(f.installed), { missing: [], changed: [] });
});

test('edited build inputs or outputs require an explicit bypass and missing outputs stop installation', t => {
  const f = fixture(t);
  const input = join(f.source, 'src/example.mjs');
  const { atime, mtime } = statSync(input);
  writeFileSync(input, 'changed source');
  utimesSync(input, atime, mtime);
  f.put(f.source, 'dist/board.html', 'changed output');
  const denied = f.run();
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /构建清单/);
  for (const name of ['src/example.mjs', 'dist/board.html', 'npm run build']) assert.ok(denied.stderr.includes(name), name);
  assert.equal(existsSync(f.config), false);
  f.install({ flags: ['--allow-stale-dist'] });
  rmSync(join(f.source, 'dist/server.cjs'));
  const missing = f.run({ flags: ['--allow-stale-dist'] });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /缺少 dist\/server\.cjs/);
});

test('existing config is backed up verbatim and merged without losing unrelated fields', t => {
  const f = fixture(t);
  const original = '{ "theme": "dark", "sidecars": { "mine": { "enabled": false }, "codex-relay/events": {"other": 1} } }\n';
  f.put(f.config, 'config.json', original);
  f.install();
  const backups = readdirSync(f.config).filter(name => name.startsWith('config.before-codex-relay-'));
  assert.equal(backups.length, 1);
  assert.equal(f.contents(join(f.config, backups[0])), original);
  assert.deepEqual(JSON.parse(f.contents(f.configFile)), {
    theme: 'dark', sidecars: { mine: { enabled: false }, 'codex-relay/events': { other: 1, enabled: true } },
  });
});

test('a concurrent host config update is preserved and retry merges it', t => {
  const f = fixture(t);
  f.put(f.config, 'config.json', '{"theme":"dark"}\n');
  const updated = '{"theme":"light","concurrent":true}\n';
  // Interleave the host write after the installer has prepared its temporary config file.
  const hook = f.put(f.dir, 'race.mjs', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename, dirname } from 'node:path';
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...args) => {
      write(path, ...args);
      if (dirname(path) === dirname(process.env.TEST_CONFIG_FILE) && /^\\.codex-relay-.*\\.tmp$/.test(basename(path)))
        write(process.env.TEST_CONFIG_FILE, process.env.TEST_CONFIG_UPDATE);
    };
    syncBuiltinESMExports();
  `);
  const denied = f.run({ preload: ['--import', hook], env: { TEST_CONFIG_FILE: f.configFile, TEST_CONFIG_UPDATE: updated } });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /刚更新了配置.*重新运行/);
  assert.equal(f.contents(f.configFile), updated);
  assert.deepEqual(readdirSync(f.config).sort(), ['config.json', 'plugins']);
  f.install();
  const backup = readdirSync(f.config).find(name => name.startsWith('config.before-codex-relay-'));
  assert.equal(f.contents(join(f.config, backup)), updated);
  assert.equal(JSON.parse(f.contents(f.configFile)).concurrent, true);
});

test('doctor reads the worker database and confirms its lock survives garbage collection', async t => {
  const f = fixture(t);
  const runtime = join(f.dir, 'runtime');
  const env = { ...f.env, CODEX_RELAY_DATA:runtime, CODEX_RELAY_SOCKET_DIR:runtime,
    CODEX_RELAY_CODEX:process.execPath, CODEX_RELAY_AGENTAPI:process.execPath };
  const preload = f.put(f.dir, 'gc.mjs', `
    import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const dir = process.env.CODEX_RELAY_SOCKET_DIR;
    const timer = setInterval(() => {
      if (!existsSync(join(dir, 'events.sock'))) return;
      clearInterval(timer);
      globalThis.gc();
      writeFileSync(join(dir, 'collected'), '');
    }, 10);
    timer.unref();
  `);
  const worker = spawn(process.execPath, ['--expose-gc', '--disable-warning=ExperimentalWarning',
    '--import', preload, join(f.source, 'sidecars/events/worker.mjs')],
    { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = once(worker, 'exit');
  let stderr = '';
  worker.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const collected = join(runtime, 'collected');
    for (let n = 0; n < 100 && !existsSync(collected) && worker.exitCode === null; n++) await delay(10);
    assert.ok(existsSync(collected), stderr);
    const probe = (probeEnv = env) => spawnSync(process.execPath,
      ['--disable-warning=ExperimentalWarning', join(f.source, 'scripts/doctor.mjs')],
      { env:probeEnv, encoding:'utf8', timeout:5000 });
    const active = probe();
    assert.equal(active.status, 0, active.stdout || active.stderr);
    assert.match(active.stdout, /\[OK\] 套接字 .*可连接/);
    assert.match(active.stdout, /\[OK\] 后台锁 .*已占用/);
    assert.match(active.stdout, /\[OK\] SQLite .*9 张表.*adoption_choices=0，conversation_adoptions=0，discussion_messages=0，notices=0，peer_messages=0，task_diffs=0，task_file_pages=0，task_outputs=0，tasks=0/);
    worker.kill();
    assert.deepEqual(await exited, [0, null]);
    const stopped = probe();
    assert.equal(stopped.status, 0, stopped.stdout || stopped.stderr);
    assert.match(stopped.stdout, /\[WARN\] 套接字 .*尚未创建/);
    assert.match(stopped.stdout, /\[OK\] 后台锁 .*空闲/);

    const shellEnv = { ...env, PATH:f.dir };
    delete shellEnv.CODEX_RELAY_AGENTAPI;
    delete shellEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    const outsideHost = probe(shellEnv);
    assert.equal(outsideHost.status, 0, outsideHost.stdout || outsideHost.stderr);
    assert.match(outsideHost.stdout, /\[WARN\] agentapi .*Antigravity/);
    for (const required of [{ CODEX_RELAY_AGENTAPI:join(f.dir, 'missing-agentapi') },
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR:runtime }]) {
      const missing = probe({ ...shellEnv, ...required });
      assert.equal(missing.status, 1, missing.stdout || missing.stderr);
      assert.match(missing.stdout, /\[FAIL\] agentapi .*ENOENT/);
    }
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await exited;
  }
});
