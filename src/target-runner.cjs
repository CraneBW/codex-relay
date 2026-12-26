// Runs on the execution machine. Keep this file standalone: SSH sends this same program
// to the target, including when that machine has Codex but no Relay installation.
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { execFileSync, spawn } = require('node:child_process');
const { mkdirSync, realpathSync, readFileSync, statSync } = require('node:fs');
const { homedir } = require('node:os');
const { join, relative, dirname, isAbsolute } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const [action, id, epochString, directory, expectedTarget, attempt = '', ...codexArgs] = process.argv.slice(2);
const epoch = Number(epochString);
const sqliteDir = process.env.CODEX_RELAY_TARGET_DATA || join(homedir(), '.local', 'state', 'codex-relay-target');
process.umask(0o077);
mkdirSync(sqliteDir, { recursive:true, mode:0o700 });
const db = new DatabaseSync(join(sqliteDir, 'leases-v1.sqlite'));
db.exec(`PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS leases(id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, path TEXT, pgid INTEGER, birth TEXT, directories TEXT, attempt TEXT NOT NULL DEFAULT '');
  CREATE INDEX IF NOT EXISTS held_paths ON leases(path) WHERE path IS NOT NULL`);
db.exec('CREATE TABLE IF NOT EXISTS identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL)');
db.prepare('INSERT OR IGNORE INTO identity VALUES(1,?)').run(randomUUID());
const targetId = db.prepare('SELECT id FROM identity WHERE singleton=1').get().id;
const marker = details => console.log('CODEX_RELAY_TARGET ' + JSON.stringify({...details,targetId}));
const get = () => db.prepare('SELECT * FROM leases WHERE id=?').get(id);
function transact(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function contains(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../');
}
function directoryKeys(cwd) {
  const keys = [];
  for (let path = cwd;; path = dirname(path)) {
    const {dev,ino} = statSync(path,{bigint:true});
    keys.push(dev + ':' + ino);
    if (dirname(path) === path) return keys;
  }
}
// The group leader is our waiting shell, never Codex. Its random argv marker remains
// identifiable even on macOS where ps start times have only second precision.
function birth(pid) {
  try {
    const command = process.platform === 'linux' ? readFileSync('/proc/' + pid + '/cmdline','utf8') :
      execFileSync('/bin/ps',['-ww','-p',String(pid),'-o','stat=','-o','command='],{encoding:'utf8',stdio:['ignore','pipe','ignore']});
    if (!command.trim() || process.platform === 'darwin' &&
        (command.trimStart().startsWith('Z') || /^\s*\S+\s+\(sh\)\s*$/.test(command))) return null;
    return command.match(/codex-relay-guard-([a-f0-9-]{36})(?:\s|\0|$)/)?.[1] || 'other';
  } catch { return null; }
}
function registeringChild(pid, nonce) {
  // Immediately after posix_spawn, macOS ps can return only "RNs (sh)".
  // This dedicated runner still has the child's unopened gate. Retry only
  // an unreadable identity and never accept a different marker. Bound the
  // wait inside the lease transaction, with no delay on the normal path.
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  let stamp = birth(pid);
  if (stamp === null) {
    const cell = new Int32Array(new SharedArrayBuffer(4));
    for (const pause of [3, 8, 16, 32]) {
      Atomics.wait(cell, 0, 0, pause);
      stamp = birth(pid);
      if (stamp !== null) break;
    }
  }
  return stamp === nonce;
}
function groupLives(pid) {
  try { process.kill(-pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  // A killed descendant may remain a zombie until its parent reaps it.
  const rows = execFileSync('/bin/ps',['-axo','pgid=,stat='],{encoding:'utf8',maxBuffer:16*1024*1024});
  return rows.split('\n').some(line => {
    const [group, state] = line.trim().split(/\s+/);
    return Number(group) === pid && state && !state.startsWith('Z');
  });
}
async function quiesce(row, ownChild = false) {
  if (!row?.pgid) return;
  const current = birth(row.pgid);
  if (current && current !== row.birth) return; // the kernel has already reused the group leader's PID
  if (!groupLives(row.pgid)) return;
  // The original daemon may have died with children in an otherwise leaderless group.
  // Only its live supervisor has lifetime evidence to signal this group.
  if (!current && !ownChild) throw Error('进程组仍存在，组长身份已无法核实，保留写锁。');
  for (const sig of ['SIGTERM','SIGKILL']) {
    const identity = birth(row.pgid);
    if (identity && identity !== row.birth) return;
    if (!identity && !ownChild) {
      if (!groupLives(row.pgid)) return;
      throw Error('组长已退出，仍需目标端确认子进程停止，保留写锁。');
    }
    try { process.kill(-row.pgid, sig); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
    for (let i=0; i<10; i++) {
      await delay(60);
      if (!groupLives(row.pgid)) return;
    }
  }
  throw Error('目标执行进程组仍在运行，保留写锁。');
}
async function control() {
  const row = transact(() => {
    const row = get();
    if (row?.epoch > epoch) throw Error('目标机已有更新的执行代次，旧操作失效。');
    if (row?.epoch === epoch && row.attempt !== attempt || row && row.epoch < epoch && row.pgid)
      throw Error('目标机执行凭据不匹配，保留当前进程和写锁。');
    if (!row) db.prepare('INSERT INTO leases(id,epoch,attempt) VALUES(?,?,?)').run(id,epoch,attempt);
    else if (row.epoch < epoch) db.prepare('UPDATE leases SET epoch=?,attempt=? WHERE id=?').run(epoch,attempt,id);
    return row;
  });
  await quiesce(row);
  const result = transact(() => {
    const latest = get();
    if (latest.epoch !== epoch || latest.attempt !== attempt || latest.pgid && latest.pgid !== row?.pgid) throw Error('目标机执行代次已变更。');
    db.prepare('UPDATE leases SET pgid=NULL,birth=NULL,path=CASE WHEN ? THEN NULL ELSE path END WHERE id=? AND epoch=?')
      .run(Number(action === 'release'),id,epoch);
    return {status:'stopped',held:!!get().path};
  });
  marker(result);
}
async function run() {
  let cwd;
  try { cwd = realpathSync.native(directory); process.chdir(cwd); }
  catch { throw Error('工作目录无法进入：' + directory); }
  const codex = process.env.CODEX_RELAY_CODEX || 'codex';
  const keys = directoryKeys(cwd);
  let child;
  const blocked = transact(() => {
    const current = get();
    if (action === 'reserve' && current?.epoch === epoch && current.attempt === attempt && current.path === cwd && !current.pgid) return null;
    if (current?.epoch >= epoch) throw Error('旧执行代次已被目标机封存。');
    if (current?.pgid) throw Error('原执行代次尚未确认停止。');
    const owner = db.prepare('SELECT id,path,directories FROM leases WHERE path IS NOT NULL AND id<>?').all(id).find(row => {
      const previous = JSON.parse(row.directories);
      return previous.includes(keys[0]) || keys.includes(previous[0]) || contains(row.path,cwd) || contains(cwd,row.path);
    });
    if (owner) return owner;
    const register = (pid,stamp) => db.prepare('INSERT INTO leases(id,epoch,path,pgid,birth,directories,attempt) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch,path=excluded.path,pgid=excluded.pgid,birth=excluded.birth,directories=excluded.directories,attempt=excluded.attempt')
      .run(id,epoch,cwd,pid,stamp,JSON.stringify(keys),attempt);
    if (action === 'reserve') { register(null,null); return null; }
    // The shell cannot exec Codex until this transaction commits the child identity.
    // If the parent dies first, its pipe closes and this child exits without launching.
    const nonce = randomUUID();
    // Reuse the gate descriptor for the RPC input before starting a background
    // command. Dash redirects its fd 0 to /dev/null before applying redirections.
    const guard = `IFS= read -r gate <&3 && [ "$gate" = go ] || exit 75
exec 3<&0
trap ':' TERM INT HUP
"$@" <&3 3<&- & cli=$!
exec 3<&-
while :; do
  wait "$cli"; status=$?
  kill -0 "$cli" 2>/dev/null || break
done
exit "$status"`;
    const [profile,...args] = codexArgs;
    child = spawn('/bin/sh',['-c',guard,'codex-relay-guard-' + nonce,'/bin/sh','-c',profile,'relay-profile',codex,...args],
      {cwd,detached:true,stdio:['pipe','pipe','pipe','pipe']});
    child.stdio[3].on('error',()=>{});
    if (!registeringChild(child.pid, nonce)) { child.stdio[3].end(); throw Error('目标机无法核实执行进程身份。'); }
    try { register(child.pid,nonce); }
    catch (error) { child.stdio[3].end(); throw error; }
    return null;
  });
  if (blocked) { marker({status:'busy',cwd,owner:blocked.id}); return; }
  if (action === 'reserve') { marker({status:'held',cwd}); return; }
  const entry = get();
  const stopped = new Promise((resolve,reject) => {
    child.once('error', reject); child.once('close', (code,signal) => resolve({code,signal}));
  });
  let stopping;
  const stop = () => stopping ??= quiesce(entry,true);
  for (const signal of ['SIGTERM','SIGHUP','SIGINT']) process.on(signal, () => { stop().catch(error => console.error(error.message)); });
  marker({status:'ready',cwd});
  // Use fresh child pipes: Node marks its own stdout nonblocking, which must not
  // change the CLI's descriptor flags when it emits a large JSON-RPC frame.
  child.stdin.on('error', () => {});
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
  for (const stream of [process.stdout,process.stderr]) stream.on('error', () => { stop().catch(() => {}); });
  child.stdio[3].end('go\n');
  const exit = await stopped;
  process.stdin.unpipe(child.stdin); process.stdin.pause();
  await stop();
  db.prepare('UPDATE leases SET pgid=NULL,birth=NULL WHERE id=? AND epoch=? AND pgid=?').run(id,epoch,entry.pgid);
  process.exitCode = exit.code ?? 1;
}
async function main() {
  if (expectedTarget && expectedTarget !== targetId) throw Error('目标机写锁存储身份已改变，请重新连接原目标机。');
  if (!['run','reserve','stop','release'].includes(action) || !id || !Number.isSafeInteger(epoch) || epoch < 1) throw Error('无效的目标写租约。');
  if (action === 'run' || action === 'reserve') await run(); else await control();
}
main().catch(error => { console.error(error.message); process.exitCode=1; }).finally(() => db.close());
