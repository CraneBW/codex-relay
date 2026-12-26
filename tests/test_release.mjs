import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fingerprint } from '../scripts/dist-status.mjs';
import { environment, json, put, repo, seal, success } from './release-fixture.mjs';

const temp = prefix => mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), prefix));
const receipt = '.codex-relay-installed.json';
const manifest = 'dist/runtime-manifest.json';
const previousRelease = json(join(repo, '.github/previous-release.json'));
const previousArchive = process.env.CODEX_RELAY_PREVIOUS_ARCHIVE;
const origin = '11111111-2222-4333-8444-555555555555';
let work, archive;
before(() => {
  if (previousArchive) assert.equal(fingerprint(previousArchive), previousRelease.sha256);
  work = temp('relay-release-');
  archive = process.env.CODEX_RELAY_CANDIDATE_ARCHIVE;
  if (!archive) {
    const version = json(join(repo, 'package.json')).version;
    success(spawnSync(process.execPath, [join(repo, 'scripts/package.mjs'), '--out', work, '--tag', 'v' + version],
      { env: environment(work), encoding: 'utf8', timeout: 30000 }));
    archive = join(work, `codex-relay-v${version}.tar.gz`);
  }
});
after(() => { if (work) rmSync(work, { recursive: true, force: true }); });

function extract(file, dir) {
  mkdirSync(dir);
  success(spawnSync('tar', ['-xzf', file, '-C', dir], { encoding: 'utf8' }));
  return join(dir, 'codex-relay');
}

