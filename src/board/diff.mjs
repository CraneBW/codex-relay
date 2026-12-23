import { $, button, copyButton, el, formatCount, openReader, sameView } from './ui.mjs';

const statuses = { add:'新增', delete:'删除', rename:'重命名', update:'修改' };
const hunkRange = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const diffHeader = /(?:diff --git |--- |\+\+\+ |index |(?:new|deleted) file mode |(?:old|new) mode |(?:rename|copy) (?:to|from) |(?:dis)?similarity index )/y;
const gitPaths = /^diff --git ("(?:[^"\\]|\\.)+"|a\/.*) ("(?:[^"\\]|\\.)+"|b\/.*)$/;
const isHunkLine = first => first === ' ' || first === '+' || first === '-';
function lineEnd(value, start) {
  const index = value.indexOf('\n', start);
  return index < 0 ? value.length : index + 1;
}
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
  const blocks = [];
  let block, oldLines = 0, newLines = 0;
  const begin = start => {
    if (block) block.diff = value.slice(block.start, start);
    block = { start, from:'', to:'', additions:0, deletions:0, headers:false };
    oldLines = newLines = 0;
    blocks.push(block);
  };
  for (let start = 0; start < value.length;) {
    const end = lineEnd(value, start);
    let textEnd = value[end - 1] === '\n' ? end - 1 : end;
    if (textEnd < end && value[textEnd - 1] === '\r') textEnd--;
    const line = value.slice(start, textEnd);
    if (line.startsWith('diff --git ')) {
      begin(start);
      const paths = gitPaths.exec(line);
      if (paths) {
        block.from = pathOf(paths[1], 'a/', roots);
        block.to = pathOf(paths[2], 'b/', roots);
      }
    } else if ((oldLines || newLines) && isHunkLine(line[0])) {
      if (line[0] !== '+') oldLines = Math.max(oldLines - 1, 0);
      if (line[0] !== '-') newLines = Math.max(newLines - 1, 0);
      if (line[0] === '+') block.additions++;
      if (line[0] === '-') block.deletions++;
    } else if (line.startsWith('--- ') && (value.startsWith('+++ ', end) || !block || block.headers)) {
      if (!block || block.headers) begin(start);
      block.headers = true;
      block.from = pathOf(line.slice(4), 'a/', roots);
    } else if (block && line.startsWith('+++ ')) block.to = pathOf(line.slice(4), 'b/', roots);
    else if (block && line.startsWith('rename to ')) {
      block.to = pathOf(line.slice(10), '', roots);
      block.kind = 'rename';
    } else if (block && line.startsWith('new file mode ')) block.kind = 'add';
    else if (block && line.startsWith('deleted file mode ')) block.kind = 'delete';
    else if (block && line.startsWith('@@ ')) {
      const range = hunkRange.exec(line);
      if (range) [oldLines, newLines] = [Number(range[1] ?? 1), Number(range[2] ?? 1)];
    }
    if (!block) begin(start);
    start = end;
  }
  if (block) block.diff = value.slice(block.start);
  return blocks.map(({ from, to, kind, additions, deletions, diff }) => ({
    path:to || from, kind:kind || (!from ? 'add' : !to ? 'delete' : from === to ? 'update' : 'rename'),
    additions, deletions, diff,
  }));
}

export const hasDiff = task => !!(task?.changedFiles?.length || task?.diff || task?.diffTruncated || task?.diffDeferred);
export const needsFileData = task => !!(task?.diffDeferred || task?.filesKey && task.filesOffset === undefined);

const parsedDiffs = new Map();
const diffCacheLimit = 16;

export function diffFiles(task) {
  const key = task.id ?? task;
  const previous = parsedDiffs.get(key);
  if (previous) parsedDiffs.delete(key);
  const { diff, cwd, worktreePath, changedFiles, filesKey } = task;
  if (previous && previous.filesKey === filesKey && previous.diff === diff && previous.cwd === cwd && previous.worktreePath === worktreePath &&
      sameView(previous.changedFiles, changedFiles)) {
    parsedDiffs.set(key, previous);
    return previous.files;
  }
  const files = parseFiles(task);
  parsedDiffs.set(key, { diff, cwd, worktreePath, changedFiles, filesKey, files });
  if (parsedDiffs.size > diffCacheLimit) parsedDiffs.delete(parsedDiffs.keys().next().value);
  return files;
}

function parseFiles(task) {
  const roots = [task.cwd, task.worktreePath].filter(Boolean);
  const reported = new Map((task.changedFiles || []).map(file => [file.path, file]));
  const files = new Map([...reported].map(([path, file]) => [path, { ...file, diff:'' }]));
  const blocks = splitDiff(task.diff || '', roots);
  for (const [index, block] of blocks.entries()) {
    const solePath = !task.filesKey && blocks.length === 1 && reported.size === 1 && reported.keys().next().value;
    const key = block.path || solePath || index;
    const existing = files.get(key);
    if (existing) {
      existing.diff += block.diff;
      if (!reported.has(key)) {
        existing.additions += block.additions;
        existing.deletions += block.deletions;
      }
    } else if (!task.filesKey) files.set(key, block);
  }
  return [...files.values()];
}

