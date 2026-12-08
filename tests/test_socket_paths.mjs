import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test('Linux hooks, SSH clients and workers share the default and discover a listening legacy worker', async t => {
  const dir = mkdtempSync('/tmp/relay-paths-');
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  // Keep the live fixture socket outside discovery by other workers, even on this user's active host.
  const uid = 1000000000 + process.pid;
  const name = 'codex-relay-' + uid;
  const legacy = join(dir, 'old temp', name), canonical = join('/tmp', name);
  const path = join(legacy, 'events.sock');
  const proc = join(dir, 'unix');
  writeFileSync(proc, '');
  // Exercise the Linux resolver on macOS too. Limit kernel discovery to this fixture's endpoints.
  const preload = join(dir, 'linux.cjs');
  writeFileSync(preload, `
    const fs = require('node:fs');
    const read = fs.readFileSync;
    const stat = fs.lstatSync;
    const system = process.platform;
    const actualUid = process.getuid();
    process.getuid = () => Number(process.env.FIXTURE_UID);
    Object.defineProperty(process, 'platform', { value:'linux' });
    fs.readFileSync = function(path, ...args) {
      if (path !== '/proc/net/unix') return read(path, ...args);
      if (process.env.FIXTURE_DENY_PROC) throw Error('restricted procfs');
      if (system === 'linux' && !process.env.FIXTURE_KERNEL) return read(path, 'utf8').split('\\n')
        .filter(line => line.includes(process.env.FIXTURE_ROOT + '/')).join('\\n');
      return read(process.env.FIXTURE_PROC, ...args);
    };
    fs.lstatSync = function(path, ...args) {
      if (process.env.FIXTURE_ALIAS && path.startsWith(process.env.FIXTURE_ALIAS))
        path = process.env.FIXTURE_OLD + path.slice(process.env.FIXTURE_ALIAS.length);
      // Hide production endpoints in the restricted-procfs fallback as well.
      if (typeof path === 'string' && path.includes('/codex-relay-' + process.getuid()) &&
          !path.startsWith(process.env.FIXTURE_ROOT + '/')) throw Object.assign(Error('fixture only'), {code:'ENOENT'});
      const observed = stat(path, ...args);
      if (observed?.uid === actualUid) observed.uid = process.getuid();
      return observed;
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const environment = role => {
    const tmp = join(dir, role);
    mkdirSync(tmp, { recursive:true });
    return { ...process.env, CODEX_RELAY_SOCKET_DIR:'', TMPDIR:tmp, XDG_RUNTIME_DIR:join(tmp, 'xdg'),
      CODEX_RELAY_DATA:join(dir, 'state'), FIXTURE_ROOT:dir, FIXTURE_UID:String(uid), FIXTURE_PROC:proc, FIXTURE_OLD:legacy,
      NODE_OPTIONS:[process.env.NODE_OPTIONS, '--require=' + preload].filter(Boolean).join(' ') };
  };
  const ssh = environment('ssh'), gui = environment('gui'), hook = environment('hook');
  const readDir = env => execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { socketDir } from './src/paths.mjs'; console.log(socketDir)"], { env, encoding:'utf8' }).trim();
  for (const env of [ssh, gui, hook]) assert.equal(readDir(env), canonical);
  const worker = 'sidecars/events/worker.mjs';
  const old = spawn(process.execPath, [worker], { env:{ ...gui, CODEX_RELAY_SOCKET_DIR:legacy }, stdio:'ignore' });
  const exited = once(old, 'exit');
  try {
    for (let i = 0; !existsSync(path) && i < 200; i++) await delay(20);
    assert.ok(existsSync(path));
    const listening = '0000000000000000: 00000002 00000000 00010000 0001 01 123 ';
    writeFileSync(proc, listening + path + '\n');
    for (const env of [ssh, gui, hook]) assert.equal(readDir(env), legacy);
    assert.equal(readDir({ ...ssh, CODEX_RELAY_SOCKET_DIR:dir }), dir);
    const event = { conversationId:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', workspacePaths:[dir],
      toolCall:{ name:'relay_inspect', args:{} } };
    const proof = JSON.parse(execFileSync(process.execPath, ['scripts/context.mjs'], {
      env:hook, input:JSON.stringify(event), encoding:'utf8' }));
    assert.equal(proof.decision, 'allow');
    const inspect = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { resolveSocketPath } from './src/paths.mjs';
      import { WorkerClient } from './src/worker-client.mjs';
      const client = new WorkerClient(resolveSocketPath);
      console.log((await client.request('inspect', JSON.parse(process.argv[1]))).total);
      client.close();
    `, JSON.stringify(proof.overwrite)], { env:ssh, encoding:'utf8' });
    assert.equal(inspect.trim(), '0');
    const originalKey = readFileSync(join(legacy, 'context.key'));
    const duplicate = spawnSync(process.execPath, [worker], { env:ssh, encoding:'utf8', timeout:3000 });
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /旧 worker 占用/);
    assert.deepEqual(readFileSync(join(legacy, 'context.key')), originalKey);

    // The older systemd path is discoverable even when neither session inherited XDG_RUNTIME_DIR.
    const known = join('/run/user', String(uid), name);
    writeFileSync(proc, listening + join(known, 'events.sock') + '\n');
    assert.equal(readDir({ ...hook, XDG_RUNTIME_DIR:'', FIXTURE_KERNEL:'simulated', FIXTURE_ALIAS:known }), known);
    writeFileSync(proc, listening + path + '\n' + listening + join(canonical, 'events.sock') + '\n');
    assert.throws(() => readDir({ ...hook, FIXTURE_KERNEL:'simulated', FIXTURE_ALIAS:canonical }), /多个旧 Relay 套接字/);
    assert.equal(readDir({ ...hook, TMPDIR:dirname(legacy), FIXTURE_DENY_PROC:'1' }), legacy);
  } finally {
    old.kill('SIGKILL');
    await exited;
  }
  writeFileSync(proc, '');
  for (const env of [ssh, gui, hook]) assert.equal(readDir(env), canonical);
  assert.equal(readDir({ ...hook, TMPDIR:dirname(legacy), FIXTURE_DENY_PROC:'1' }), canonical);
});