function fixture(t) {
  const dir = temp('relay-up-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = environment(dir);
  const config = join(dir, 'config');
  const installed = join(config, 'plugins/codex-relay');
  const source = extract(archive, join(dir, 'candidate'));
  const install = (root = source, flags = [], { preload = [], extraEnv = {} } = {}) =>
    spawnSync(process.execPath, [...preload, join(root, 'scripts/install.mjs'), '--config-dir', config, ...flags],
      { cwd: dir, encoding: 'utf8', timeout: 12000, env: { ...env, ...extraEnv } });
  return { dir, config, installed, env, source, install };
}

function checkReceipt(root, source) {
  const files = json(join(root, receipt));
  for (const [name, expected] of Object.entries(files)) {
    assert.equal(fingerprint(join(root, name)), expected, 'installed ' + name);
    assert.equal(fingerprint(join(source, name)), expected, 'archive ' + name);
  }
  for (const name of Object.keys(json(join(source, manifest)).files)) assert.ok(Object.hasOwn(files, name), name);
  assert.equal(fingerprint(join(root, manifest)), fingerprint(join(source, manifest)));
}

function checkHooks(root, env) {
  const { PreToolUse, Stop } = json(join(root, 'hooks.json'))['codex-relay-context'];
  const roots = [env.HOME];
  const replyRoute = env.CODEX_RELAY_REPLY_ROUTE;
  const key = readFileSync(join(env.CODEX_RELAY_SOCKET_DIR, 'context.key'));
  const hostProof = createHmac('sha256', key).update(JSON.stringify([origin, roots, 'reply-route', replyRoute])).digest('hex');
  const signedContext = { origin, roots, replyRoute, hostProof };
  const invoke = (command, event, encode = JSON.stringify) => JSON.parse(success(spawnSync('/bin/sh', ['-c', command], {
    cwd: root, env, encoding: 'utf8', input: encode({ conversationId: origin, workspacePaths: roots, ...event }),
    timeout: 4000,
  })));
  const invokePreTool = (name, args, encode) => {
    const entry = PreToolUse.find(group => new RegExp(group.matcher).test(name));
    assert.ok(entry, 'registered PreToolUse matcher for ' + name);
    return invoke(entry.hooks[0].command, { toolCall: { name, args } }, encode);
  };
  const direct = invokePreTool('mcp_codex_relay_relay_inspect', {});
  assert.deepEqual(direct, { decision: 'allow', overwrite: signedContext });
  const args = { requestKey: 'release-dispatch', title: 'Packaged dispatch', goal: 'HOLD release test',
    mode: 'read', cwd: env.HOME, origin: 'overwritten' };
  const brokerArgs = {
    ServerName: 'codex-relay_relay', ToolName: 'relay_dispatch', Arguments: JSON.stringify(args),
  };
  const lazy = invokePreTool('call_mcp_tool', brokerArgs);
  assert.equal(lazy.decision, 'allow');
  assert.deepEqual(JSON.parse(lazy.overwrite.Arguments), { ...args, ...signedContext });
  assert.deepEqual(invokePreTool('call_mcp_tool', brokerArgs, event =>
    JSON.stringify(event, null, 2).replace('codex-relay_relay', '\\u0063odex-relay_relay')), lazy);
  assert.deepEqual(invokePreTool('call_mcp_tool', {
    ...brokerArgs, ServerName: '"co\\u0064ex-relay_relay"',
  }), lazy);
  assert.deepEqual(invokePreTool('call_mcp_tool', { ...brokerArgs, ServerName:'other_relay' }), { decision:'allow' });
  assert.deepEqual(invoke(Stop[0].command, { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true, executionNum: 0 }), { decision: 'stop' });
  return {
    dispatch: JSON.parse(lazy.overwrite.Arguments),
    cancel(id) {
      const args = { id, action: 'cancel' };
      const hook = invokePreTool('relay_control', args);
      assert.equal(hook.decision, 'allow');
      return { ...args, ...hook.overwrite };
    },
  };
}

async function withMcp(root, env, exercise) {
  const entry = json(join(root, 'mcp_config.json')).mcpServers.relay;
  const child = spawn(entry.command, entry.args.map(arg => arg.replaceAll('${PLUGIN_ROOT}', root)), {
    cwd: root, env: { ...env, ...entry.env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  const replies = createInterface({ input: child.stdout });
  let sequence = 0;
  const call = async (method, params) => {
    const id = ++sequence;
    const reply = once(replies, 'line', { signal: AbortSignal.timeout(8000) });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const [line] = await reply;
    const response = JSON.parse(line);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined, response.error?.message);
    return response.result;
  };
  try {
    const info = await call('initialize', { protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'release-smoke', version: '1' } });
    assert.equal(info.serverInfo.version, json(join(root, 'plugin.json')).version);
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await exercise(call);
  } finally {
    replies.close();
    child.kill();
    await exited;
  }
}

async function checkMcp(root, env) {
  await withMcp(root, env, async call => {
    const tools = await call('tools/list', {});
    assert.ok(tools.tools.some(tool => tool.name === 'relay_dispatch'));
    const board = await call('resources/read', { uri: 'ui://codex-relay/board.html' });
    assert.equal(board.contents[0].text, readFileSync(join(root, 'dist/board.html'), 'utf8'));
  });
}

const toolCall = (call, name, args) => call('tools/call', { name, arguments: args });

async function withWorker(root, env, exercise) {
  const sidecar = join(root, 'sidecars/events/sidecar.json');
  const { command, args } = json(sidecar);
  const child = spawn(command, args, { cwd: dirname(sidecar), env, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = once(child, 'exit');
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  try {
    const socket = join(env.CODEX_RELAY_SOCKET_DIR, 'events.sock');
    for (let i = 0; i < 300 && !existsSync(socket) && child.exitCode === null; i++) await delay(20);
    assert.ok(existsSync(socket), diagnostic || 'installed worker did not create its socket');
    await exercise();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    const [code, signal] = await exited;
    assert.equal(code, 0, diagnostic || String(signal));
  }
}

function seedHistory(f) {
  mkdirSync(f.env.CODEX_RELAY_DATA, { recursive: true });
  const path = join(f.env.CODEX_RELAY_DATA, 'tasks.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, origin TEXT NOT NULL, request_key TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(origin,request_key))');
    const body = { id: 'historical-task', origin, requestKey: 'history', status: 'done', cwd: f.dir,
      created: new Date().toISOString(), updated: new Date().toISOString(), title: 'Historical task',
      goal: 'Preserve this task', mode: 'read', dependsOn: [], events: [], commands: [] };
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?)').run(body.id, origin, body.requestKey, JSON.stringify(body));
  } finally { db.close(); }
  const index = put(f.env.CODEX_HOME, 'session_index.jsonl', '{"id":"native-thread","thread_name":"local title"}\n');
  const local = put(f.installed, 'rules/local/user-note.md', 'local plugin note\n');
  const check = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare('SELECT body FROM tasks WHERE origin=? AND request_key=?').get(origin, 'history');
      assert.equal(JSON.parse(row.body).id, 'historical-task');
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { db.close(); }
    assert.equal(readFileSync(index, 'utf8'), '{"id":"native-thread","thread_name":"local title"}\n');
    assert.equal(readFileSync(local, 'utf8'), 'local plugin note\n');
  };
  return check;
}

test('extracted release starts its installed MCP server, sidecar, direct, lazy and Stop hooks', async t => {
  const f = fixture(t);
  const firstInstall = success(f.install());
  assert.match(firstInstall, /activation=pending/);
  const metadata = json(join(f.installed, '.codex-relay-release.json'));
  const provenance = json(join(f.source, 'release-provenance.json'));
  const { version, buildId, commit } = metadata;
  assert.deepEqual({ version, buildId, commit }, provenance);
  assert.equal(metadata.migrationVersion, 1);
  assert.equal(metadata.previous, null);
  const recorded = json(join(f.source, manifest));
  assert.equal(metadata.version, json(join(f.source, 'plugin.json')).version);
  assert.equal(metadata.buildId, recorded.buildId);
  assert.match(metadata.buildId, /^[a-f0-9]{64}$/);
  assert.ok(firstInstall.includes('buildId=' + metadata.buildId));
  checkReceipt(f.installed, f.source);
  assert.equal(existsSync(join(f.installed, 'node_modules')), false);
  const check = seedHistory(f);
  await checkMcp(f.installed, f.env);
  f.env.RELAY_FIXTURE = f.dir;
  f.env.CODEX_RELAY_REPLY_ROUTE = 's-12345678';
  f.env.CODEX_RELAY_CODEX = join(f.dir, 'fake_codex.py');
  cpSync(join(repo, 'tests/fake_codex.py'), f.env.CODEX_RELAY_CODEX);
  await withWorker(f.installed, f.env, async () => {
    const signed = checkHooks(f.installed, f.env);
    assert.match(success(f.install()), /activation=verified/);
    await withMcp(f.installed, f.env, async call => {
      const result = await toolCall(call, 'relay_dispatch', signed.dispatch);
      assert.ok(!result.isError, result.content[0].text);
      assert.ok(result.structuredContent.sessionName);
      assert.equal(result.structuredContent.usage, undefined);
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      const historyFile = () => readdirSync(f.dir).find(name => name.endsWith('.history'));
      for (let i = 0; i < 250 && !historyFile(); i++) await delay(20);
      assert.ok(historyFile(), 'dispatched task did not reach the fake Codex turn');
      const cancelled = await toolCall(call, 'relay_control', signed.cancel(result.structuredContent.id));
      assert.equal(cancelled.structuredContent?.status, 'cancelled', cancelled.content[0].text);
      assert.equal(json(join(f.dir, historyFile()))[0].status, 'interrupted');
    });
  });
  check();
});

test('an open MCP process reads its own board on first use after a newer release is installed', async t => {
  const f = fixture(t);
  const first = join(f.dir, 'earlier');
  cpSync(f.source, first, { recursive: true });
  rmSync(join(first, 'release-provenance.json'));
  const oldBoard = '<html>earlier release fixture</html>';
  put(first, 'dist/board.html', oldBoard);
  seal(first);
  success(f.install(first));
  await withMcp(f.installed, f.env, async old => {
    success(f.install());
    const resource = await old('resources/read', { uri: 'ui://codex-relay/board.html' });
    assert.ok(resource.contents[0].text === oldBoard, 'old process read a different release board');
    await withWorker(f.installed, f.env, async () => {
      const rejected = await toolCall(old, 'relay_templates', {});
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /buildId.*不一致/);
      await withMcp(f.installed, f.env, async fresh => {
        const current = await toolCall(fresh, 'relay_templates', {});
        assert.ok(current.structuredContent?.templates.length, current.content[0].text);
        const board = await fresh('resources/read', { uri: 'ui://codex-relay/board.html' });
        assert.equal(board.contents[0].text, readFileSync(join(f.source, 'dist/board.html'), 'utf8'));
      });
    });
  });
});

