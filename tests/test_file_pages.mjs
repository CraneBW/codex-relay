import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { initializeSchema } from '../src/store-schema.mjs';
import { inspectDatabase } from '../src/database-diagnostics.mjs';
import { recordFileChanges, storeDiff } from '../src/diffs.mjs';
import { changeSummary, diffFiles } from '../src/board/diff.mjs';
import { conversationReceipt } from '../src/receipts.mjs';
import { reviewPacket } from '../src/terminal-guide.mjs';
import { convertFilePages } from '../src/file-pages.mjs';
import { lockDirectory } from '../src/ipc.mjs';
import { dataLockName } from '../src/paths.mjs';

const temp = realpathSync(mkdtempSync('/tmp/relay-file-test-'));
process.env.CODEX_RELAY_SOCKET_DIR=temp;
const { contextKey, sign } = await import('../src/context.mjs');
const { Supervisor } = await import('../src/supervisor.mjs');
writeFileSync(contextKey,'fixture');
test.after(()=>rmSync(temp,{recursive:true,force:true}));

const origin=randomUUID();
const paths = (n,width=0) => Array.from({length:n},(_,i) => ({
  path:'dir/long name/文件😀' + 'x'.repeat(width) + i,kind:'update',additions:2,deletions:1 }));
function draft(dir,n) {
  const id=randomUUID(), stamp=new Date().toISOString();
  return { id, origin, requestKey:id, status:'done', kind:'execution', title:'files', mode:'write', cwd:dir,
    diffTurnId:'turn', goal:'goal', events:[], commands:[], created:stamp, updated:stamp, changedFiles:paths(n) };
}
const fixture = () => realpathSync(mkdtempSync(join(temp,'case-')));
const cli = (dir,...args) => spawnSync(process.execPath,[
  fileURLToPath(new URL('../scripts/file-lists.mjs',import.meta.url)),'--data',dir,...args], {encoding:'utf8'});
function seed(dir, original) {
  const db=new DatabaseSync(join(dir,'tasks.sqlite'));
  initializeSchema(db);
  db.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run(original.id,origin,original.requestKey,JSON.stringify(original));
  db.close();
}

test('legacy archive migration, exact order, bounded board pages and downgrade preserve original bodies', () => {
  const dir=fixture(), original=draft(dir,4097), {id}=original;
  seed(dir,original);
  const store=new Store(dir);
  const live=store.tasks.get(id);
  assert.equal(live.changedFiles.length,16);
  const board=store.board({selected:id,includeDiff:false});
  assert.equal(board.selected.changedFilesCount,4097);
  assert.equal(board.selected.changedFilesPreview,true);
  assert.deepEqual(changeSummary(board.selected),{count:4097,added:8194,deleted:4097});
  const first=store.board({selected:id,knownRevision:board.revision}).selected;
  const next=store.board({selected:id,knownRevision:board.revision,filesKey:first.filesKey,filesOffset:first.filesNextOffset}).selected;
  assert.notEqual(first.detailVersion,next.detailVersion);
  assert.deepEqual(first.changedFiles,original.changedFiles.slice(0,128));
  assert.deepEqual(next.changedFiles,original.changedFiles.slice(128,256));
  assert.equal(next.filesPreviousOffset,0);
  const page=store.board({selected:id,filesKey:randomUUID(),filesOffset:1024}).selected;
  assert.deepEqual(page.changedFiles,first.changedFiles);
  assert.deepEqual(store.fileLists.full(live),original.changedFiles);
  assert.equal(inspectDatabase(store.db).counts.task_file_pages,33);
  store.close();
  const lock=lockDirectory(dir,dataLockName);
  try { assert.match(cli(dir,'--expand').stderr,/正在使用/); } finally { lock.close(); }
  const expanded=cli(dir,'--expand');
  assert.equal(expanded.status,0,expanded.stderr);
  const legacy=new DatabaseSync(join(dir,'tasks.sqlite'),{readOnly:true});
  assert.deepEqual(JSON.parse(legacy.prepare('SELECT body FROM tasks').get().body),original);
  legacy.close();
  assert.equal(cli(dir,'--pack').status,0);
  const again=new Store(dir);
  try { assert.deepEqual(again.fileLists.full(again.tasks.get(id)),original.changedFiles); }
  finally { again.close(); }
});

