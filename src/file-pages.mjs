import { createHash, randomUUID } from 'node:crypto';

export const pageSize = 128;
const previewSize = 16;
const pageLimit = 48 * 1024;

export function createFilePages(db) {
  db.exec('CREATE TABLE IF NOT EXISTS task_file_pages (' +
    'task_id TEXT NOT NULL, page_index INTEGER NOT NULL, files_key TEXT NOT NULL, body TEXT NOT NULL,' +
    'digest TEXT NOT NULL, PRIMARY KEY(task_id,page_index)) WITHOUT ROWID');
}
const digest = (task, index, text) => createHash('sha256')
  .update(JSON.stringify([task.id,task.filesKey,index])).update(text).digest('hex');
const clear = task => {
  delete task.filesKey;
  delete task.changedFilesTotal;
  delete task.fileTotals;
};
const summary = files => files.reduce((total,file) => {
  total.count++;
  if (Number.isFinite(file?.additions)) total.added += file.additions;
  if (Number.isFinite(file?.deletions)) total.deleted += file.deletions;
  return total;
}, { count:0, added:0, deleted:0 });
const error = task => Error('文件清单不完整或校验失败，请核对任务存档 · id=' + task.id);
const preview = task => JSON.stringify([task.changedFilesTotal,task.fileTotals,task.changedFiles]);

// The small preview and the new generation of pages commit together with
// notices and the primary patch. Raw paths stay in the user's own task DB.
export class FilePages {
  #previous = new WeakMap();
  #get; #insert; #delete; #count;
  constructor(db) { this.db = db; }

  remember(task) {
    if (task.filesKey) this.#previous.set(task, { key:task.filesKey, preview:preview(task) });
    else this.#previous.delete(task);
  }

  prepare(task, live) {
    const previous = this.#previous.get(live);
    // An equivalent detached preview keeps its generation. Only storeDiff or a
    // complete worktree snapshot can explicitly invalidate it. Reject partial
    // edits and stale copies before deleting a single page.
    if (task.filesKey || task.changedFilesTotal != null || task.fileTotals != null) {
      if (!previous || previous.key !== task.filesKey || previous.preview !== preview(task)) throw error(task);
      return false;
    }
    if (previous) {
      this.remove(task.id);
      clear(task);
    }
    const files = task.changedFiles;
    if (!Array.isArray(files) || files.length <= pageSize) return !!previous;
    task.filesKey = randomUUID();
    task.changedFilesTotal = files.length;
    task.fileTotals = summary(files);
    task.changedFiles = files.slice(0, previewSize);
    const insert = this.#insert ??= this.db.prepare(
      'INSERT INTO task_file_pages(task_id,page_index,files_key,body,digest) VALUES(?,?,?,?,?)');
    for (let offset = 0; offset < files.length; offset += pageSize) {
      const index = offset / pageSize;
      const text = JSON.stringify(files.slice(offset,offset + pageSize));
      insert.run(task.id,index,task.filesKey,text,digest(task,index,text));
    }
    return true;
  }

  remove(id) {
    (this.#delete ??= this.db.prepare('DELETE FROM task_file_pages WHERE task_id=?')).run(id);
  }

  #chunk(task, index) {
    const row = (this.#get ??= this.db.prepare(
      'SELECT body,digest,files_key FROM task_file_pages WHERE task_id=? AND page_index=?')).get(task.id,index);
    if (!row || row.files_key !== task.filesKey || digest(task,index,row.body) !== row.digest) throw error(task);
    const files = JSON.parse(row.body);
    const count = Math.min(pageSize,task.changedFilesTotal - index * pageSize);
    if (!Array.isArray(files) || files.length !== count) throw error(task);
    return files;
  }

  read(task, key, offset, backwards = false) {
    if (!task.filesKey || key !== task.filesKey) throw Error('文件清单版本已变化，请查看任务的最新 filesKey。');
    const total = task.changedFilesTotal;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= total) throw Error('文件清单位置超出范围。');
    const chunk = this.#chunk(task,Math.floor(offset / pageSize));
    const files = [];
    let bytes = 0;
    for (let i = offset % pageSize; i < chunk.length; i++) {
      bytes += Buffer.byteLength(JSON.stringify(chunk[i])) + 1;
      if (bytes > pageLimit && files.length) break;
      files.push(chunk[i]);
    }
    const end = offset + files.length;
    let previousOffset;
    if (backwards && offset) {
      const index = Math.floor((offset - 1) / pageSize);
      const prior = offset % pageSize ? chunk : this.#chunk(task,index);
      let size = 0;
      previousOffset = index * pageSize;
      for (let i = 0; i < offset - index * pageSize; i++) {
        const length = Buffer.byteLength(JSON.stringify(prior[i])) + 1;
        if (size && size + length > pageLimit) { previousOffset = index * pageSize + i; size = 0; }
        size += length;
      }
    }
    return { id:task.id, filesKey:key, filesOffset:offset, changedFiles:files, changedFilesTotal:total,
      previousOffset, nextOffset:end < total ? end : null };
  }

  full(task, verifyOnly = false) {
    if (!task.filesKey) return task.changedFiles;
    const n = task.changedFilesTotal;
    if (!Number.isSafeInteger(n) || n <= pageSize || !Array.isArray(task.changedFiles) ||
        task.changedFiles.length !== previewSize) throw error(task);
    const pages = (this.#count ??= this.db.prepare(
      'SELECT count(*) AS n FROM task_file_pages WHERE task_id=?')).get(task.id).n;
    if (pages !== Math.ceil(n / pageSize)) throw error(task);
    const files = [];
    let added = 0, deleted = 0;
    for (let index = 0; index < pages; index++) {
      const chunk = this.#chunk(task,index);
      if (!index && JSON.stringify(chunk.slice(0,previewSize)) !== JSON.stringify(task.changedFiles)) throw error(task);
      const totals = summary(chunk);
      added += totals.added;
      deleted += totals.deleted;
      if (!verifyOnly) files.push(...chunk);
    }
    if (task.fileTotals?.count !== n || task.fileTotals.added !== added || task.fileTotals.deleted !== deleted)
      throw error(task);
    return files;
  }
}