test('every recorded file and each release manifest is required before deployment, even with --allow-stale-dist', t => {
  const f = fixture(t);
  const required = new Set([...Object.keys(json(join(f.source, manifest)).files), manifest, 'dist/build-manifest.json', 'release-provenance.json']);
  for (const entry of ['hooks.json', 'mcp_config.json', 'scripts/run-node.sh', 'scripts/context.mjs',
    'scripts/handoff.mjs', 'scripts/stdin.mjs', 'scripts/install.mjs', 'scripts/doctor.mjs', 'sidecars/events/sidecar.json',
    'sidecars/events/worker.mjs', 'src/context.mjs', 'src/worker-client.mjs', 'src/paths.mjs',
    'dist/server.cjs', 'dist/board.html', 'dist/THIRD-PARTY-NOTICES.txt'])
    assert.ok(required.has(entry), 'missing runtime manifest entry ' + entry);
  const held = join(f.dir, 'omitted');
  for (const name of required) {
    const file = join(f.source, name);
    renameSync(file, held);
    try {
      const result = f.install(f.source, ['--allow-stale-dist']);
      assert.ok(result.status > 0, name + ': ' + (result.error?.message || result.stdout));
      assert.equal(existsSync(f.config), false, 'began deployment without ' + name);
    } finally { renameSync(held, file); }
  }
});