test('inspect requires the correct owner, notice and file revision. Reading cannot acknowledge or mix reply pages', () => {
  const dir=fixture(), store=new Store(dir), sup=new Supervisor(store);
  const task=draft(dir,0), {id}=task, original=paths(513,1400);
  const live=store.persist({...task,status:'review',changedFiles:original},true);
  const signed = owner => ({ origin:owner,roots:[dir],hostProof:sign(owner,[dir]) });
  const a={id,...signed(origin),filesKey:live.filesKey,filesOffset:0,expectedNotice:live.noticeId};
  try {
    for (const fields of [{review:true},{acknowledge:true},{replyOffset:0},{items:[]},{filesOffset:-1},
      {filesOffset:513},{expectedNotice:randomUUID()},{filesKey:randomUUID()},signed(randomUUID())])
      assert.throws(()=>sup.inspect({...a,...fields}));
    const complete=[];
    let offset=0;
    while (offset!==null) {
      const page=sup.inspect({...a,filesOffset:offset});
      assert(page.changedFiles.length && page.changedFiles.length<=128);
      assert(Buffer.byteLength(JSON.stringify(page.changedFiles))<=48*1024);
      complete.push(...page.changedFiles);
      offset=page.nextOffset;
    }
    assert.deepEqual(complete,original);
    assert.equal(live.reviewedNoticeId,undefined);
    const opts={id,...signed(origin),review:true,expectedNotice:live.noticeId,include:[]};
    const recorded=conversationReceipt('inspect',opts,sup.inspect(opts));
    assert.equal(recorded.filesKey,a.filesKey);
    assert.equal(recorded.changedFilesPreview,true);
    assert.equal(recorded.changedFilesTotal,513);
    assert.match(reviewPacket(recorded).readPages[0],/relay files/);
    const changed=[{path:'last',kind:'add',diff:'end'}];
    recordFileChanges(live,'turn',changed,'',store.fileLists.full(live));
    store.persist(live);
    assert.equal(live.changedFilesTotal,514);
    assert.equal(store.fileLists.full(live).at(-1).path,'last');
    assert.throws(()=>sup.inspect(a),/清单版本/);
    const tiny=paths(5);
    storeDiff(live,'two','',tiny);
    store.persist(live);
    assert.equal(live.filesKey,undefined);
    assert.deepEqual(live.changedFiles,tiny);
    assert.equal(inspectDatabase(store.db).counts.task_file_pages,0);
  } finally { store.close(); }
});

test('replacing a list and notice rolls back all pages on a failed commit. Truncation fails verification', () => {
  const dir=fixture(), store=new Store(dir);
  const task=draft(dir,333), expected=task.changedFiles;
  try {
    const live=store.persist({...task,status:'review'},true);
    const oldKey=live.filesKey, notice=live.noticeId;
    store.persist(structuredClone(live));
    assert.equal(live.filesKey,oldKey);
    assert.throws(()=>store.persist({...live,changedFiles:paths(2)}),/校验失败/);
    assert.throws(()=>store.persist({...live,filesKey:randomUUID()}),/校验失败/);
    assert.deepEqual(store.fileLists.full(live),expected);
    const replacement=structuredClone(live);
    storeDiff(replacement,'next','',paths(500));
    store.db.exec("CREATE TRIGGER fail BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT,'fixture'); END");
    assert.throws(()=>store.persist(replacement,true),/fixture/);
    assert.equal(live.filesKey,oldKey);
    assert.equal(live.noticeId,notice);
    assert.deepEqual(store.fileLists.full(live),expected);
    store.db.exec("DROP TRIGGER fail; UPDATE task_file_pages SET body='[]' WHERE page_index=1");
    assert.throws(()=>store.fileLists.read(live,oldKey,128),/校验失败/);
    assert.throws(()=>inspectDatabase(store.db),/校验失败/);
    assert.throws(()=>convertFilePages(store.db,true),/校验失败/);
    assert.equal(JSON.parse(store.db.prepare('SELECT body FROM tasks').get().body).filesKey,oldKey);
    store.db.exec('DROP TABLE task_file_pages');
    assert.throws(()=>convertFilePages(store.db),/校验失败/);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='task_file_pages'").get().n,0);
  } finally { store.close(); }
});

test('failed legacy migration is atomic, paged lists prune with tasks and raw patch blocks stay within the current page', () => {
  const dir=fixture(), original=draft(dir,2048);
  seed(dir,original);
  const db=new DatabaseSync(join(dir,'tasks.sqlite'));
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.throws(()=>new Store(dir),/fixture/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='task_file_pages'").get().n,0);
  assert.deepEqual(JSON.parse(db.prepare('SELECT body FROM tasks').get().body),original);
  db.exec('DROP TRIGGER fail');db.close();
  const store=new Store(dir);
  try {
    assert.equal(store.prune(1,Date.now()+2*86400000),1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM task_file_pages').get().n,0);
    const rows=diffFiles({filesKey:randomUUID(),changedFiles:[{path:'a'}],diff:'--- a/b\n+++ b/b\n@@ -1 +1 @@\n-x\n+y\n'});
    assert.equal(rows.length,1);
    assert.equal(rows[0].diff,'');
  } finally { store.close(); }
});
