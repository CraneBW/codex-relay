import { isAbsolute, relative } from 'node:path';
import { inside } from './paths.mjs';

export const maxDiffSize = 131072;
const pathEscapes = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };

function displayPath(cwd, path) {
  return isAbsolute(path) && inside(cwd, path) ? relative(cwd, path) : path;
}

function diffPath(raw, prefix = '') {
  const tab = raw.indexOf('\t');
  let path = tab < 0 ? raw : raw.slice(0, tab);
  if (path.startsWith('"') && path.endsWith('"')) {
    // Git quotes non-ASCII paths as UTF-8 octets and uses C-style escapes.
    const bytes = [...path.slice(1, -1).matchAll(/\\([0-7]{3}|.)|([^\\]+)/g)].map(([, code, text]) =>
      code?.length === 3 ? Buffer.from([parseInt(code, 8)]) : Buffer.from(text ?? pathEscapes[code] ?? code));
    path = Buffer.concat(bytes).toString();
  }
  if (path === '/dev/null') return '';
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export function diffFiles(diff, cwd) {
  const files = new Map();
  let file, oldLines = 0, newLines = 0;
  const begin = () => ({ from: '', to: '', kind: '', additions: 0, deletions: 0, headers: false });
  const finish = () => {
    if (!file?.from && !file?.to) return;
    const { from, to, additions, deletions } = file;
    const kind = file.kind || (!from ? 'add' : !to ? 'delete' : from === to ? 'update' : 'rename');
    const path = displayPath(cwd, to || from);
    files.set(path, { path, kind, additions, deletions });
  };
  for (let start = 0; start < diff.length;) {
    const offset = start;
    const newline = diff.indexOf('\n', offset);
    const end = newline < 0 ? diff.length : newline;
    start = end + 1;
    const first = diff[offset];
    if (file && (oldLines || newLines) && (first === ' ' || first === '+' || first === '-')) {
      if (first !== '+') oldLines--;
      if (first !== '-') newLines--;
      if (first === '+') file.additions++;
      if (first === '-') file.deletions++;
      continue;
    }
    const lineEnd = diff[end - 1] === '\r' ? end - 1 : end;
    if (diff.startsWith('diff --git ', offset)) {
      finish();
      file = begin(); oldLines = newLines = 0;
      const paths = /^("(?:[^"\\]|\\.)+"|a\/.*) ("(?:[^"\\]|\\.)+"|b\/.*)$/.exec(diff.slice(offset + 11, lineEnd));
      if (paths) { file.from = diffPath(paths[1], 'a/'); file.to = diffPath(paths[2], 'b/'); }
    } else if (diff.startsWith('--- ', offset)) {
      if (file?.headers) { finish(); file = undefined; }
      file ??= begin();
      file.from = diffPath(diff.slice(offset + 4, lineEnd), 'a/'); file.headers = true;
    } else if (file && diff.startsWith('+++ ', offset)) file.to = diffPath(diff.slice(offset + 4, lineEnd), 'b/');
    else if (file && diff.startsWith('rename from ', offset)) file.from = diffPath(diff.slice(offset + 12, lineEnd));
    else if (file && diff.startsWith('rename to ', offset)) {
      file.to = diffPath(diff.slice(offset + 10, lineEnd)); file.kind = 'rename';
    } else if (file && diff.startsWith('new file mode ', offset)) file.kind = 'add';
    else if (file && diff.startsWith('deleted file mode ', offset)) file.kind = 'delete';
    else if (file && diff.startsWith('@@ ', offset)) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(diff.slice(offset, lineEnd));
      if (hunk) { oldLines = Number(hunk[1] ?? 1); newLines = Number(hunk[2] ?? 1); }
    }
  }
  finish();
  return [...files.values()];
}

export function storeDiff(task, turnId, diff, changedFiles, truncated = false) {
  task.diffTurnId = turnId;
  task.diff = diff.slice(0, maxDiffSize);
  task.diffTruncated = truncated || diff.length > maxDiffSize;
  task.changedFiles = changedFiles;
}

export function recordDiff(task, turnId, diff) {
  storeDiff(task, turnId, diff, diffFiles(diff, task.cwd));
}

function filePatch(change, kind, from, to) {
  const body = typeof change.diff === 'string' ? change.diff : '';
  const headers = `--- ${kind === 'add' ? '/dev/null' : 'a/' + from}\n+++ ${kind === 'delete' ? '/dev/null' : 'b/' + to}\n`;
  if (kind === 'add' || kind === 'delete') {
    // The item payload carries raw file content for additions and deletions.
    if (!body) return headers;
    const lines = body.replace(/\n$/, '').split('\n');
    const range = `1,${lines.length}`;
    const added = kind === 'add';
    const text = lines.map(line => (added ? '+' : '-') + line).join('\n');
    return headers + `@@ -${added ? '0,0' : range} +${added ? range : '0,0'} @@\n${text}\n` +
      (body.endsWith('\n') ? '' : '\\ No newline at end of file\n');
  }
  const unified = body.replace(/\n+Moved to: [^\n]*\s*$/, '');
  if (!unified) return kind === 'rename' ? `diff --git a/${from} b/${to}\nrename from ${from}\nrename to ${to}\n` : '';
  return (/^(diff --git |--- )/.test(unified) ? '' : headers) + unified + (unified.endsWith('\n') ? '' : '\n');
}

export function recordFileChanges(task, turnId, changes, previousDiff = task.diff) {
  const sameTurn = task.diffTurnId === turnId;
  const files = new Map((sameTurn ? task.changedFiles ?? [] : []).map(file => [file.path, file]));
  let diff = sameTurn ? previousDiff ?? '' : '', truncated = sameTurn && task.diffTruncated;
  for (const change of changes) {
    if (typeof change.path !== 'string' || !change.path) continue;
    const move = change.kind?.move_path;
    const kind = move ? 'rename' : change.kind?.type ?? change.kind ?? 'update';
    const from = displayPath(task.cwd, change.path), path = move ? displayPath(task.cwd, move) : from;
    const patch = filePatch(change, kind, from, path);
    const { additions = 0, deletions = 0 } = diffFiles(patch, task.cwd)[0] ?? {};
    if (move) files.delete(from);
    files.set(path, { path, kind, additions, deletions });
    if (patch && !truncated) {
      diff += (diff && !diff.endsWith('\n') ? '\n' : '') + patch;
      truncated = diff.length > maxDiffSize;
      if (truncated) diff = diff.slice(0, maxDiffSize);
    }
  }
  storeDiff(task, turnId, diff, [...files.values()], truncated);
}