test('the previous release installs with its original receipt, upgrades, and rolls back to its original bytes',
  { skip: previousArchive ? false : 'set CODEX_RELAY_PREVIOUS_ARCHIVE to the published asset' },
  async t => {
    const f = fixture(t);
    const previous = extract(previousArchive, join(f.dir, 'published'));
    assert.equal('v' + json(join(previous, 'package.json')).version, previousRelease.tag);
    success(f.install(previous));
    const oldFiles = json(join(f.installed, receipt));
    const oldIsDirectory = lstatSync(f.installed).isDirectory();
    const check = seedHistory(f);
    await withWorker(f.installed, f.env, () => {
      assert.ok(f.install().status > 0, 'running original worker must block the version switch');
      assert.deepEqual(json(join(f.installed, receipt)), oldFiles);
    });
    assert.match(success(f.install()), /activation=pending/);
    checkReceipt(f.installed, f.source);
    check();
    await withWorker(f.installed, f.env, () => assert.match(success(f.install()), /activation=verified/));
    success(f.install(f.source, ['--rollback']));
    assert.deepEqual(json(join(f.installed, receipt)), oldFiles);
    for (const [name, hash] of Object.entries(oldFiles)) assert.equal(fingerprint(join(f.installed, name)), hash, name);
    assert.equal(existsSync(join(f.installed, manifest)), Object.hasOwn(oldFiles, manifest));
    assert.equal(lstatSync(f.installed).isDirectory(), oldIsDirectory);
    success(f.install(previous));
    await checkMcp(f.installed, f.env);
    check();
  });

for (const prior of new Set([previousArchive,process.env.CODEX_RELAY_UPGRADE_ARCHIVE].filter(Boolean))) {
  test('rollback preserves the full live file list for the previous reader ' + fingerprint(prior).slice(0,12), async t => {
    const f = fixture(t);
    const old = extract(prior, join(f.dir,'previous-reader'));
    success(f.install(old));
    const before = json(join(f.installed,receipt));
    const verify = seedHistory(f);
    const path = join(f.env.CODEX_RELAY_DATA,'tasks.sqlite');
    const files = Array.from({ length:537 },(_,i)=>({path:'scope/文件-'+i,kind:'update',additions:i,deletions:0}));
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE tasks SET body=json_set(body,'$.changedFiles',json(?))").run(JSON.stringify(files));
    } finally { db.close(); }
    const read = () => {
      const d = new DatabaseSync(path,{readOnly:true});
      try { return JSON.parse(d.prepare("SELECT body FROM tasks WHERE request_key='history'").get().body); }
      finally { d.close(); }
    };
    for (let pass=0;pass<2;pass++) {
      success(f.install());
      checkReceipt(f.installed,f.source);
      await withWorker(f.installed,f.env,()=>assert.equal(read().changedFilesTotal,files.length));
      verify();
      if (pass) break;
      success(f.install(f.source,['--rollback']));
      assert.deepEqual(json(join(f.installed,receipt)),before);
      const pageReader = join(old,'src/file-pages.mjs');
      const Pages = existsSync(pageReader) && (await import(pageReader)).FilePages;
      const checkAllFiles = () => {
        const task = read();
        if (Pages) {
          const d = new DatabaseSync(path,{readOnly:true});
          try {
            assert.equal(task.changedFilesTotal,files.length);
            assert.deepEqual(new Pages(d).full(task),files);
          } finally { d.close(); }
        } else {
          assert.deepEqual(task.changedFiles,files);
          assert.equal(task.filesKey,undefined);
        }
      };
      checkAllFiles();
      await withWorker(f.installed,f.env,checkAllFiles);
      verify();
    }
  });
}

