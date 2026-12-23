import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fingerprint } from '../scripts/dist-status.mjs';
import { copyRelease, environment, json, put, repo, seal, setVersion } from './release-fixture.mjs';

function fixture(t, { version = '9.8.7', pluginVersion = version } = {}) {
  const dir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'relay-package-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source'), out = join(dir, 'out');
  copyRelease(source);
  setVersion(source, version);
  for (const name of ['src/example.mjs', 'tests/regress.py', 'src/__pycache__/junk.pyc', 'node_modules/x/index.js',
    'integrations/gemini/personal.json','integrations/gemini/web/events.sqlite','integrations/gemini/mac/Tasks/inbox/job.json'])
    put(source, name, name);
  seal(source);
  if (pluginVersion !== version)
    put(source, 'plugin.json', JSON.stringify({ ...json(join(source, 'plugin.json')), version: pluginVersion }));
  const run = (...flags) => spawnSync(process.execPath, [join(source, 'scripts', 'package.mjs'), '--out', out, ...flags],
    { encoding: 'utf8', timeout: 20000, env: environment(dir) });
  return { dir, source, out, run };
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
    'scripts/install.mjs', 'scripts/run-node.sh', 'src/example.mjs','integrations/gemini/stage.mjs',
    'integrations/gemini/arch/relay_mcp.py','integrations/gemini/web/client.mjs','docs/relay-incidents.md'])
    assert.ok(listing.includes('codex-relay/' + expected), expected);
  assert.ok(listing.every(n => n.startsWith('codex-relay/')));
  assert.ok(!listing.some(n => /personal\.json|events\.sqlite|inbox\/job\.json/.test(n)));
  assert.ok(!listing.some(n => /tests\/|node_modules\/|__pycache__/.test(n)), listing.join('\n'));
});

test('package refuses mismatched tags, versions and stale dist', t => {
  const f = fixture(t);
  assert.match(f.run('--tag', 'v1.0.0').stderr, /标签 v1.0.0 与 package.json 的版本 v9.8.7 不一致/);
  put(f.source, 'src/example.mjs', 'changed');
  assert.match(f.run().stderr, /构建清单与当前文件不符（src\/example.mjs）/);
  const mismatch = fixture(t, { pluginVersion: '1.0.0' });
  assert.match(mismatch.run().stderr, /plugin.json 的版本 1.0.0 必须与 package.json 的版本 9.8.7 一致/);
});

test('service installers retain a verified release independently of the checkout and ignore local queues', t => {
  const f=fixture(t);
  const stage=()=>spawnSync(process.execPath,[join(f.source,'scripts/service-runtime.mjs')],
    {encoding:'utf8',timeout:12000,env:environment(f.dir)});
  const first=stage();
  assert.equal(first.status,0,first.stderr);
  const {root,buildId}=JSON.parse(first.stdout);
  assert.ok(root.includes(buildId));
  assert.equal(json(join(root,'dist/runtime-manifest.json')).buildId,buildId);
  assert.equal(JSON.parse(stage().stdout).root,root);
  assert.throws(()=>readFileSync(join(root,'integrations/gemini/personal.json')), {code:'ENOENT'});
  appendFileSync(join(root,'scripts/relay.mjs'),'\n// modified on disk');
  assert.notEqual(stage().status,0);
  rmSync(f.source,{recursive:true});
  assert.equal(json(join(root,'dist/runtime-manifest.json')).buildId,buildId);
});

test('a clean build catches missing direct and lazy dependencies of an unbundled host entry', t => {
  const f = fixture(t);
  rmSync(join(f.source, 'dist'), { recursive: true });
  symlinkSync(join(repo, 'node_modules/esbuild'), join(f.source, 'node_modules/esbuild'), 'dir');
  appendFileSync(join(f.source, 'scripts/handoff.mjs'), "\nimport './hook-dependency.mjs';\n");
  put(f.source, 'scripts/hook-dependency.mjs', [
    "import './missing-direct.mjs';",
    "export async function later() { return import('./missing-lazy.mjs'); }",
  ].join('\n'));
  const caller = join(f.dir, 'outside-checkout');
  mkdirSync(caller);
  const result = spawnSync(process.execPath, [join(f.source, 'scripts/build.mjs')], {
    cwd: caller, encoding: 'utf8', timeout: 30000, env: environment(f.dir),
  });
  assert.ok(result.status > 0, result.error?.message || result.stdout);
  assert.match(result.stderr, /Could not resolve .*missing-direct\.mjs/);
  assert.match(result.stderr, /Could not resolve .*missing-lazy\.mjs/);
});

test('a source build requires the recovery CLI and target-side writer before sealing the release', t => {
  for (const file of ['scripts/recovery.mjs', 'src/target-runner.cjs']) {
    const f = fixture(t);
    rmSync(join(f.source, file));
    assert.throws(() => seal(f.source), error => error.message.includes(file));
  }
});

test('a host descriptor that names a missing hook cannot be sealed or packaged', t => {
  const f = fixture(t);
  const hooks = json(join(f.source, 'hooks.json'));
  hooks['codex-relay-context'].Stop[0].command = '/bin/sh ./scripts/run-node.sh ./scripts/missing-stop.mjs';
  put(f.source, 'hooks.json', JSON.stringify(hooks));
  assert.throws(() => seal(f.source), /hooks\.json.*missing-stop\.mjs/);
  const denied = f.run();
  assert.ok(denied.status > 0);
  assert.match(denied.stderr, /hooks\.json.*missing-stop\.mjs/);
});
