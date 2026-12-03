import { createHash } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';

export const validReplyRoute = value => typeof value === 'string' && /^[ds]-[a-f0-9]{8}$/.test(value);
export const replyRouteLabel = route => route?.startsWith('s-') ? '反重力 SSH 后台' : '反重力桌面后台';

function flag(args, name) {
  const index = args.findIndex(arg => arg === name || arg.startsWith(name + '='));
  if (index < 0) return '';
  return args[index] === name ? args[index + 1] ?? '' : args[index].slice(name.length + 1);
}

export function replyRouteFromServer(executable, args) {
  const ssh = executable.includes('/.antigravity-hub-server/') ||
    args.some(arg => arg === '--persistent_mode' || arg === '--persistent_mode=true');
  // Hub passes a profile name (for example "antigravity"). Its child processes
  // run from different plugin directories, but the profile is under ~/.gemini.
  const profile = resolve(homedir(), '.gemini', flag(args, '--app_data_dir') || 'antigravity');
  return (ssh ? 's-' : 'd-') + createHash('sha256').update(profile).digest('hex').slice(0, 8);
}

export function currentReplyRoute() {
  const override = process.env.CODEX_RELAY_REPLY_ROUTE;
  if (validReplyRoute(override)) return override;
  // On Linux an SSH host and the desktop can manage separate language servers for the same Unix user.
  if (process.platform !== 'linux') return undefined;
  let pid = process.ppid;
  for (let depth = 0; pid > 1 && depth < 16; depth++) {
    const proc = '/proc/' + pid;
    try {
      const stat = readFileSync(proc + '/stat', 'utf8');
      const end = stat.lastIndexOf(')');
      if (stat.slice(stat.indexOf('(') + 1, end) === 'language_server') {
        const executable = readlinkSync(proc + '/exe').replace(/ \(deleted\)$/, '');
        if (basename(executable) === 'language_server')
          return replyRouteFromServer(executable, readFileSync(proc + '/cmdline', 'utf8').split('\0'));
      }
      pid = Number(stat.slice(end + 2).split(' ')[1]);
    } catch { return undefined; }
  }
  return undefined;
}
