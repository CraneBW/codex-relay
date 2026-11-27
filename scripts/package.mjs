// Creates the release archive that README's installation section describes:
// codex-relay-v<version>.tar.gz with a top-level codex-relay/ directory, plus a SHA-256 checksum file.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { distStatus, fingerprint } from './dist-status.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// Keep in sync with the payload that scripts/install.mjs copies.
const entries = ['plugin.json', 'mcp_config.json', 'hooks.json', 'rules', 'skills', 'sidecars', 'dist', 'src', 'scripts',
  'package.json', 'package-lock.json', 'README.md'];
const optional = ['README.en.md', 'docs/demo'];
const { values: args } = parseArgs({ options: { out: { type: 'string' }, tag: { type: 'string' } } });

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const plugin = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
if (plugin.version !== version) throw Error(`plugin.json 的版本 ${plugin.version} 必须与 package.json 的版本 ${version} 一致。`);
if (args.tag !== undefined && args.tag !== 'v' + version) throw Error(`标签 ${args.tag} 与 package.json 的版本 v${version} 不一致。`);
const { missing, changed } = distStatus(root);
if (missing.length || changed.length)
  throw Error('构建清单与当前文件不符（' + [...missing, ...changed].join('、') + '）。请先运行 npm run build。');

function files(path) {
  const info = lstatSync(path);
  if (info.isFile()) return [relative(root, path)];
  if (!info.isDirectory()) throw Error('发布包不能包含非普通文件 ' + path);
  return readdirSync(path).filter(name => name !== '__pycache__' && name !== '.DS_Store' && !name.startsWith('._'))
    .sort().flatMap(name => files(join(path, name)));
}

const names = [...entries, ...optional.filter(name => existsSync(join(root, name)))].flatMap(name => {
  if (!existsSync(join(root, name))) throw Error('发布包缺少 ' + name);
  return files(join(root, name));
});
const out = resolve(args.out || join(root, 'release'));
const archiveName = `codex-relay-v${version}.tar.gz`;
const archive = join(out, archiveName);
const stage = mkdtempSync(join(tmpdir(), 'codex-relay-release-'));
try {
  for (const name of names) {
    const target = join(stage, 'codex-relay', name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, name), target, { preserveTimestamps: true });
  }
  mkdirSync(out, { recursive: true });
  const tar = spawnSync('tar', ['-czf', archive, '-C', stage, 'codex-relay'], { encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (tar.error || tar.status !== 0) throw Error('tar 打包失败 · ' + (tar.error?.message || tar.stderr));
} finally { rmSync(stage, { recursive: true, force: true }); }
const checksum = archive + '.sha256';
writeFileSync(checksum, `${fingerprint(archive)}  ${archiveName}\n`);
console.log(`发布包 ${archive}\n校验和 ${basename(checksum)} · ${names.length} 个文件`);
