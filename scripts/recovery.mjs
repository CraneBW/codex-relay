import { parseArgs } from 'node:util';
import { backupRelay, restoreRelay } from '../src/recovery.mjs';

const help = `Back up and restore Codex Relay data

  npm run backup -- --data DATA_DIR --out NEW_ARCHIVE
  npm run restore -- --from ARCHIVE --to NEW_DATA_DIR [--dry-run]
                     [--socket-dir DIR] [--check-history TARGET ...]

--data defaults to CODEX_RELAY_DATA or ANTIGRAVITY_EXECUTABLE_DATA_DIR. Supply the
worker's actual data directory when running outside the host. Destination paths
must be new and their parent directories must exist.

Backup snapshots committed SQLite data (including WAL) and retained task
worktrees. The archive contains private task content and Git history. The JSON
receipt lists task ownership, active IDs, worktree locations and thread references.

Restore stages and verifies the database and worktrees before publishing a fresh
data directory. --dry-run performs the same reconstruction and discards the stage.
--socket-dir identifies the destination worker runtime (default CODEX_RELAY_SOCKET_DIR
or the platform default). Stop the original worker before using the restored data
for dispatch. Point CODEX_RELAY_DATA at the new directory when ready. Restore keeps
active tasks and leases; only source process IDs and birth stamps are cleared.
Recovered worktrees use private repositories. Merge the recovered changes into the
original project yourself before accepting with mergeStrategy=skip.

Codex history stays on each original execution target. Repeat --check-history local
or --check-history SSH_ALIAS to issue a read-only thread/read there. Each reference
reports found, missing, unavailable, or unchecked. An explicitly requested history
check that fails returns exit 2; the JSON reports the database restore separately.`;

try {
  const [command, ...args] = process.argv.slice(2);
  if (!['backup', 'restore'].includes(command)) throw Error('Choose backup or restore');
  const fields = command === 'backup' ? { data: { type: 'string' }, out: { type: 'string' } } : {
    from: { type: 'string' }, to: { type: 'string' }, 'dry-run': { type: 'boolean' },
    'socket-dir': { type: 'string' }, 'check-history': { type: 'string', multiple: true },
  };
  const { values } = parseArgs({ args, options: { ...fields, help: { type: 'boolean', short: 'h' } } });
  if (values.help) console.log(help);
  else {
    let result;
    if (command === 'backup') {
      const dataDir = values.data || process.env.CODEX_RELAY_DATA || process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
      if (!dataDir || !values.out) throw Error('Specify the worker data directory and --out NEW_ARCHIVE. See --help.');
      result = await backupRelay({ dataDir, out: values.out });
    } else {
      if (!values.from || !values.to) throw Error('Specify --from ARCHIVE and --to NEW_DATA_DIR. See --help.');
      result = await restoreRelay({ from: values.from, to: values.to, dryRun: values['dry-run'],
        socketDir: values['socket-dir'], checkHistory: values['check-history'] });
      if (result.history.some(ref => ['missing', 'unavailable'].includes(ref.state))) process.exitCode = 2;
    }
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error('[codex-relay] ' + error.message);
  process.exitCode = 1;
}