test('running MCP sessions from the previous release keep their own board during upgrade',
  { skip: !previousArchive }, async t => {
    const target = fixture(t), other = fixture(t);
    const old = extract(previousArchive, join(target.dir, 'published'));
    const legacy = !existsSync(join(old, manifest));
    success(target.install(old));
    success(other.install(old));
    const before = json(join(target.installed, receipt));
    const oldBoard = readFileSync(join(old, 'dist/board.html'), 'utf8');
    await withMcp(other.installed, other.env, async otherMcp => {
      await withMcp(target.installed, target.env, async targetMcp => {
        const upgrade = target.install();
        if (legacy) {
          assert.equal(upgrade.status, 1);
          assert.match(upgrade.stderr, /此安装的旧版 MCP 仍在运行（PID \d+）/);
          assert.deepEqual(json(join(target.installed, receipt)), before);
        } else {
          success(upgrade);
          checkReceipt(target.installed, target.source);
        }
        const board = await targetMcp('resources/read', { uri: 'ui://codex-relay/board.html' });
        assert.equal(board.contents[0].text, oldBoard);
      });
      if (legacy) success(target.install());
      checkReceipt(target.installed, target.source);
      const board = await otherMcp('resources/read', { uri: 'ui://codex-relay/board.html' });
      assert.equal(board.contents[0].text, oldBoard);
    });
  });

test('rollback rejects a legacy archive whose receipt omitted its declared Stop hook',
  { skip: !previousArchive }, t => {
    const f = fixture(t);
    const old = extract(previousArchive, join(f.dir, 'old'));
    const hooks = json(join(old, 'hooks.json'));
    const group = hooks['codex-relay-context'];
    if (group.Stop?.length) {
      t.skip('the previous release already declares the Stop hook');
      return;
    }
    // Alter only the legacy Stop entry. Its launcher is present, while its handler is absent.
    group.Stop = [{ hooks:[{ type:'command', command:'/bin/sh ./scripts/run-node.sh ./scripts/handoff.mjs' }] }];
    put(old, 'hooks.json', JSON.stringify(hooks));
    success(f.install(old));
    assert.equal(existsSync(join(f.installed, 'scripts/handoff.mjs')), false);
    const oldFiles = json(join(f.installed, receipt));
    assert.ok(Object.hasOwn(oldFiles, 'scripts/run-node.sh'));
    assert.ok(!Object.hasOwn(oldFiles, 'scripts/handoff.mjs'));
    success(f.install());
    const rollback = f.install(f.source, ['--rollback']);
    assert.equal(rollback.status, 1, rollback.stdout);
    assert.match(rollback.stderr, /旧版备份不完整.*scripts\/handoff\.mjs/);
    checkReceipt(f.installed, f.source);
  });