// Offline rollback expands the original JSON representation. One transaction
// covers the complete conversion. Verification never needs the user workspace.
export function convertFilePages(db, expand = false) {
  const pages = new FilePages(db);
  const report = { tasks:0, files:0 };
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_file_pages' AND type='table'").get()) {
      const detached = db.prepare("SELECT id FROM tasks WHERE json_type(body,'$.filesKey') IS NOT NULL OR " +
        "json_type(body,'$.changedFilesTotal') IS NOT NULL LIMIT 1").get();
      if (detached) throw error(detached);
    }
    createFilePages(db);
    const ids = db.prepare(expand ?
      "SELECT id FROM tasks WHERE json_type(body,'$.filesKey')='text'" :
      "SELECT id FROM tasks WHERE json_array_length(body,'$.changedFiles')>? AND json_type(body,'$.filesKey') IS NULL")
      .all(...(expand ? [] : [pageSize]));
    const get = db.prepare('SELECT body FROM tasks WHERE id=?');
    const update = db.prepare('UPDATE tasks SET body=? WHERE id=?');
    for (const {id} of ids) {
      const task = JSON.parse(get.get(id).body);
      if (task.id !== id) throw error(task);
      if (expand) {
        task.changedFiles = pages.full(task);
        clear(task);
        pages.remove(id);
      } else {
        const original = task.changedFiles;
        if (!pages.prepare(task, task) || JSON.stringify(original) !== JSON.stringify(pages.full(task))) throw error(task);
      }
      report.tasks++;
      report.files += task.changedFilesTotal ?? task.changedFiles.length;
      update.run(JSON.stringify(task),id);
    }
    if (expand) {
      if (db.prepare('SELECT 1 FROM task_file_pages LIMIT 1').get()) throw Error('存在未关联的清单页，转换已回滚。');
      db.exec('DROP TABLE task_file_pages');
    }
    db.exec('COMMIT');
    return report;
  } catch (failure) {
    try { db.exec('ROLLBACK'); } catch { /* preserve original conversion error */ }
    throw failure;
  }
}
