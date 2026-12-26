import { createHash } from 'node:crypto';
import { readFileSync, readlinkSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const replyRoutePattern = /^[dshc]-[a-f0-9]{8}$/;
export const validReplyRoute = value => typeof value === 'string' && replyRoutePattern.test(value);
export const isDshReplyRoute = value => value?.startsWith('h-');
export const isDesktopReplyRoute = value => value?.startsWith('c-');
export const replyRouteLabel = value => isDshReplyRoute(value) ? 'DSH 后台'
  : isDesktopReplyRoute(value) ? 'Codex 桌面后台'
  : value?.startsWith('s-') ? '反重力 SSH 后台' : '反重力桌面后台';

// Presentation only. Routing and authorization always use the verified context.
export const validEntryName = name => typeof name === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(name);
export function dispatcherLabel({replyRoute, entry} = {}) {
  if (isDesktopReplyRoute(replyRoute)) return 'Codex 桌面';
  if (isDshReplyRoute(replyRoute)) return 'DSH';
  if (!replyRoute && process.env.CODEX_RELAY_TERMINAL === '1') return validEntryName(entry) ? entry : '终端';
  return '反重力';
}

const profileRoot = join(homedir(), '.gemini');
const profileDigest = profile => createHash('sha256').update(profile).digest('hex');
const route = (kind, profile) => kind + '-' + profileDigest(profile).slice(0, 8);

// The first routed release hashed relative profiles against the caller's cwd.
// Match the recorded release, or identical routing source in a local build.
const legacyRouteCommit = '3ceaf9ab7ff0613b74b59a3f3b62e754867b17ad';
const legacyRouteSource = 'facdddab5581ed0a51f367549411b29c3d2f181908c682a87cf2e5247cb23156';
function hasLegacyRoute(generation) {
  try {
    const receipt = JSON.parse(readFileSync(join(generation, '.codex-relay-release.json'), 'utf8'));
    return receipt.commit === legacyRouteCommit ||
      profileDigest(readFileSync(join(generation, 'src/reply-route.mjs'))) === legacyRouteSource;
  } catch { return false; }
}

// Derive old addresses only from known installations. The route kind is part
// of the address, so this migration can never move a task between desktop and SSH.
export function installedLegacyReplyRoutes(root) {
  const generations = dirname(realpathSync(root));
  const aliases = new Map();
  if (basename(generations) !== 'generations' || basename(dirname(generations)) !== '.codex-relay-install')
    return aliases;
  const profiles = new Set(['antigravity']);
  const configured = process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (configured && dirname(configured) === profileRoot) profiles.add(basename(configured));
  for (const entry of readdirSync(generations, { withFileTypes:true })) {
    if (!entry.isDirectory()) continue;
    const generation = join(generations, entry.name);
    if (!hasLegacyRoute(generation)) continue;
    for (const profile of profiles) {
      for (const kind of ['d', 's']) {
        const canonical = route(kind, join(profileRoot, profile));
        for (const cwd of [generation, join(generation, 'sidecars', 'events')])
          aliases.set(route(kind, join(cwd, profile)), canonical);
      }
    }
  }
  return aliases;
}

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
  const profile = resolve(profileRoot, flag(args, '--app_data_dir') || 'antigravity');
  return route(ssh ? 's' : 'd', profile);
}

export function currentReplyRoute() {
  const override = process.env.CODEX_RELAY_REPLY_ROUTE;
  if (validReplyRoute(override)) return override;
  // On Linux an SSH host and the desktop can manage separate language servers for the same Unix user.
  if (process.platform === 'darwin' && (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
      process.env.ANTIGRAVITY_AGENTAPI_EXE || process.env.ANTIGRAVITY_LS_ADDRESS ||
      process.env.ANTIGRAVITY_APP_DATA_DIR || !process.env.CODEX_RELAY_SOCKET_DIR &&
      process.env.CODEX_RELAY_CONVERSATION_RECEIPTS === '1'))
    return replyRouteFromServer('', ['--app_data_dir', process.env.ANTIGRAVITY_APP_DATA_DIR || 'antigravity']);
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
