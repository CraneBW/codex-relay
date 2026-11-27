import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildInputHashes, fingerprint, writeDistManifest } from '../scripts/dist-status.mjs';

function fixture(t, { version = '9.8.7', pluginVersion = version } = {}) {
  const dir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'relay-package-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source'), out = join(dir, 'out');
  const put = (name, value = name) => {
    const file = join(source, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  for (const name of ['mcp_config.json', 'hooks.json', 'rules/AGENTS.md', 'skills/example/SKILL.md', 'sidecars/events/worker.mjs',
    'src/example.mjs', 'dist/server.cjs', 'dist/board.html', 'package-lock.json', 'README.md', 'README.en.md',
    'docs/demo/01-cover.png', 'tests/regress.py', 'src/__pycache__/junk.pyc', 'node_modules/x/index.js']) put(name);
  put('package.json', JSON.stringify({ version }));
  put('plugin.json', JSON.stringify({ version: pluginVersion }));
  for (const name of ['package.mjs', 'dist-status.mjs', 'install.mjs', 'build.mjs', 'run-node.sh'])
    cpSync(fileURLToPath(new URL('../scripts/' + name, import.meta.url)), join(source, 'scripts', name));
  writeDistManifest(source, buildInputHashes(source));
  const run = (...flags) => spawnSync(process.execPath, [join(source, 'scripts', 'package.mjs'), '--out', out, ...flags],
    { encoding: 'utf8', timeout: 20000 });
  return { source, out, put, run };
}

test('package writes a versioned archive with the install payload and a matching checksum', t => {
  const f = fixture(t);
  const result = f.run('--tag', 'v9.8.7');
  assert.equal(result.status, 0, result.stderr);
  const archive = join(f.out, 'codex-relay-v9.8.7.tar.gz');
  const [hash, name] = readFileSync(archive + '.sha256', 'utf8').trim().split(/\s+/);
  assert.equal(name, 'codex-relay-v9.8.7.tar.gz');
  assert.equal(hash, fingerprint(archive));
  const listing = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' }).stdout.split('\n').filter(n => n && !n.endsWith('/'));
  for (const expected of ['plugin.json', 'README.en.md', 'docs/demo/01-cover.png', 'dist/build-manifest.json',
    'scripts/install.mjs', 'scripts/run-node.sh', 'src/example.mjs'])
    assert.ok(listing.includes('codex-relay/' + expected), expected);
  assert.ok(listing.every(n => n.startsWith('codex-relay/')));
  assert.ok(!listing.some(n => /tests\/|node_modules\/|__pycache__/.test(n)), listing.join('\n'));
});

test('package refuses mismatched tags, versions and stale dist', t => {
  const f = fixture(t);
  assert.match(f.run('--tag', 'v1.0.0').stderr, /标签 v1.0.0 与 package.json 的版本 v9.8.7 不一致/);
  f.put('src/example.mjs', 'changed');
  assert.match(f.run().stderr, /构建清单与当前文件不符（src\/example.mjs）/);
  const mismatch = fixture(t, { pluginVersion: '1.0.0' });
  assert.match(mismatch.run().stderr, /plugin.json 的版本 1.0.0 必须与 package.json 的版本 9.8.7 一致/);
});
