import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInputHashes, writeDistManifest } from '../scripts/dist-status.mjs';

export const repo = fileURLToPath(new URL('../', import.meta.url));
export const json = path => JSON.parse(readFileSync(path, 'utf8'));

export function put(root, name, value) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
  return path;
}

export function seal(root) {
  writeDistManifest(root, buildInputHashes(root));
}

// Give each subprocess its own home, Codex index, task database and socket.
export function environment(dir) {
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  return {
    HOME: home, PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    TMPDIR: dir, CODEX_HOME: join(home, '.codex'),
    CODEX_RELAY_DATA: join(dir, 'data'), CODEX_RELAY_SOCKET_DIR: join(dir, 'socket'),
    CODEX_RELAY_CODEX: '/usr/bin/false', CODEX_RELAY_AGENTAPI: '/usr/bin/false',
    CODEX_RELAY_RETENTION_DAYS: '0',
  };
}

export function success(result) {
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return result.stdout;
}

export function copyRelease(root) {
  for (const name of ['scripts', 'src', 'dist', 'sidecars', 'rules', 'skills', 'docs', 'integrations/gemini',
    'plugin.json', 'cordis.patch.yml', 'mcp_config.json', 'hooks.json', 'package.json', 'package-lock.json', 'README.md', 'README.en.md']) {
    cpSync(join(repo, name), join(root, name), { recursive: true });
  }
}

export function setVersion(root, version) {
  for (const name of ['package.json', 'package-lock.json', 'plugin.json']) {
    const value = json(join(root, name));
    value.version = version;
    if (value.packages?.['']) value.packages[''].version = version;
    put(root, name, JSON.stringify(value, null, 2) + '\n');
  }
}
