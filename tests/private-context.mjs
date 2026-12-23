// Import before any Relay modules. paths.mjs resolves the endpoint on first import.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after } from 'node:test';

export const directory = realpathSync(mkdtempSync('/tmp/relay-context-'));
after(() => rmSync(directory, { recursive:true, force:true }));
process.env.CODEX_RELAY_SOCKET_DIR = directory;

const file = join(directory, 'context.key');
export function issueFixtureKey(resolved, rotate = false) {
  // Only write the file under this test's directory, even if an import moves.
  assert.equal(resolved, file);
  writeFileSync(file, randomBytes(32), { mode:0o600, flag:rotate ? 'w' : 'wx' });
}
