import { $, button, copyButton, el, formatCount, openReader } from './ui.mjs';

const statuses = { add:'新增', delete:'删除', rename:'重命名', update:'修改' };
const linesOf = value => value.match(/[^\n]*\n|[^\n]+$/g) || [];
const hunkRange = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const decoder = new TextDecoder();
const escapes = { a:'\x07', b:'\b', t:'\t', n:'\n', v:'\v', f:'\f', r:'\r' };

function pathOf(value, prefix, roots) {
  let path = value.split('\t', 1)[0];
  if (path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (raw, char) => char
      ? escapes[char] ?? char
      : decoder.decode(Uint8Array.from(raw.slice(1).split('\\'), octal => parseInt(octal, 8))));
  }
  if (path === '/dev/null') return '';
  if (prefix && path.startsWith(prefix)) path = path.slice(prefix.length);
  for (const root of roots) if (path.startsWith(root + '/')) return path.slice(root.length + 1);
  return path;
}

function splitDiff(value, roots) {
  const text = linesOf(value);
  const blocks = [];
  let block, oldLines = 0, newLines = 0;
  const begin = () => {
    block = { lines:[], from:'', to:'', additions:0, deletions:0, headers:false };
    oldLines = newLines = 0;
    blocks.push(block);
  };
  for (const [index, raw] of text.entries()) {
    const line = raw.replace(/\r?\n$/, '');
    const paths = /^diff --git ("(?:[^"\\]|\\.)+"|a\/.*) ("(?:[^"\\]|\\.)+"|b\/.*)$/.exec(line);
    if (line.startsWith('diff --git ')) {
      begin();
      if (paths) {
        block.from = pathOf(paths[1], 'a/', roots);
        block.to = pathOf(paths[2], 'b/', roots);
      }
    } else if ((oldLines || newLines) && /^[ +\-]/.test(line)) {
      if (line[0] !== '+') oldLines = Math.max(oldLines - 1, 0);
      if (line[0] !== '-') newLines = Math.max(newLines - 1, 0);
      if (line[0] === '+') block.additions++;
      if (line[0] === '-') block.deletions++;
    } else if (line.startsWith('--- ') && (text[index + 1]?.startsWith('+++ ') || !block || block.headers)) {
      if (!block || block.headers) begin();
      block.headers = true;
      block.from = pathOf(line.slice(4), 'a/', roots);
    } else if (block && line.startsWith('+++ ')) block.to = pathOf(line.slice(4), 'b/', roots);
    else if (block && line.startsWith('rename to ')) {
      block.to = pathOf(line.slice(10), '', roots);
      block.kind = 'rename';
    } else if (block && line.startsWith('new file mode ')) block.kind = 'add';
    else if (block && line.startsWith('deleted file mode ')) block.kind = 'delete';
    else if (block) {
      const range = hunkRange.exec(line);
      if (range) [oldLines, newLines] = [Number(range[1] ?? 1), Number(range[2] ?? 1)];
    }
    if (!block) begin();
    block.lines.push(raw);
  }
  return blocks.map(({ from, to, kind, additions, deletions, lines }) => ({
    path:to || from, kind:kind || (!from ? 'add' : !to ? 'delete' : from === to ? 'update' : 'rename'),
    additions, deletions, diff:lines.join(''),
  }));
}

export const hasDiff = task => !!(task?.changedFiles?.length || task?.diff || task?.diffTruncated);

function diffFiles(task) {
  const roots = [task.cwd, task.worktreePath].filter(Boolean);
  const reported = new Map((task.changedFiles || []).map(file => [file.path, file]));
  const files = new Map([...reported].map(([path, file]) => [path, { ...file, diff:'' }]));
  const blocks = splitDiff(task.diff || '', roots);
  for (const [index, block] of blocks.entries()) {
    const solePath = blocks.length === 1 && reported.size === 1 && reported.keys().next().value;
    const key = block.path || solePath || index;
    const existing = files.get(key);
    if (existing) {
      existing.diff += block.diff;
      if (!reported.has(key)) {
        existing.additions += block.additions;
        existing.deletions += block.deletions;
      }
    } else files.set(key, block);
  }
  return [...files.values()];
}

export function changeSummary(task) {
  const files = task.changedFiles?.length ? task.changedFiles : diffFiles(task);
  const changes = files.reduce(([added, deleted], file) => [added + (file.additions || 0), deleted + (file.deletions || 0)], [0, 0]);
  return formatCount(files.filter(file => file.path).length) + ' 个改动文件 · +' +
    formatCount(changes[0]) + ' / -' + formatCount(changes[1]);
}

