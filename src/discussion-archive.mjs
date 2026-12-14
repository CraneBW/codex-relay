import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { replyText } from './discussion.mjs';

// SQLite is authoritative. Files are disposable copies, on the dispatching
// machine, outside the read-only project. Never take a file path from a tool.
const fileThreshold = 4000;
const safeId = /^[a-zA-Z0-9_-]{1,100}$/;

function privateDirectory(dir) {
  const stat = lstatSync(dir, { throwIfNoEntry:false });
  return stat?.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077);
}

export class DiscussionArchive {
  constructor(dataDir) {
    this.dir = resolve(dataDir, 'discussion-replies');
  }

  file(id, key, body) {
    if (typeof body !== 'string' || body.length <= fileThreshold || typeof key !== 'string') return null;
    const run = key.split('/')[0];
    if (!safeId.test(id) || !safeId.test(run) || key !== run + '/reply') return null;
    const path = join(this.dir, id + '.' + run + '.md');
    const temp = join(this.dir, '.' + randomUUID());
    try {
      mkdirSync(this.dir, { recursive:true, mode:0o700 });
      if (!privateDirectory(this.dir)) return null;
      const stat = lstatSync(path, { throwIfNoEntry:false });
      if (stat?.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) &&
          readFileSync(path, 'utf8') === body) return path;
      writeFileSync(temp, body, { flag:'wx', mode:0o600 });
      renameSync(temp, path);
      return path;
    } catch {
      try { unlinkSync(temp); } catch { /* No temporary file to remove. */ }
      return null; // A failed export must not undo the committed reply.
    }
  }

  result(task, result) {
    if (task.kind !== 'discussion' || result?.disagreement === undefined) return result;
    const body = replyText(result);
    if (body.length <= fileThreshold) return result;
    const replyKey = task.runKey + '/reply';
    return { replyKey, replyLength:body.length, replyFile:this.file(task.id, replyKey, body), ...result };
  }

  remove(id) {
    if (!safeId.test(id)) return;
    try {
      if (!privateDirectory(this.dir)) return;
      for (const name of readdirSync(this.dir)) {
        if (name.startsWith(id + '.') && name.endsWith('.md') && safeId.test(name.slice(id.length + 1, -3)))
          unlinkSync(join(this.dir, name));
      }
    } catch (error) { console.error('清理讨论文件失败', id, error.code); }
  }
}

// Native string offsets match the other JS APIs. Never split a surrogate pair.
export function textPage(body, offset) {
  const middle = i => i > 0 && i < body.length && /[\uD800-\uDBFF]/.test(body[i-1]) && /[\uDC00-\uDFFF]/.test(body[i]);
  if (offset > body.length || middle(offset)) throw Error('replyOffset 无效，请使用上一段的 nextOffset。');
  let end = Math.min(body.length, offset + 3000);
  if (middle(end)) end--;
  return { replyLength:body.length, replyOffset:offset, nextOffset:end === body.length ? null : end, text:body.slice(offset, end) };
}
