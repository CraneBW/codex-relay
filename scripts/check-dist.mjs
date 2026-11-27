// Fails when dist/ does not match the committed sources, so CI catches a forgotten `npm run build`.
import { fileURLToPath } from 'node:url';
import { distStatus } from './dist-status.mjs';

const { missing, changed } = distStatus(fileURLToPath(new URL('../', import.meta.url)));
if (missing.length || changed.length) {
  console.error('dist 与源码不一致：' + [...missing.map(p => p + '（缺失）'), ...changed].join('、') + '。请运行 npm run build 并提交 dist/。');
  process.exit(1);
}
console.log('dist 与源码一致。');