function filename(file) {
  return file.path || '未识别文件的 Diff';
}

function fileLabel(file) {
  const label = el('span', null, 'diff-file-label');
  label.append(el('code', filename(file)));
  const kind = Object.hasOwn(statuses, file.kind) && file.kind;
  if (file.path) label.append(el('span', statuses[kind] || statuses.update, 'diff-status ' + (kind || 'update')));
  label.append(el('span', '+' + formatCount(file.additions), 'diff-count-add'),
    el('span', '-' + formatCount(file.deletions), 'diff-count-delete'));
  return label;
}

function paintDiff(pre, value) {
  const spans = [];
  let oldLines = 0, newLines = 0, previous, group = [];
  for (const line of linesOf(value)) {
    let tone = '';
    const range = hunkRange.exec(line);
    if (range) {
      [oldLines, newLines] = [Number(range[1] ?? 1), Number(range[2] ?? 1)];
      tone = 'hunk';
    } else if ((oldLines || newLines) && /^[ +\-]/.test(line)) {
      if (line[0] !== '+') oldLines = Math.max(oldLines - 1, 0);
      if (line[0] !== '-') newLines = Math.max(newLines - 1, 0);
      tone = { '+':'add', '-':'delete' }[line[0]] || '';
    } else if (/^(diff --git |--- |\+\+\+ |index |(?:new|deleted) file mode |(?:old|new) mode |(?:rename|copy) (?:to|from) |(?:dis)?similarity index )/.test(line)) tone = 'header';
    if (tone !== previous && group.length) {
      spans.push(el('span', group.join(''), 'diff-line ' + previous));
      group = [];
    }
    group.push(line);
    previous = tone;
  }
  if (group.length) spans.push(el('span', group.join(''), 'diff-line ' + previous));
  pre.replaceChildren(...spans);
}

function renderFile(file, id, key, folds) {
  const block = el('details', null, 'diff-file');
  block.id = id;
  block.dataset.scrollAnchor = '';
  block.open = folds.get(key) ?? id === 'diff-file-0';
  const heading = el('summary');
  heading.append(fileLabel(file));
  block.append(heading);
  if (!file.diff) block.append(el('p', '暂无此文件的 Diff 正文。', 'diff-note'));
  else {
    const actions = el('div', null, 'code-actions diff-actions');
    const reader = button('独立阅读', 'text-control');
    reader.setAttribute('aria-label', '独立阅读 ' + filename(file) + ' 的 Diff');
    reader.setAttribute('aria-haspopup', 'dialog');
    reader.setAttribute('aria-controls', 'reader');
    reader.onclick = () => openReader(filename(file), file.diff, true, paintDiff);
    actions.append(copyButton(file.diff, filename(file) + ' 的 Diff'), reader);
    const pre = el('pre', null, 'diff-code');
    pre.tabIndex = 0;
    pre.setAttribute('aria-label', filename(file) + ' 的 Diff');
    block.append(actions, pre);
    const paint = () => { if (block.open && !pre.firstChild) paintDiff(pre, file.diff); };
    block.addEventListener('toggle', paint);
    paint();
  }
  block.addEventListener('toggle', () => { if (block.isConnected) folds.set(key, block.open); });
  return block;
}

export function diffEntries(task, { state }) {
  const files = diffFiles(task);
  const truncated = !!task.diffTruncated;
  return [
    ['diff-index', { files:files.map(({ diff, ...file }) => file), truncated }, data => {
      const root = el('section', null, 'content-block');
      root.append(el('h3', '改动文件'));
      if (data.truncated) root.append(el('p', 'Diff 已截断。下方只显示已保留的内容。', 'diff-note warning'));
      const list = el('ul', null, 'diff-index');
      data.files.forEach((file, index) => {
        const id = 'diff-file-' + index;
        const row = el('li'), jump = button(null, 'diff-jump');
        jump.setAttribute('aria-controls', id);
        jump.append(fileLabel(file));
        jump.onclick = () => {
          const block = $(id);
          block.open = true;
          block.querySelector('summary').focus({ preventScroll:true });
          block.scrollIntoView({ block:'start' });
        };
        row.append(jump);
        list.append(row);
      });
      if (data.files.length) root.append(list);
      else root.append(el('p', '暂无改动文件明细。', 'empty-note'));
      return root;
    }],
    ...files.map((file, index) => {
      const key = 'diff-' + JSON.stringify(file.path || index);
      const id = 'diff-file-' + index;
      return [key, [file, id], ([value, target]) => renderFile(value, target, key, state.diffFolds)];
    }),
  ];
}
