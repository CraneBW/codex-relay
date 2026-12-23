// Recreate a skewed history from aggregate counts only. No paths, prompts,
// titles, keys, timestamps, conversation IDs or database copies are needed.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

process.umask(0o077);
const src = file => pathToFileURL(resolve(process.argv[2] || '.', 'src', file)).href;
const { Store } = await import(src('store.mjs'));
const { convertFilePages } = await import(src('file-pages.mjs'));
const { initializeSchema } = await import(src('store-schema.mjs'));
const root = realpathSync(mkdtempSync('/tmp/relay-shape-'));
const path = join(root, 'tasks.sqlite');
const rounds = Number(process.argv[3] || 5);
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 100);
const bucket = (count, total) => Array.from({ length:count }, (_, i) =>
  Math.floor(total / count) + Number(i < total % count));
const counts = [
  ...bucket(51,0), ...bucket(42,706), ...bucket(4,930),
  ...bucket(10,766222), ...bucket(6,903020), 152023,
];
const origin = randomUUID();
const stamp = new Date().toISOString();
const digest = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const stats = samples => {
  const sorted = [...samples].sort((a,b)=>a-b);
  const pick = f => sorted[Math.ceil(f * sorted.length)-1];
  return { n:samples.length, p50:pick(.5), p95:pick(.95), max:pick(1) };
};
const originals = new Map();
let largest;
function seed(db) {
  initializeSchema(db);
  const add = db.prepare('INSERT INTO tasks(id,origin,request_key,body) VALUES(?,?,?,?)');
  for (const n of counts) {
    const id = randomUUID();
    const changedFiles = Array.from({length:n},(_,index)=>({
      path:'src/' + 'x'.repeat(60) + '/数据/' + String(index).padStart(6, '0') + '.ts',
      kind:'update', additions:index % 4, deletions:index % 2,
    }));
    const task = { id,origin,requestKey:id,kind:'execution',mode:'write',cwd:root,title:'files',goal:'fixture',
      commands:[],events:[],created:stamp,updated:stamp,status:'done',changedFiles };
    add.run(id,origin,id,JSON.stringify(task));
    originals.set(id,digest(changedFiles));
    if (n===152023) largest=id;
  }
}

function run() {
  const db = new DatabaseSync(path);
  try { seed(db); } finally { db.close(); }
  const report = { platform:process.platform, node:process.version, tasks:counts.length,
    entries:counts.reduce((a,b)=>a+b,0), largest:Math.max(...counts) };
  const starts = [], details = [], writes = [];
  let pages = 0, read = 0;
  for (let round=0;round<=rounds;round++) {
    global.gc?.();
    const start = performance.now();
    const store = new Store(root);
    const elapsed = performance.now() - start;
    if (round===0) report.migrationMs=elapsed;
    else starts.push(elapsed);
    try {
      assert.equal(store.tasks.size,114);
      const live = store.tasks.get(largest);
      const detailStart = performance.now();
      const board = store.board({ selected:largest, includeDiff:false });
      details.push(performance.now()-detailStart);
      const selected = board.selected;
      assert.equal(selected.changedFilesCount,report.largest);
      assert.equal(selected.changedFilesPreview,true);
      report.detailBytes=Buffer.byteLength(JSON.stringify(selected));
      assert(report.detailBytes < 64 * 1024);
      if (round===0) {
        for (const task of store.tasks.values()) {
          if (!task.filesKey) {
            assert.equal(digest(task.changedFiles),originals.get(task.id));
            read += task.changedFiles.length;
            continue;
          }
          const rows = [];
          let offset = 0;
          while (offset != null) {
            const page = store.fileLists.read(task,task.filesKey,offset);
            assert(page.changedFiles.length && page.changedFiles.length<=128);
            assert(page.nextOffset===null || page.nextOffset===offset+page.changedFiles.length);
            rows.push(...page.changedFiles);
            pages++;
            offset=page.nextOffset;
          }
          read += rows.length;
          assert.equal(digest(rows),originals.get(task.id));
        }
        assert.equal(read,report.entries);
        const fileKey=live.filesKey;
        store.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
        for (let n=0;n<21;n++) {
          live.current='fixture '+n;
          const t=performance.now();
          store.persist(live);
          writes.push(performance.now()-t);
          assert.equal(live.filesKey,fileKey);
        }
        report.walBytesPerUpdate=statSync(path+'-wal').size / writes.length;
      }
    } finally { store.close(); }
  }
  const copy = new DatabaseSync(path);
  try {
    const started=performance.now();
    const result=convertFilePages(copy,true);
    report.rollbackMs=performance.now()-started;
    assert.deepEqual(result,{ tasks:21, files:1822195 });
    for(const row of copy.prepare('SELECT id,body FROM tasks').iterate()) {
      assert.equal(digest(JSON.parse(row.body).changedFiles), originals.get(row.id));
      originals.delete(row.id);
    }
    assert.equal(originals.size,0);
  } finally { copy.close(); }
  console.log(JSON.stringify({ ...report, read, pages, reopenMs:stats(starts), boardMs:stats(details),
    stableListUpdateMs:stats(writes), exactRoundTrip:true }));
}

try { run(); } finally { rmSync(root,{ recursive:true,force:true }); }
