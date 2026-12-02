import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

export const realWorkspacePath = process.platform === 'darwin' ? realpathSync.native : realpathSync;

export function inside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

const uid = process.getuid();
const userDir = 'codex-relay-' + uid;
export const workerSocketDir = process.env.CODEX_RELAY_SOCKET_DIR || join(process.platform === 'darwin'
  ? execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding:'utf8' }).trim()
  : process.platform === 'linux' ? '/tmp' : tmpdir(), userDir);

function privateEndpoint(dir) {
  try {
    const parent = lstatSync(dir), socket = lstatSync(join(dir, 'events.sock'));
    return parent.isDirectory() && parent.uid === uid && !(parent.mode & 0o077) && socket.isSocket() && socket.uid === uid;
  } catch { return false; }
}

// Older Linux workers used TMPDIR or XDG_RUNTIME_DIR, sometimes from a different login.
// Only discover listening, user-owned endpoints. Stale files never select a new bind path.
export function resolveSocketDir() {
  if (process.env.CODEX_RELAY_SOCKET_DIR || process.platform !== 'linux') return workerSocketDir;
  const candidates = new Set();
  let sockets;
  try { sockets = readFileSync('/proc/net/unix', 'utf8'); } catch {}
  if (sockets !== undefined) {
    for (const line of sockets.split('\n')) {
      const path = /^\S+\s+\S+\s+\S+\s+00010000\s+0001\s+01\s+\d+\s+(\/.*)$/.exec(line)?.[1];
      if (path?.endsWith('/' + userDir + '/events.sock')) candidates.add(dirname(path));
    }
  } else {
    // Restricted procfs: the old worker holds this SQLite lock for its entire lifetime.
    for (const base of ['/tmp', '/run/user/' + uid, process.env.XDG_RUNTIME_DIR, tmpdir()].filter(Boolean)) {
      const dir = join(base, userDir);
      if (!privateEndpoint(dir)) continue;
      let db;
      try {
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
        db = new DatabaseSync(join(dir, 'worker.lock.sqlite'), { readOnly:true });
        db.prepare('PRAGMA schema_version').get();
      } catch (error) {
        if ([5, 6].includes(error.errcode & 255)) candidates.add(dir);
      } finally { db?.close(); }
    }
  }
  const live = [...candidates].filter(privateEndpoint);
  if (live.includes(workerSocketDir)) return workerSocketDir;
  if (live.length > 1) throw Error('发现多个旧 Relay 套接字，请用 CODEX_RELAY_SOCKET_DIR 指定原 worker：' + live.join(', '));
  return live[0] ?? workerSocketDir;
}

export const socketDir = resolveSocketDir();
export const socketPath = join(socketDir, 'events.sock');
export const resolveSocketPath = () => join(resolveSocketDir(), 'events.sock');
export const dataDir = process.env.CODEX_RELAY_DATA ||
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'codex-relay');

// This lock follows tasks.sqlite even when the worker uses a different runtime socket.
export const dataLockName = 'data.lock.sqlite';
export const worktreesPath = dir => join(dir, 'worktrees');