export function changeSummary(task) {
  if (task.filesKey && task.fileTotals) return task.fileTotals;
  const files = task.changedFiles?.length ? task.changedFiles : diffFiles(task);
  return {
    count: files.filter(file => file.path).length,
    added: files.reduce((sum, file) => sum + (file.additions || 0), 0),
    deleted: files.reduce((sum, file) => sum + (file.deletions || 0), 0),
  };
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

const filePainters = new WeakMap();
const readerPainters = new WeakMap();

export function resumeDiff(root) {
  for (const block of root.querySelectorAll('.diff-file')) filePainters.get(block)?.();
}

function createDiffPainter(pre, value) {
  let start = 0, oldLines = 0, newLines = 0, pending;
  const batchSize = typeof requestAnimationFrame === 'function' ? 384 : Infinity;
  return (visible, signal) => {
    if (start >= value.length || (pending && !pending.signal?.aborted)) return;
    const job = { signal };
    const batch = () => {
      const fragment = document.createDocumentFragment();
      let previous, groupStart = start;
      const append = (tone, from, to) => {
        const text = value.slice(from, to);
        fragment.append(tone ? el('span', text, 'diff-line ' + tone) : document.createTextNode(text));
      };
      for (let lines = 0; lines < batchSize && start < value.length; lines++) {
        const end = lineEnd(value, start);
        const first = value[start];
        const range = first === '@' && hunkRange.exec(value.slice(start, end));
        let tone = '';
        if (range) {
          oldLines = Number(range[1] ?? 1);
          newLines = Number(range[2] ?? 1);
          tone = 'hunk';
        } else if ((oldLines || newLines) && isHunkLine(first)) {
          if (first !== '+' && oldLines) oldLines--;
          if (first !== '-' && newLines) newLines--;
          tone = first === '+' ? 'add' : first === '-' ? 'delete' : '';
        } else {
          diffHeader.lastIndex = start;
          if (diffHeader.test(value)) tone = 'header';
        }
        if (tone !== previous && start > groupStart) {
          append(previous, groupStart, start);
          groupStart = start;
        }
        previous = tone;
        start = end;
      }
      if (groupStart < start) append(previous, groupStart, start);
      pre.append(fragment);
      if (start < value.length) {
        pending = job;
        requestAnimationFrame(() => {
          if (pending !== job) return;
          pending = undefined;
          if (!signal?.aborted && visible()) batch();
        });
      }
    };
    if (!signal?.aborted) batch();
  };
}

function paintReader(pre, value) {
  pre.replaceChildren();
  const paint = createDiffPainter(pre, value);
  readerPainters.set(pre, paint);
  paint(() => readerPainters.get(pre) === paint && $('reader').open && pre.classList.contains('diff-code'));
}

function renderFile(file, id, key, state) {
  const folds = state.diffFolds;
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
    reader.onclick = () => openReader(filename(file), file.diff, true, paintReader);
    actions.append(copyButton(file.diff, filename(file) + ' 的 Diff'), reader);
    const pre = el('pre', null, 'diff-code');
    pre.tabIndex = 0;
    pre.setAttribute('aria-label', filename(file) + ' 的 Diff');
    block.append(actions, pre);
    const render = createDiffPainter(pre, file.diff);
    const paint = () => {
      if (block.open) render(() => block.isConnected && block.open, state.diffController?.signal);
    };
    filePainters.set(block, paint);
    block.addEventListener('toggle', paint);
    paint();
  }
  block.addEventListener('toggle', () => { if (block.isConnected) folds.set(key, block.open); });
  return block;
}

export function diffEntries(task, { state, onFileWindow }) {
  const files = diffFiles(task);
  const truncated = !!task.diffTruncated;
  return [
    ...(task.filesKey ? [['file-pages', [task.filesKey, task.filesOffset, task.filesNextOffset, task.diffKey, truncated], () => {
      const nav = el('nav', null, 'file-pages');
      nav.setAttribute('aria-label','改动文件分页');
      const offset = task.filesOffset ?? 0;
      const total = task.changedFilesTotal;
      const buttonFor = (name, position) => {
        const control = button(name);
        control.disabled = position == null;
        control.onclick = () => onFileWindow?.(task, position);
        return control;
      };
      const target = el('input');
      target.type = 'number'; target.min = '1'; target.max = String(total);
      target.placeholder = '序号'; target.setAttribute('aria-label', '跳转到第几个文件');
      const jump = button('跳转');
      jump.onclick = () => {
        const n = Number(target.value);
        if (Number.isSafeInteger(n) && n > 0 && n <= total) onFileWindow?.(task, n - 1);
      };
      target.onkeydown = e => { if (e.key === 'Enter') jump.onclick(); };
      nav.append(el('span', (offset+1) + '–' + (offset+files.length) + ' / ' + total),
        buttonFor('上一页',task.filesPreviousOffset), buttonFor('下一页',task.filesNextOffset), target, jump);
      if (task.diff) {
        const reader = button(truncated ? '查看已保留的补丁' : '查看完整补丁');
        reader.onclick = () => openReader('补丁',task.diff,true,paintReader);
        nav.append(reader);
      }
      return nav;
    }]] : []),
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
      return [key, [file, id], ([value, target]) => renderFile(value, target, key, state)];
    }),
  ];
}
