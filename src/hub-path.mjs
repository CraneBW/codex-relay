import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const globalLimit = 64;
export function hubRoot() {
  const override = process.env.CODEX_RELAY_HUB;
  if (override && !isAbsolute(override)) throw Error('CODEX_RELAY_HUB 须为绝对路径。');
  return override ? resolve(override) : join(homedir(), '.local', 'state', 'codex-relay-hub');
}
export const sharedTrees = () => join(hubRoot(), 'worktrees');