function interruptAt(dir) {
  // Exit immediately, before the installer can catch the failure or run its finally clauses.
  return put(dir, 'interrupt.mjs', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename, sep } from 'node:path';
    const phase = process.env.RELEASE_TEST_PHASE;
    const destination = process.env.RELEASE_TEST_DESTINATION;
    const copy = fs.cpSync, rename = fs.renameSync;
    fs.cpSync = (source, target, ...args) => {
      const result = copy(source, target, ...args);
      if (phase === 'copy' && String(target).includes(sep + 'pending' + sep + 'stage' + sep))
        process.exit(86);
      return result;
    };
    fs.renameSync = (from, to) => {
      const activating = to === destination && ['candidate', 'stage'].includes(basename(from));
      if (phase === 'before-switch' && (from === destination || activating)) process.exit(86);
      const result = rename(from, to);
      if ((from === destination && phase === 'between-renames') ||
          (activating && phase === 'after-switch')) process.exit(86);
      return result;
    };
    syncBuiltinESMExports();
  `);
}

for (const phase of ['copy', 'before-switch', 'between-renames', 'after-switch']) {
  test(`an upgrade interrupted at ${phase} retries and rolls back with its task index and local files intact`, t => {
    const f = fixture(t);
    const first = join(f.dir, 'first');
    cpSync(f.source, first, { recursive: true });
    rmSync(join(first, 'release-provenance.json'));
    put(first, 'README.md', 'previous build fixture');
    seal(first);
    success(f.install(first));
    if (phase === 'between-renames' && lstatSync(f.installed).isSymbolicLink()) {
      // Historical installations have a directory at the active path. Exercise its one-time migration.
      const tree = realpathSync(f.installed);
      unlinkSync(f.installed);
      cpSync(tree, f.installed, { recursive: true });
    }
    const baseline = json(join(f.installed, receipt));
    const check = seedHistory(f);
    const configBefore = readFileSync(join(f.config, 'config.json'));
    const fault = f.install(f.source, [], { preload: ['--import', interruptAt(f.dir)], extraEnv: {
      RELEASE_TEST_PHASE: phase, RELEASE_TEST_DESTINATION: f.installed,
    } });
    assert.equal(fault.status, 86, fault.stderr || fault.stdout || fault.error?.message);
    if (phase === 'copy' || phase === 'before-switch') checkReceipt(f.installed, first);
    let interruptedGeneration;
    if (phase === 'after-switch') {
      checkReceipt(f.installed, f.source);
      interruptedGeneration = realpathSync(f.installed);
      put(interruptedGeneration, 'rules/local/after-crash.md', 'written after interruption');
    }
    assert.deepEqual(readFileSync(join(f.config, 'config.json')), configBefore);
    const retry = success(f.install());
    assert.match(retry, /activation=pending/);
    if (interruptedGeneration) {
      const retained = /^恢复时保留的插件目录 (.+)$/m.exec(retry);
      assert.ok(retained, retry);
      assert.equal(realpathSync(retained[1]), interruptedGeneration);
      assert.equal(readFileSync(join(interruptedGeneration, 'rules/local/after-crash.md'), 'utf8'), 'written after interruption');
    }
    checkReceipt(f.installed, f.source);
    check();
    const backupRoot = join(f.config, 'plugins/.codex-relay-install/backups');
    const backups = readdirSync(backupRoot).map(name => join(backupRoot, name, 'tasks.sqlite')).filter(existsSync);
    assert.ok(backups.length, 'upgrade must preserve a usable snapshot of the previous task index');
    const snapshot = new DatabaseSync(backups.at(-1), { readOnly: true });
    try {
      assert.equal(snapshot.prepare('SELECT request_key FROM tasks WHERE id=?').get('historical-task').request_key, 'history');
    } finally { snapshot.close(); }
    // A task committed after activation must survive restoring the previous plugin bytes.
    const dbPath = join(f.env.CODEX_RELAY_DATA, 'tasks.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('INSERT INTO tasks VALUES (?,?,?,?)').run('new-task', origin, 'later', '{"id":"new-task"}');
    } finally { db.close(); }
    success(f.install(f.source, ['--rollback']));
    assert.deepEqual(json(join(f.installed, receipt)), baseline);
    checkReceipt(f.installed, first);
    assert.deepEqual(readFileSync(join(f.config, 'config.json')), configBefore);
    const restored = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(restored.prepare('SELECT count(*) AS n FROM tasks').get().n, 2);
    } finally { restored.close(); }
    check();
  });
}
