// Package the exact bytes verified by the installer. The archive contains one
// top-level codex-relay directory and can be installed without npm dependencies.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fingerprint, provenanceName, runtimeManifest, verifiedPayload } from './dist-status.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values: args } = parseArgs({ options: { out: { type: 'string' }, tag: { type: 'string' } } });
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const plugin = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
if (plugin.version !== version) throw Error(`plugin.json 的版本 ${plugin.version} 必须与 package.json 的版本 ${version} 一致。`);
if (args.tag !== undefined && args.tag !== 'v' + version) throw Error(`标签 ${args.tag} 与 package.json 的版本 v${version} 不一致。`);
const release = verifiedPayload(root);
const out = resolve(args.out || join(root, 'release'));
const archiveName = `codex-relay-v${version}.tar.gz`;
const archive = join(out, archiveName);
const stage = mkdtempSync(join(tmpdir(), 'codex-relay-release-'));
try {
  const tree = join(stage, 'codex-relay');
  for (const [name, hash] of Object.entries(release.files)) {
    const target = join(tree, name);
    mkdirSync(dirname(target), { recursive: true });
    if (name === runtimeManifest) writeFileSync(target, release.manifestText);
    else cpSync(join(root, name), target);
    if (fingerprint(target) !== hash) throw Error('打包时文件已更改 · ' + name);
  }
  const { buildId, commit } = release;
  writeFileSync(join(tree, provenanceName), JSON.stringify({ version, buildId, commit }, null, 2) + '\n');
  // Only packaged manifests require provenance; the reproducible source build has
  // no dependency on the commit that will eventually contain its generated dist.
  const sealed = { ...JSON.parse(release.manifestText), provenanceSha256: fingerprint(join(tree, provenanceName)) };
  writeFileSync(join(tree, runtimeManifest), JSON.stringify(sealed, null, 2) + '\n');
  verifiedPayload(tree);
  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(out, '.package-'));
  try {
    const result = spawnSync('python3', [join(tree, 'scripts/release-archive.py'), tree, join(work, archiveName)],
      { encoding: 'utf8' });
    if (result.error || result.status !== 0) throw Error('打包失败 · ' + (result.error?.message || result.stderr));
    const checksum = fingerprint(join(work, archiveName));
    writeFileSync(join(work, archiveName + '.sha256'), `${checksum}  ${archiveName}\n`);
    renameSync(join(work, archiveName), archive);
    renameSync(join(work, archiveName + '.sha256'), archive + '.sha256');
  } finally { rmSync(work, { recursive: true, force: true }); }
  console.log(`发布包 ${archive}\n校验和 ${basename(archive)}.sha256 · buildId ${buildId}`);
} finally { rmSync(stage, { recursive: true, force: true }); }
