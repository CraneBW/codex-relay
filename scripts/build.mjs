import { build } from 'esbuild';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { buildInputHashes, unbundledEntries, writeDistManifest } from './dist-status.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const plugin = JSON.parse(await readFile('plugin.json', 'utf8'));
if (!version || plugin.version !== version) {
  throw Error(`plugin.json 的版本 ${plugin.version} 必须与 package.json 的版本 ${version} 一致。`);
}
// Resolve the static and lazy import graphs of the files the host runs directly.
// This catches a missing helper even on a clean rebuild that has no prior manifest.
await build({ absWorkingDir: root, entryPoints: unbundledEntries, bundle: true, platform: 'node', format: 'esm',
  target: 'node22', outdir: 'dist', write: false });
const inputs = buildInputHashes(root);
await mkdir('dist', { recursive: true });
const zodLocales = {
  name:'zod-locales',
  setup(plugin) {
    plugin.onLoad({ filter:/[\\/]node_modules[\\/]zod[\\/]v4[\\/]locales[\\/][^\\/]+\.js$/ }, ({ path }) => {
      if (/[\\/](?:index|en|zh-CN)\.js$/.test(path)) return;
      return { contents:'export { default } from "./en.js";', resolveDir:dirname(path) };
    });
  },
};
const server = await build({ absWorkingDir: root, entryPoints: ['src/server.mjs'], bundle: true, platform: 'node', format: 'cjs',
  target: 'node22', outfile: 'dist/server.cjs', minify: true, legalComments: 'eof', metafile: true, plugins:[zodLocales] });
const entry = await build({ absWorkingDir:root, entryPoints:['src/entry-mcp.mjs'], bundle:true, platform:'node', format:'cjs',
  // Emit escaped strings so the SDK's SSE delimiters survive whitespace checks.
  target:'node22', supported:{'template-literal':false}, outfile:'dist/entry.cjs', minify:true, legalComments:'eof', metafile:true, plugins:[zodLocales] });
const dsh = await build({ absWorkingDir: root, entryPoints:['src/dsh.mjs'], bundle:true, platform:'node', format:'esm',
  target:'node22', outfile:'dist/dsh.mjs', minify:true, legalComments:'eof', metafile:true, plugins:[zodLocales] });
await build({ absWorkingDir:root, entryPoints:['src/dsh-client.mjs'], platform:'browser', bundle:true, format:'cjs',
  target:'es2022', outfile:'dist/dsh-client.js', external:['react', 'react-dom'],
  banner:{ js:'window.__ModuleLoader__.load({ id:"codex-relay", factory(require) { const module = { exports:{} };' },
  footer:{ js:'return module.exports; } });' } });
const desktopNotice = await build({ absWorkingDir:root, entryPoints:['src/desktop-entry.mjs'], bundle:true, platform:'node',
  format:'cjs', target:'node22', minify:true, outfile:'dist/desktop-notice.cjs', metafile:true,
  external:['bufferutil','utf-8-validate'], legalComments:'eof' });
const ui = await build({ absWorkingDir: root, entryPoints: ['src/board.mjs'], bundle: true, platform: 'browser',
  target: 'es2022', format: 'iife', outdir: 'dist', write: false, minify: true, legalComments: 'eof', metafile: true, plugins:[zodLocales],
  loader: { '.woff2': 'dataurl' } });
const html = await readFile('src/board.html', 'utf8');
const css = ui.outputFiles.find(file => file.path.endsWith('.css')).text;
const js = ui.outputFiles.find(file => file.path.endsWith('.js')).text;
await writeFile('dist/board.html', html
  .replace('<!-- styles -->', () => '<style>' + css.replace(/<\/style/gi, '<\\/style') + '</style>')
  .replace('<!-- application -->', () => '<script>' + js.replace(/<\/script/gi, '<\\/script') + '</script>'));

const bundled = new Set();
for (const { metafile } of [server, entry, dsh, desktopNotice, ui]) {
  for (const f of Object.keys(metafile.inputs)) {
    const match = f.match(/^(.*node_modules\/)((?:@[^/]+\/)?[^/]+)/);
    if (match) bundled.add(match[0]);
  }
}
const notices = [];
for (const dir of [...bundled].sort()) {
  const pkg = JSON.parse(await readFile(dir + '/package.json', 'utf8'));
  const files = (await readdir(dir)).filter(f => /^(license|licence|copying|notice)([.-].*)?$/i.test(f)).sort();
  const texts = await Promise.all(files.map(f => readFile(dir + '/' + f, 'utf8')));
  notices.push(pkg.name + ' ' + pkg.version + ' · ' + (pkg.license || '') + '\n' + texts.join('\n'));
}
await writeFile('dist/THIRD-PARTY-NOTICES.txt', notices.join('\n\n'));
writeDistManifest(root, inputs);
