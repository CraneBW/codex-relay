import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { dataLockName } from '../src/paths.mjs';
import { lockDirectory } from '../src/ipc.mjs';
import { inspectDatabase } from '../src/database-diagnostics.mjs';
import { convertFilePages } from '../src/file-pages.mjs';

process.umask(0o077);
const { values } = parseArgs({ options:{ data:{type:'string'}, pack:{type:'boolean'}, expand:{type:'boolean'} } });
if (!values.data || values.pack && values.expand)
  throw Error('node scripts/file-lists.mjs --data DIR [--pack | --expand]。省略操作时只读校验。');
const directory = realpathSync(values.data);
const file = join(directory,'tasks.sqlite');
if (!lstatSync(file).isFile()) throw Error('请提供实际任务库目录。');
const change = !!(values.pack || values.expand);
const lock = change && lockDirectory(directory, dataLockName);
if (change && !lock) throw Error('任务库正在使用，请先排空并停用该入口的执行后台。');
let db;
try {
  db = new DatabaseSync(file,{ readOnly:!change });
  db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; BEGIN');
  const before = inspectDatabase(db);
  db.exec('COMMIT');
  const result = { before:before.counts, action:values.expand ? 'expand' : values.pack ? 'pack' : 'verify' };
  if (change) {
    db.exec('PRAGMA synchronous=FULL');
    result.converted = convertFilePages(db,!!values.expand);
    db.exec('BEGIN');
    result.after = inspectDatabase(db).counts;
    db.exec('COMMIT');
  }
  console.log(JSON.stringify(result));
} finally { db?.close(); if (lock) lock.close(); }
