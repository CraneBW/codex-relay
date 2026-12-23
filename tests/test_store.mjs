import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { diffFiles, maxDiffSize, recordDiff, recordFileChanges } from '../src/diffs.mjs';
import { Store, defaultRetentionDays, retentionDays } from '../src/store.mjs';
import { orderTasks } from '../src/board/navigation.mjs';

const origin = '11111111-2222-4333-8444-555555555555';
const day = 86400000;

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-store-')));
  const stores = [];
  const open = () => { const store = new Store(dir); stores.push(store); return store; };
  t.after(() => {
    for (const store of stores) { try { store.close(); } catch { /* Already closed. */ } }
    rmSync(dir, { recursive: true, force: true });
  });
  const workspace = name => { const path = join(dir, name); mkdirSync(path, { recursive: true }); return path; };
  return { dir, open, workspace };
}

let counter = 0;
function task(fields = {}) {
  counter++;
  return { id: 'task-' + counter, origin, requestKey: 'key-' + counter, title: 'Task ' + counter, goal: 'goal',
    cwd: '/work', mode: 'write', kind: 'execution', model: 'gpt-6.2-sol', effort: 'high', status: 'queued',
    current: '', created: new Date().toISOString(), lease: false, dependsOn: [], events: [], commands: [], ...fields };
}

test('persist round-trips tasks, notices and discussion messages across reopen', t => {
  const f = fixture(t);
  const store = f.open();
  const record = task({ status: 'review', kind: 'discussion' });
  let notices = 0;
  store.changes.on('notice', () => notices++);
  const before = store.revision;
  store.persist(record, true, { key: 'r/question', speaker: '反重力', text: 'why?' });
  assert.notEqual(store.revision, before);
  assert.equal(notices, 1);
  assert.equal(record.delivery, 'pending');
  assert.match(record.noticeId, /^[0-9a-f-]{36}$/);
  store.close();

  const reopened = f.open();
  const loaded = reopened.tasks.get(record.id);
  assert.equal(loaded.noticeId, record.noticeId);
  assert.deepEqual(reopened.db.prepare('SELECT task_id, status, delivered FROM notices').all().map(r => ({ ...r })),
    [{ task_id: record.id, status: 'review', delivered: 0 }]);
  const detail = reopened.view(loaded, true);
  assert.deepEqual(detail.discussion.map(m => [m.speaker, m.body, m.actor]), [['反重力', 'why?', 'main']]);
});

test('cold history stays lossless through reload, failed writes, adoption and reopening', t => {
  const f = fixture(t);
  const store = f.open();
  const goal = '原始目标\0\ud800';
  const command = { id:'command', status:'completed', output:'日志\0\ud800' };
  const events = [{ kind:'accepted', time:'2026-01-15T12:00:00Z', text:'已核对' }];
  const result = { outcome:'done', summary:'已完成', evidence:'证据\0\ud800', next:'核对' };
  const record = task({ status:'done', goal, prompt:'原生轮次输入', commands:[command], command, events, result });
  store.persist(record);
  assert.equal(record.goal, undefined);
  assert.equal(record.events, undefined);
  assert.equal(record.result, undefined);
  store.close();

  const reopened = f.open();
  const cold = reopened.tasks.get(record.id);
  const detail = () => reopened.view(cold, true, { include:['full'] });
  assert.equal(reopened.readGoal(cold), goal);
  assert.deepEqual(detail().commands, [command]);
  assert.deepEqual(detail().events, events);
  assert.deepEqual(detail().result, result);
  assert.throws(() => reopened.persist({ ...cold, origin:null }));
  assert.deepEqual(detail().command, command);
  assert.deepEqual(reopened.readResult(cold), result);

  reopened.adoptTasks([cold], 'new-origin');
  assert.equal(reopened.view(cold, true, { include:[] }).command.id, command.id);
  assert.deepEqual(reopened.view(cold, true, { include:[] }).result, result);
  const next = { ...cold, status:'queued', result:null };
  reopened.log(next, 'host', '请复核');
  reopened.persist(next);
  assert.equal(cold.goal, goal);
  assert.equal(cold.prompt, '原生轮次输入');
  assert.equal(cold.result, null);
  assert.deepEqual(cold.commands, [command]);
  assert.deepEqual(cold.events.slice(-3).map(event => event.kind), ['accepted', 'adopted', 'host']);
});

test('checkpoints keep one copy of the current command and reload both record formats', t => {
  const f = fixture(t);
  const store = f.open();
  const command = { id:'current', output:'命令输出' };
  const current = task({ status:'running', commands:[command], command });
  const legacy = task({ status:'running', commands:undefined, command:{ id:'legacy', output:'旧命令输出' } });
  store.persist(current);
  store.persist(legacy);
  const body = store.db.prepare('SELECT body FROM tasks WHERE id=?');
  assert.equal(JSON.parse(body.get(current.id).body).command, undefined);
  assert.deepEqual(JSON.parse(body.get(legacy.id).body).command, legacy.command);
  store.close();

  const reopened = f.open();
  for (const record of [current, legacy]) {
    const task = reopened.tasks.get(record.id);
    assert.deepEqual(task.command, record.command);
    assert.equal(task.command, task.commands.at(-1));
  }
});

test('conversation lookup preserves ordering and membership through adoption, pruning and restart', t => {
  const f = fixture(t);
  const store = f.open();
  const previous = 'previous-owner', next = 'new-owner';
  const updated = '2026-01-15T12:00:00Z';
  const delegated = task({ origin:previous, kind:'discussion', status:'review', delegateOrigin:origin, updated });
  const complete = task({ status:'done', updated });
  const own = task({ status:'review', delegateOrigin:origin, updated });
  store.persistAll([delegated, complete, own].map(task => ({ task, preserveUpdated:true })));
  const list = (db, owner) => db.conversationTasks(owner).map(task => task.id);
  assert.deepEqual(list(store, origin), [delegated.id, own.id, complete.id]);
  assert.deepEqual(list(store, previous), [delegated.id]);

  store.adoptTasks([delegated], next);
  assert.deepEqual(list(store, origin), [own.id, complete.id]);
  assert.deepEqual(list(store, previous), []);
  assert.deepEqual(list(store, next), [delegated.id]);
  assert.equal(store.prune(1, Date.parse(updated) + 2 * day), 1);
  store.close();
  const reopened = f.open();
  assert.deepEqual(list(reopened, origin), [own.id]);
  assert.deepEqual(list(reopened, next), [delegated.id]);
});

test('completed discussion keeps its attributed conclusion outside each live and reopened history window', t => {
  const f = fixture(t);
  const store = f.open();
  const result = { summary:'建议直接采用方案' };
  const record = task({ kind:'discussion', mode:'read', status:'done', runKey:'second', cwd:f.dir, result });
  const question = '样本是否充分？';
  const veto = '否决该方案。需先补齐对照组。';
  const messages = [
    { key:'first/conclusion', actor:'main', speaker:'反重力', text:'上一轮的验收备注' },
    { key:'second/question', actor:'main', speaker:'反重力', text:question },
    { key:'second/reply', actor:'astra', speaker:'Astra Max', text:result.summary },
    { key:'second/conclusion', actor:'main', speaker:'反重力', text:veto },
  ];
  for (const message of messages) store.persist(record, false, message);

  function checkPages(db) {
    for (const [offset, bodies] of [[0, [result.summary, veto]], [2, [messages[0].text, question]], [0, [result.summary, veto]]]) {
      const page = { discussionLimit:2, discussionOffset:offset };
      const selected = db.board({ selected:record.id, knownRevision:db.revision, ...page }).selected;
      assert.deepEqual(selected.discussion.map(message => message.body), bodies);
      assert.equal(selected.discussionTotal, messages.length);
      assert.equal(selected.result.summary, result.summary);
      const closing = selected.discussionConclusion;
      assert.ok(closing, 'history windows must carry the completed round’s conclusion');
      assert.deepEqual([closing.actor, closing.speaker, closing.body, closing.at], ['main', '反重力', veto, record.updated]);
      assert.deepEqual(db.view(db.tasks.get(record.id), true, page).discussionConclusion, closing);
    }
  }

  checkPages(store);
  store.close();
  checkPages(f.open());
});

test('discussion conclusion comes from the completed round and retains the actor on that event', t => {
  const f = fixture(t);
  const store = f.open();
  const record = task({ kind:'discussion', mode:'read', status:'done', runKey:'current', cwd:f.dir,
    result:{ summary:'本轮 Astra 的建议' } });
  store.log(record, 'accepted', '上次已收口');
  store.persist(record, false, { key:'previous/conclusion', actor:'main', speaker:'反重力', text:'上次已收口' });
  store.log(record, 'host', '这次的复核问题');
  store.persist(record, false, { key:'current/question', actor:'main', speaker:'反重力', text:'这次的复核问题' });
  const selected = () => store.board({ selected:record.id, discussionLimit:1 }).selected;
  assert.equal(selected().discussionConclusion, null);
  assert.equal(selected().result.summary, '本轮 Astra 的建议');

  store.log(record, 'accepted', '旧版数据中的最终验收备注');
  store.persist(record);
  const legacy = selected().discussionConclusion;
  assert.deepEqual([legacy.actor, legacy.body], ['main', '旧版数据中的最终验收备注']);

  store.persist(record, false, { key:'current/conclusion', actor:'subagent', speaker:'反重力', text:'子代理的意见' });
  const closing = selected().discussionConclusion;
  assert.deepEqual([closing.actor, closing.body], ['subagent', '子代理的意见']);
});

test('Store defaults to 10 concurrent tasks when CODEX_RELAY_MAX_CONCURRENT is unset', t => {
  const previous = process.env.CODEX_RELAY_MAX_CONCURRENT;
  delete process.env.CODEX_RELAY_MAX_CONCURRENT;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_RELAY_MAX_CONCURRENT;
    else process.env.CODEX_RELAY_MAX_CONCURRENT = previous;
  });
  assert.equal(fixture(t).open().maxConcurrent, 10);
});

test('persist rolls back in-memory notice fields when the write fails', t => {
  const store = fixture(t).open();
  const record = task();
  store.persist(record);
  const snapshot = { updated: record.updated, noticeId: record.noticeId, delivery: record.delivery };
  record.origin = null; // Violates NOT NULL on the notices table.
  assert.throws(() => store.persist(record, true));
  assert.deepEqual({ updated: record.updated, noticeId: record.noticeId, delivery: record.delivery }, snapshot);
});

test('SQLite batches previews under NORMAL and restores FULL for critical writes and rollback', t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const store = fixture(t).open();
  const mode = () => store.db.prepare('PRAGMA synchronous').get().synchronous;
  const record = task({ status:'running', kind:'discussion' });
  const flush = () => t.mock.timers.tick(250);
  assert.equal(mode(), 2);
  store.preview(record);
  flush();
  assert.equal(mode(), 2, 'initial persistence is always FULL');
  store.db.exec(`CREATE TRIGGER forbid_preview_cleanup BEFORE DELETE ON notices
    BEGIN SELECT RAISE(ABORT, 'preview deletes a notice'); END`);
  store.db.prepare('INSERT INTO notices(id,task_id,origin,status,delivered) VALUES (?,?,?,?,1)')
    .run('old-notice', record.id, record.origin, 'review');
  record.current = 'first';
  store.preview(record);
  const revision = store.revision;
  record.current = 'last';
  store.preview(record);
  flush();
  assert.equal(mode(), 1);
  assert.notEqual(store.revision, revision);
  const saved = () => JSON.parse(store.db.prepare('SELECT body FROM tasks WHERE id=?').get(record.id).body);
  assert.equal(saved().current, 'last');
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM notices').get().total, 1);

  const failed = store.revision;
  const updated = record.updated;
  assert.throws(() => store.persist(record, true, { key:'message', speaker:'Agent', text:'hello' }), /preview deletes a notice/);
  assert.equal(mode(), 2);
  assert.equal(store.revision, failed);
  assert.equal(record.updated, updated);
  assert.equal(record.noticeId, undefined);
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM discussion_messages').get().total, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM notices').get().total, 1);
  assert.equal(saved().noticeId, undefined);
  store.db.exec('DROP TRIGGER forbid_preview_cleanup');
  store.persist(record, true, { key:'message', speaker:'Agent', text:'hello' });
  assert.equal(mode(), 2);
  assert.equal(store.view(record, true).discussionTotal, 1);
  store.preview(record);
  flush();
  assert.equal(mode(), 1);
  record.status = 'review';
  store.preview(record);
  flush();
  assert.equal(mode(), 2, 'a changed status must use FULL even when queued via preview');
  assert.equal(saved().status, 'review');
});

test('streamed diff stays separate through reopen and authoritative writes', t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const f = fixture(t), store = f.open();
  const record = task({ status:'running', diff:'initial', diffTurnId:'one', lease:true });
  store.persist(record);
  const flush = () => { store.preview(record); t.mock.timers.tick(250); };
  record.diff = '+' + 'x'.repeat(maxDiffSize - 2) + '\ud800';
  record.diffTruncated = true;
  record.changedFiles = [{ path:'one.txt', kind:'add', additions:1, deletions:0 }];
  flush();
  const hot = store.db.prepare('SELECT body FROM tasks WHERE id=?').get(record.id).body;
  assert.ok(Buffer.byteLength(hot) < 2048);
  assert.equal(Object.hasOwn(JSON.parse(hot), 'diff'), false);
  assert.equal(JSON.parse(hot).diffTurnId, 'one');
  store.db.exec(`CREATE TRIGGER unchanged_diff BEFORE UPDATE ON task_diffs
    BEGIN SELECT RAISE(ABORT, 'diff should be unchanged'); END`);
  record.current = 'streaming';
  flush();
  store.db.exec('DROP TRIGGER unchanged_diff');
  const finalDiff = '最新版本\0' + store.readDiff(record).slice(6);
  record.diff = finalDiff;
  flush();
  store.close();
  const recovered = f.open(), loaded = recovered.tasks.get(record.id);
  assert.equal(Object.hasOwn(loaded, 'diff'), false);
  assert.equal(recovered.readDiff(loaded), finalDiff);
  assert.equal(loaded.diffTruncated, true);
  assert.deepEqual(loaded.changedFiles, record.changedFiles);
  loaded.status = 'review';
  recovered.persist(loaded, true);
  const saved = JSON.parse(recovered.db.prepare('SELECT body FROM tasks WHERE id=?').get(record.id).body);
  assert.equal(saved.diff, undefined);
  assert.equal(recovered.readDiff(loaded), finalDiff);
});

test('output checkpoints preserve changed metadata, exact output and later handoff across reopen', t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const f = fixture(t), store = f.open();
  const command = { id:'in-progress', status:'inProgress', output:'初始\0\ud800' };
  const record = task({ status:'running', goal:'初始目标', prompt:'初始目标', commands:[command], command });
  const flush = () => t.mock.timers.tick(250);
  const row = store.db.prepare('SELECT body FROM tasks WHERE id=?');
  const saved = () => JSON.parse(row.get(record.id).body);
  store.persist(record);
  store.appendCommandOutput(record, command, '\n第一段');
  flush();
  store.appendCommandOutput(record, command, '\n第二段');
  flush();
  assert.equal(saved().commands[0].output, '初始\0\ud800\n第一段\n第二段');
  assert.equal(saved().goal, record.goal);

  // The legacy member order has no suffix at the saved UTF-8 offset.
  store.db.prepare('UPDATE tasks SET body=? WHERE id=?')
    .run(JSON.stringify({ updated:record.updated, ...record }), record.id);
  store.appendCommandOutput(record, command, '\n从原有记录重新建立检查点');
  flush();
  assert.equal(saved().commands[0].output, command.output);

  store.appendCommandOutput(record, command, '\n第三段');
  record.current = '最新模型进度';
  record.usage = { inputTokens:25 };
  store.preview(record);
  store.appendCommandOutput(record, command, '\n第四段');
  flush();
  assert.equal(saved().current, record.current);
  assert.deepEqual(saved().usage, record.usage);
  assert.equal(saved().commands[0].output, command.output);

  store.adoptTasks([record], 'next-owner');
  store.appendCommandOutput(record, command, '\n第五段');
  flush();
  assert.equal(saved().origin, 'next-owner');
  store.appendCommandOutput(record, command, '\n交付前最后一段');
  record.status = 'review';
  store.persist(record, true);
  const event = record.noticeId, committed = store.revision;
  flush();
  assert.equal(store.revision, committed);
  store.close();

  const loaded = f.open().tasks.get(record.id);
  assert.deepEqual(loaded.command, command);
  assert.equal(loaded.command, loaded.commands[0]);
  assert.equal(loaded.noticeId, event);
  assert.equal(loaded.status, 'review');
});

test('legacy inline patches remain readable and move on the next durable write', t => {
  const f = fixture(t);
  const store = f.open(), record = task({ status:'review' });
  const diff = '\0legacy 中文\ud800';
  store.persist(record);
  store.db.prepare('UPDATE tasks SET body=? WHERE id=?').run(JSON.stringify({ ...record, diff }), record.id);
  store.close();
  const reopened = f.open(), loaded = reopened.tasks.get(record.id);
  assert.equal(Object.hasOwn(loaded, 'diff'), false);
  assert.equal(reopened.view(loaded, true).diff, diff);
  assert.equal(reopened.view(loaded, true, { include:[] }).diffAvailable, true);
  reopened.persist(loaded);
  assert.equal(reopened.view(loaded, true).diff, diff);
  assert.equal(JSON.parse(reopened.db.prepare('SELECT body FROM tasks WHERE id=?').get(record.id).body).diff, undefined);
});

test('streaming diff can be cleared and prune removes any remaining cold row', t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const store = fixture(t).open();
  const record = task({ status:'running', diff:'patch' });
  store.persist(record);
  const cold = () => store.db.prepare('SELECT diff FROM task_diffs WHERE id=?').get(record.id);
  const flush = () => { store.preview(record); t.mock.timers.tick(250); };
  flush();
  assert.equal(cold().diff, 'patch');
  record.diff = '';
  flush();
  assert.equal(cold(), undefined);
  assert.equal(store.readDiff(record), '');
  record.status = 'done';
  store.persist(record);
  store.db.prepare('INSERT INTO task_diffs VALUES(?,?,?)').run(record.id, 'leftover', 0);
  assert.equal(store.prune(1, Date.now() + 2 * day), 1);
  assert.equal(cold(), undefined);
});

test('a task waiter ignores previews and wakes on committed state or ownership changes', async t => {
  const store = fixture(t).open();
  const selected = store.persist(task({ status:'running' }));
  const other = store.persist(task({ status:'running' }));
  const stop = new AbortController();
  let woke = false;
  const waiting = store.waitTask(selected.id, stop.signal).then(() => { woke = true; });
  store.persist({ ...other, status:'review' }, true);
  store.persist({ ...selected, current:'still running' });
  await Promise.resolve();
  assert.equal(woke, false);
  store.persist({ ...selected, status:'review' }, true);
  await waiting;
  assert.equal(woke, true);

  const adopted = store.waitTask(selected.id, stop.signal);
  store.adoptTasks([selected], 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  await adopted;
  const cancelled = store.waitTask(selected.id, stop.signal);
  stop.abort();
  await cancelled;
  assert.equal(store.changes.listenerCount('task:' + selected.id), 0);
});

test('board count is constant and autoSelect follows the UI order of the requested page', t => {
  const store = fixture(t).open();
  const cancelled = task({ status:'cancelled' });
  for (const record of [cancelled, task({ dependsOn:[cancelled.id] }), task({ status:'review' }),
    task({ status:'blocked', cwd:'/other' }), task({ status:'queued' }), task({ status:'done' })]) store.persist(record);
  const view = store.view;
  store.view = () => assert.fail('summary must not create a view');
  assert.deepEqual(store.board({ summaryOnly:true }), { total:6 });
  store.view = view;
  for (const args of [{}, { limit:2 }, { limit:3, offset:2 }, { workspace:'/work' }, { filter:'active' }, { query:'missing' }]) {
    const board = store.board({ ...args, autoSelect:true });
    assert.equal(board.selected?.id, orderTasks(board.tasks)[0]?.id);
  }
  assert.equal(store.board({ autoSelect:true, selected:cancelled.id }).selected.id, cancelled.id);
  assert.equal(store.board().selected, null);
  assert.equal(Object.hasOwn(store.board(), 'templatesVersion'), false);
});

test('board reuses globals and graphs by sequence and transfers detail, diff and template deltas', t => {
  const store = fixture(t).open();
  const record = task({ status:'running', graphId:'group', diff:'abcdef', diffTurnId:'one' });
  const discussion = task({ kind:'discussion', cwd:'/other' });
  const previous = process.env.CODEX_RELAY_TEMPLATES;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_RELAY_TEMPLATES;
    else process.env.CODEX_RELAY_TEMPLATES = previous;
  });
  process.env.CODEX_RELAY_TEMPLATES = '{}';
  store.persist(record);
  for (const key of ['one', 'two']) store.persist(discussion, false, { key, speaker:'Agent', text:key });
  const board = store.board({ autoSelect:true });
  const filtered = store.board({ workspace:'/other', includeGraphs:false });
  const { revision:knownRevision, templatesVersion } = board;
  const diffKey = board.selected.diffKey;
  assert.equal(board.selected.id, record.id);
  assert.equal(filtered.filteredTotal, 1);
  assert.equal(filtered.stats.global, board.stats.global);
  assert.equal(filtered.stats.timeline.global, board.stats.timeline.global);
  assert.equal(filtered.workspaces, board.workspaces);
  assert.equal(store.graphs(), board.graphs);
  const delta = store.board({ knownRevision, templatesVersion, selected:discussion.id, discussionLimit:1, discussionOffset:1 });
  assert.deepEqual(Object.keys(delta).sort(), ['offset', 'revision', 'selected', 'total']);
  assert.equal(delta.selected.discussion[0].body, 'one');
  assert.notEqual(delta.selected.detailVersion, store.board({ knownRevision, templatesVersion, selected:discussion.id }).selected.detailVersion);
  process.env.CODEX_RELAY_TEMPLATES = '{"sample":{"name":"新模板","goal":"检查"}}';
  const newTemplates = store.board({ knownRevision, templatesVersion });
  assert.equal(newTemplates.templates.at(-1).id, 'sample');
  assert.notEqual(newTemplates.templatesVersion, templatesVersion);
  record.current = 'progress';
  store.persist(record);
  const streamed = store.board({ knownRevision, selected:record.id, knownDiffKey:diffKey, templatesVersion:newTemplates.templatesVersion });
  assert.equal(streamed.selected.diffUnchanged, true);
  assert.equal(Object.hasOwn(streamed.selected, 'diff'), false);
  assert.equal(streamed.selected.current, 'progress');
  assert.equal(streamed.stats.global, board.stats.global);
  assert.notEqual(streamed.graphs, board.graphs);
  record.diff = 'ABCDEF';
  store.persist(record);
  const replaced = store.board({ selected:record.id, knownDiffKey:diffKey }).selected;
  assert.equal(replaced.diff, 'ABCDEF');
  assert.notEqual(replaced.diffKey, diffKey);
  const { diffKey:newKey } = replaced;
  record.diffTurnId = 'two';
  store.persist(record);
  assert.notEqual(store.board({ selected:record.id, knownDiffKey:newKey }).selected.diffKey, newKey);
  assert.equal(store.board({ selected:record.id }).selected.diff, 'ABCDEF');
});

test('board defers only diffs with changed files and retains incremental keys', t => {
  const store = fixture(t).open();
  const record = task({ diff:'patch', diffTurnId:'one', diffTruncated:true,
    changedFiles:[{ path:'one.txt', kind:'add', additions:1, deletions:0 }] });
  store.persist(record);
  const { selected:deferred, revision:knownRevision } = store.board({ autoSelect:true, includeDiff:false });
  assert.equal(deferred.diffDeferred, true);
  assert.equal(Object.hasOwn(deferred, 'diff'), false);
  assert.equal(deferred.diffTruncated, true);
  assert.equal(deferred.changedFilesCount, 1);
  assert.deepEqual(deferred.changedFiles, record.changedFiles);
  const args = { selected:record.id, knownRevision };
  assert.equal(store.board(args).selected.diff, 'patch');
  assert.equal(store.board(args).selected.diffKey, deferred.diffKey);
  assert.equal(store.board({ ...args, knownDiffKey:deferred.diffKey }).selected.diffUnchanged, true);
  assert.equal(store.board({ ...args, knownDiffKey:deferred.diffKey, includeDiff:false }).selected.diffDeferred, true);
  record.changedFiles = [];
  store.persist(record);
  assert.equal(store.board({ ...args, includeDiff:false }).selected.diff, 'patch');
});

test('board invalidates only affected summaries, graph groups and discussion windows', t => {
  const store = fixture(t).open();
  const upstream = task({ status:'running', graphId:'first' });
  const selected = task({ kind:'discussion', title:'讨论初稿', graphId:'second', dependsOn:[upstream.id] });
  const unrelated = task({ graphId:'third', status:'review' });
  store.persist(upstream);
  store.persist(selected, false, { key:'one', speaker:'Agent', text:'first' });
  store.persist(unrelated);
  const read = options => store.board({ selected:selected.id, ...options });
  const summary = (board, task) => board.tasks.find(row => row.id === task.id);
  const graph = (board, task) => board.graphs.find(row => row.graphId === task.graphId);
  const before = read({});
  assert.equal(before.selected, read({}).selected);
  upstream.current = 'progress';
  store.persist(upstream);
  const streamed = read({});
  assert.equal(streamed.selected, before.selected);
  assert.equal(summary(streamed, unrelated), summary(before, unrelated));
  assert.equal(graph(streamed, unrelated), graph(before, unrelated));
  assert.notEqual(graph(streamed, selected), graph(before, selected), 'external node also changed');
  assert.equal(graph(streamed, selected).externalNodes[0].current, 'progress');
  assert.equal(read({ query:'初稿' }).filteredTotal, 1);
  const oldMessages = streamed.selected.discussion;
  selected.current = 'waiting';
  store.persist(selected);
  assert.equal(read({}).selected.discussion, oldMessages);
  selected.title = '讨论更正';
  store.persist(selected, false, { key:'one', speaker:'Agent', text:'updated', amend:true });
  assert.equal(read({ query:'初稿' }).filteredTotal, 0);
  const amended = read({ query:'更正', discussionLimit:1 });
  assert.equal(amended.filteredTotal, 1);
  assert.equal(amended.selected.discussion[0].body, 'updated');
  store.persist(selected, false, { key:'two', speaker:'Agent', text:'second' });
  assert.equal(read({ discussionLimit:1 }).selected.discussion[0].body, 'second');
  assert.equal(read({ discussionLimit:1, discussionOffset:1 }).selected.discussion[0].body, 'updated');
  upstream.status = 'done';
  store.persist(upstream);
  assert.equal(read({}).selected.upstreams[0].status, 'done');
  assert.equal(read({}).selected.waitInfo, null);
});

test('large diff scans CRLF, hunk markers, quoted paths and truncated final lines within a bounded time', () => {
  const lines = 6000, body = '+0123456789abcdefghi\r\n'.repeat(lines);
  const patch = 'diff --git "a/\\346\\265\\213.txt" "b/\\346\\265\\213.txt"\r\n' +
    '--- a/测.txt\r\n+++ b/测.txt\r\n@@ -1 +1,6001 @@\r\n--- content\r\n' + body + '+++ content';
  assert.ok(Math.abs(patch.length - maxDiffSize) < 5000);
  const expected = [{ path:'测.txt', kind:'update', additions:lines + 1, deletions:1 }];
  assert.deepEqual(diffFiles(patch, '/repo'), expected);
  const started = performance.now();
  for (let i = 0; i < 80; i++) assert.deepEqual(diffFiles(patch, '/repo'), expected);
  assert.ok(performance.now() - started < 2000);
});

test('write locks conflict on the same or nested directories only', t => {
  const store = fixture(t).open();
  const owner = task({ cwd: '/repo/app', lease: true });
  for (const record of [owner]) store.persist(record);
  const blockers = record => store.writeBlockers(record).map(r => r.id);
  assert.deepEqual(blockers(task({ cwd: '/repo/app' })), [owner.id]);
  assert.deepEqual(blockers(task({ cwd: '/repo/app/src' })), [owner.id]);
  assert.deepEqual(blockers(task({ cwd: '/repo' })), [owner.id]);
  assert.deepEqual(blockers(task({ cwd: '/repo/application' })), []);
  assert.deepEqual(blockers(task({ cwd: '/repo/app', mode: 'read' })), []);
  // A read task never holds the write lock even with a lease.
  store.persist(task({ cwd: '/other', mode: 'read', lease: true }));
  assert.deepEqual(blockers(task({ cwd: '/other' })), []);
});

test('waitInfo explains upstream, write lock, delegate and concurrency waits in priority order', t => {
  const store = fixture(t).open();
  store.maxConcurrent = 1;
  const upstream = task({ status: 'running', lease: true, cwd: '/a' });
  store.persist(upstream);
  const downstream = task({ dependsOn: [upstream.id], cwd: '/a' });
  assert.equal(store.waitInfo(downstream).kind, 'upstream');
  for (const [status, kind] of [['blocked', 'upstream_blocked'], ['waiting_user', 'upstream_blocked'],
    ['host', 'upstream_blocked'], ['cancelled', 'upstream_cancelled']]) {
    upstream.status = status;
    assert.equal(store.waitInfo(downstream).kind, kind, status);
  }
  assert.deepEqual(store.waitInfo(task({ dependsOn: ['nope'] })),
    { kind: 'upstream_blocked', blockers: [{ id: 'nope', label: 'nope', status: 'missing' }] });
  const foreign = task({ origin: '99999999-2222-4333-8444-555555555555', status: 'done' });
  store.persist(foreign);
  assert.equal(store.waitInfo(task({ dependsOn: [foreign.id] })).kind, 'upstream_blocked');

  upstream.status = 'running';
  const locked = store.waitInfo(task({ cwd: '/a/b' }));
  assert.equal(locked.kind, 'write_lock');
  assert.deepEqual(locked.blockers.map(b => [b.id, b.cwd]), [[upstream.id, '/a']]);
  assert.equal(store.waitInfo(task({ cwd: '/z', awaitingDelegate: true })).kind, 'awaiting_delegate');
  assert.deepEqual(store.waitInfo(task({ cwd: '/z' })), { kind: 'concurrency', blockers: [{ id: upstream.id, label: upstream.title, status: 'running' }] });
  store.maxConcurrent = 2;
  assert.equal(store.waitInfo(task({ cwd: '/z' })), null);
  assert.equal(store.waitInfo(task({ status: 'running' })), null);
});

test('board filters by status, query words and workspace boundary', t => {
  const store = fixture(t).open();
  const records = [
    task({ title: 'Fix login', status: 'running', cwd: '/w/app' }),
    task({ title: 'Review API', status: 'review', cwd: '/w/app/api', model: 'gpt-6-luna' }),
    task({ title: 'Old work', status: 'done', cwd: '/w/application', model:'gpt-6.3-astra', effort:'persistent' }),
    task({ title: 'Stuck', status: 'blocked', cwd: '/x' }),
  ];
  for (const record of records) store.persist(record);
  const titles = args => store.board(args).tasks.map(r => r.title).sort();
  assert.deepEqual(titles({ filter: 'active' }), ['Fix login']);
  assert.deepEqual(titles({ filter: 'attention' }), ['Review API', 'Stuck']);
  assert.deepEqual(titles({ filter: 'done' }), ['Old work']);
  assert.deepEqual(titles({ query: 'LUNA review' }), ['Review API']);
  assert.deepEqual(titles({ query: 'luna login' }), []);
  for (const query of ['持续模式', 'Astra persistent']) assert.deepEqual(titles({ query }), ['Old work']);
  assert.deepEqual(titles({ workspace: '/w/app' }), ['Fix login', 'Review API']);
  const board = store.board({ limit: 1 });
  assert.equal(board.total, 4);
  assert.equal(board.filteredTotal, 4);
  assert.equal(board.tasks.length, 1);
  assert.equal(board.tasks[0].status === 'done', false, 'finished tasks sort last');
  assert.deepEqual(board.workspaces, ['/w/app', '/w/app/api', '/w/application', '/x']);
});

test('board pages across open and archived tasks and refreshes totals after moves', t => {
  const store = fixture(t).open();
  const date = '2026-01-15T12:00:00.000Z';
  const [first, second, third, fourth] = ['done', 'review', 'done', 'blocked']
    .map((status, index) => task({ status, title:'Fixture ' + index, created:date, updated:date, durationMs:index + 1 }));
  store.persistAll([first, second, third, fourth].map(task => ({ task, preserveUpdated:true })));
  const options = { query:'fixture', offset:1, limit:2 };
  const before = store.board(options);
  assert.deepEqual(before.tasks.map(row => row.id), [fourth.id, first.id]);
  assert.equal(before.filteredTotal, 4);

  store.persist({ ...fourth, durationMs:40 });
  const changed = store.board(options);
  assert.deepEqual(changed.tasks.map(row => row.id), [second.id, first.id]);
  assert.equal(changed.stats.filtered.durationMs, 46);
  assert.equal(changed.stats.timeline.filtered[0].durationMs, 46);
  assert.equal(before.stats.filtered.durationMs, 10);

  store.persistAll([{ task:{ ...fourth, status:'done', updated:date }, preserveUpdated:true },
    { task:{ ...first, status:'queued', updated:date }, preserveUpdated:true }]);
  const moved = store.board({ ...options, offset:0, limit:4 });
  assert.deepEqual(moved.tasks.map(row => row.id), [first.id, second.id, third.id, fourth.id]);
  assert.deepEqual(moved.stats.filtered.statuses, { queued:1, review:1, done:2 });
  assert.equal(store.prune(1, Date.parse(date) + 2 * day), 2);
  const pruned = store.board({ ...options, offset:0, limit:4 });
  assert.deepEqual(pruned.tasks.map(row => row.id), [first.id, second.id]);
  assert.equal(pruned.stats.filtered.durationMs, 3);
});

const usage = (n, modelContextWindow = 100000) => ({ totalTokens: 9 * n, inputTokens: 6 * n, cachedInputTokens: 2 * n,
  cacheWriteInputTokens: n, outputTokens: 3 * n, reasoningOutputTokens: n, modelContextWindow });
const tokens = n => { const { modelContextWindow, ...counts } = usage(n); return counts; };
const sample = (turnId, total, last, modelContextWindow = 100000) => ({ turnId,
  tokenUsage: { total: tokens(total), last: tokens(last), modelContextWindow } });

test('token usage keeps context snapshots and incremental totals across replay, resume and model switches', t => {
  const f = fixture(t), store = f.open();
  const record = task({ turns: 0 });
  const sol = record.model, luna = 'gpt-6-luna';
  store.recordUsage(record, sample('first', 1, 1), { first: true });
  assert.equal(record.contextTokens, 9);
  store.recordUsage(record, sample('first', 3, 2));
  store.recordUsage(record, sample('first', 3, 2));
  assert.equal(store.recordUsage(record, sample('first', 1, 1)), false);
  store.persist(record);
  store.close();

  const reopened = f.open(), loaded = reopened.tasks.get(record.id);
  assert.equal(loaded.contextTokens, 18);
  assert.equal(loaded.modelUsage[sol].contextTokens, 18);
  loaded.model = luna;
  reopened.recordUsage(loaded, sample('first', 3, 1), { replay: true });
  assert.equal(loaded.contextTokens, 18);
  assert.equal(loaded.modelUsage[sol].contextTokens, 18);
  assert.equal(loaded.modelUsage[luna], undefined);
  reopened.recordUsage(loaded, sample('second', 5, 1, 32000));
  assert.deepEqual(loaded.usage, usage(5, 32000));
  assert.deepEqual(loaded.modelUsage[sol].usage, usage(3));
  assert.deepEqual(loaded.modelUsage[luna].usage, usage(2, 32000));
  assert.equal(loaded.contextTokens, 9);
  assert.equal(loaded.modelUsage[luna].contextTokens, 9);
  reopened.recordUsage(loaded, sample('third', 7, 7, 32000), { first: true, resumed: true });
  assert.equal(loaded.contextTokens, 63);
  reopened.recordUsage(loaded, sample('third', 300000, 1, 32000));
  const summary = reopened.view(loaded), detail = reopened.view(loaded, true);
  assert.deepEqual(summary.usage, usage(300005, 32000));
  assert.equal(summary.contextTokens, 9);
  assert.equal(detail.contextTokens, 9);
  assert.deepEqual(detail.modelUsage[luna], { turns: 0, durationMs: 0, usage: usage(300002, 32000), contextTokens: 9 });
  assert.equal(detail.modelUsage[sol].contextTokens, 18);
  loaded.model = sol;
  reopened.recordUsage(loaded, sample('fourth', 300002, 2), { first: true, resumed: true });
  assert.equal(loaded.contextTokens, 18);
  assert.deepEqual(loaded.modelUsage[sol].usage, usage(5));
  assert.equal(loaded.modelUsage[luna].contextTokens, 9);
});

test('a replay backfills only missing context and uses the previous model after a switch', t => {
  const store = fixture(t).open();
  const record = task({ usage: usage(3) });
  const olderModel = record.model;
  const olderBucket = store.modelBucket(record);
  record.threadUsage = { turnId: 'first', total: tokens(3), model: olderModel };
  record.model = 'gpt-6-luna';
  const currentBucket = store.modelBucket(record);
  assert.equal(store.view(record).contextTokens, null);
  assert.equal(store.recordUsage(record, sample('first', 2, 1), { replay: true }), false);
  assert.equal(olderBucket.contextTokens, null);

  const replay = sample('first', 3, 2);
  replay.tokenUsage.last = { inputTokens: 15, outputTokens: 4 };
  store.recordUsage(record, replay, { replay: true });
  assert.equal(record.contextTokens, 19);
  assert.equal(olderBucket.contextTokens, 19);
  assert.equal(currentBucket.contextTokens, null);
  assert.deepEqual(record.usage, usage(3));
  assert.deepEqual(olderBucket.usage, usage(3));

  const zero = sample('second', 4, 0, 32000);
  zero.tokenUsage.last = { totalTokens: 0, inputTokens: 1, outputTokens: 1 };
  store.recordUsage(record, zero);
  store.recordUsage(record, sample('second', 4, 1), { replay: true });
  assert.equal(record.contextTokens, 0);
  assert.equal(currentBucket.contextTokens, 0);
  assert.equal(olderBucket.contextTokens, 19);

  delete zero.tokenUsage.last;
  store.recordUsage(record, zero);
  assert.equal(record.contextTokens, null);
  assert.equal(currentBucket.contextTokens, null);
});

test('graph and board stats cover all members and the unpaginated filtered view', t => {
  const store = fixture(t).open();
  const sol = 'gpt-6.2-sol', luna = 'gpt-6-luna';
  const parent = task({ cwd: '/repo', status: 'done', durationMs: 2, turns: 1, difficulty: 'standard' });
  const first = task({ cwd: '/repo', graphId: 'batch', status: 'done', dependsOn: [parent.id], model: luna,
    difficulty: 'simple', durationMs: 30, usage: usage(3), modelUsage: {
      [sol]: { turns: 1, durationMs: 10, usage: usage(1) }, [luna]: { turns: 1, durationMs: 20, usage: usage(2) },
    } });
  const second = task({ cwd: '/repo/sub', graphId: 'batch', status: 'blocked', difficulty: 'hard', durationMs: 6 });
  const foreign = task({ cwd: '/other', origin: 'foreign', graphId: 'batch', status: 'queued' });
  for (const record of [parent, first, second, foreign]) store.persist(record);
  const graph = store.graphs().find(g => g.origin === origin);
  assert.deepEqual(graph.externalNodes.map(n => n.id), [parent.id]);
  assert.deepEqual(graph.stats, { total: 2, statuses: { done: 1, blocked: 1 }, durationMs: 36, usage: tokens(3),
    models: { [sol]: { tasks: 2, turns: 1, durationMs: 16, usage: tokens(1) },
      [luna]: { tasks: 1, turns: 1, durationMs: 20, usage: tokens(2) } }, difficulties: { simple: 1, hard: 1 } });
  const board = store.board({ workspace: '/repo', filter: 'done', limit: 1, offset: 1, includeGraphs: false });
  assert.equal(board.tasks.length, 1);
  assert.equal(board.stats.global.total, 4);
  assert.equal(board.stats.global.durationMs, 38);
  assert.deepEqual(board.stats.global.usage, tokens(3));
  assert.deepEqual(board.stats.global.difficulties, { standard: 1, simple: 1, hard: 1, unknown: 1 });
  assert.equal(board.stats.filtered.total, 2);
  assert.equal(board.stats.filtered.durationMs, 32);
  assert.deepEqual(board.stats.filtered.models[sol], { tasks: 2, turns: 2, durationMs: 12, usage: tokens(1) });
  assert.deepEqual(store.board({ query: 'missing' }).stats.filtered.usage, tokens(0));
});

test('board timeline aggregates local creation dates before pagination and keeps the latest 14 active days per scope', t => {
  const store = fixture(t).open();
  const at = (day, hour = 0) => new Date(2026, 0, day, hour, 15).toISOString();
  for (const record of [
    task({ created:at(3), durationMs:110, usage:usage(100), cwd:'/repo', status:'done' }),
    task({ created:at(3, 23), durationMs:80, usage:usage(200), cwd:'/repo/sub', status:'done' }),
    task({ created:at(3, 12), durationMs:10, usage:usage(5), cwd:'/other', status:'done' }),
    task({ created:at(5), durationMs:5, usage:usage(1), cwd:'/repo', status:'queued' }),
  ]) store.persist(record);
  const options = { workspace:'/repo', filter:'done', limit:1, offset:1, includeGraphs:false };
  const board = store.board(options);
  assert.equal(board.tasks.length, 1);
  assert.deepEqual(board.stats.timeline, {
    global:[
      { date:'2026-01-03', total:3, durationMs:200, usage:tokens(305) },
      { date:'2026-01-05', total:1, durationMs:5, usage:tokens(1) },
    ],
    filtered:[{ date:'2026-01-03', total:2, durationMs:190, usage:tokens(300) }],
  });
  assert.deepEqual(board.stats.timeline.filtered[0].usage, board.stats.filtered.usage);
  assert.equal(board.stats.timeline.filtered[0].total, board.stats.filtered.total);
  for (let day = 6; day <= 19; day++) store.persist(task({ created:at(day), status:'queued', cwd:'/other' }));
  const recent = store.board(options).stats.timeline;
  assert.equal(recent.global.length, 14);
  assert.equal(recent.global[0].date, '2026-01-06');
  assert.equal(recent.global.at(-1).date, '2026-01-19');
  assert.deepEqual(recent.filtered, board.stats.timeline.filtered);
  const all = store.board().stats.timeline;
  assert.deepEqual(all.global, all.filtered);
  assert.deepEqual(store.board({ query:'missing' }).stats.timeline.filtered, []);
});

test('diff files and line counts survive truncation, persistence and a new snapshot', t => {
  const f = fixture(t), store = f.open();
  const record = task({ cwd: '/repo' });
  recordFileChanges(record, 'one', [
    { path: '/repo/missing.txt', kind: { type: 'add' }, diff: 'hello\n+world\n' },
    { path: '/repo/old name.txt', kind: { type: 'update', move_path: '/repo/new name.txt' }, diff: '@@ -1 +1 @@\n--- a\n+++ b\n' },
  ]);
  assert.match(record.diff, /\+\+world/);
  assert.deepEqual(record.changedFiles, [
    { path: 'missing.txt', kind: 'add', additions: 2, deletions: 0 },
    { path: 'new name.txt', kind: 'rename', additions: 1, deletions: 1 },
  ]);
  const diff = 'diff --git a/long.txt b/long.txt\n--- /dev/null\n+++ b/long.txt\n@@ -0,0 +1 @@\n+' + 'x'.repeat(131072) + '\n' +
    'diff --git a/short.txt b/short.txt\n--- a/short.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-text\n';
  recordDiff(record, 'one', diff);
  store.persist(record);
  store.close();
  const reopened = f.open(), loaded = reopened.tasks.get(record.id);
  const detail = reopened.view(loaded, true);
  assert.equal(detail.diff, diff);
  assert.equal(detail.diffTruncated, false);
  const last = reopened.replyPage(loaded,detail.diffReplyKey,131072);
  assert.equal(last.text,diff.slice(131072));
  assert.equal(last.nextOffset,null);
  assert.deepEqual(detail.changedFiles, [
    { path: 'long.txt', kind: 'add', additions: 1, deletions: 0 },
    { path: 'short.txt', kind: 'delete', additions: 0, deletions: 1 },
  ]);
  const summary = reopened.view(loaded);
  assert.equal(summary.changedFilesCount, 2);
  assert.equal(summary.diff, undefined);
  recordDiff(loaded, 'two', '');
  reopened.persist(loaded);
  assert.throws(() => reopened.replyPage(loaded,detail.diffReplyKey,0), /补丁已变化/);
  assert.deepEqual([reopened.readDiff(loaded), loaded.diffTruncated, loaded.changedFiles], ['', false, []]);
});

test('retentionDays parses the environment value with a safe default', () => {
  assert.equal(retentionDays(undefined), defaultRetentionDays);
  assert.equal(retentionDays(''), defaultRetentionDays);
  assert.equal(retentionDays('7'), 7);
  assert.equal(retentionDays('0'), 0);
  assert.equal(retentionDays('0.5'), 0.5);
  assert.equal(retentionDays('-1'), defaultRetentionDays);
  assert.equal(retentionDays('soon'), defaultRetentionDays);
});

test('prune removes old finished tasks with their notices and messages, keeping referenced upstreams', t => {
  const f = fixture(t);
  const store = f.open();
  const at = Date.parse('2026-06-01T00:00:00Z');
  const old = new Date(at - 40 * day).toISOString(), recent = new Date(at - 5 * day).toISOString();
  const persistAt = (record, updated, ...rest) => { store.persist(record, ...rest); record.updated = updated;
    store.db.prepare('UPDATE tasks SET body=? WHERE id=?').run(JSON.stringify(record), record.id); };
  const oldDone = task({ status: 'done', kind: 'discussion' });
  persistAt(oldDone, old, true, { key: 'k', speaker: 'Astra Max', text: 'reply' });
  const oldCancelled = task({ status: 'cancelled' });
  persistAt(oldCancelled, old);
  const recentDone = task({ status: 'done' });
  persistAt(recentDone, recent);
  const oldBlocked = task({ status: 'blocked' });
  persistAt(oldBlocked, old);
  const neededUpstream = task({ status: 'done' });
  persistAt(neededUpstream, old);
  const waiting = task({ status: 'queued', dependsOn: [neededUpstream.id] });
  persistAt(waiting, old);
  const finishedDownstream = task({ status: 'done', dependsOn: [oldCancelled.id] });
  persistAt(finishedDownstream, old);

  assert.equal(store.prune(0, at), 0, '0 disables pruning');
  const ids = store.pruneCandidates(30, at).map(r => r.id).sort();
  assert.deepEqual(ids, [oldDone.id, oldCancelled.id, finishedDownstream.id].sort());
  let changes = 0;
  store.changes.on('change', () => changes++);
  assert.equal(store.prune(30, at), 3);
  assert.equal(changes, 1);
  assert.deepEqual([...store.tasks.keys()].sort(), [recentDone.id, oldBlocked.id, neededUpstream.id, waiting.id].sort());
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM notices WHERE task_id=?').get(oldDone.id).n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM discussion_messages WHERE task_id=?').get(oldDone.id).n, 0);
  assert.equal(store.waitInfo(waiting), null, 'the kept upstream still satisfies its downstream');
  assert.equal(store.prune(30, at), 0);
  store.close();
  assert.deepEqual([...f.open().tasks.keys()].sort(), [recentDone.id, oldBlocked.id, neededUpstream.id, waiting.id].sort());
});

test('adoptTasks transfers ownership, deduplicates request keys, updates notices and rolls back cleanly', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const store = f.open();
  const nextOrigin = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const existingInTarget = task({ origin: nextOrigin, requestKey: 'shared-key', status: 'done' });
  store.persist(existingInTarget);

  const streamed = task({
    requestKey: 'shared-key', status: 'running', diff: 'diff --git a/a.js b/a.js\n+1\n',
    changedFiles: [{ path: 'a.js', kind: 'update', additions: 1, deletions: 0 }],
  });
  store.persist(streamed);
  const patch = 'diff --git a/a.js b/a.js\n+2\n';
  streamed.diff = patch;
  store.preview(streamed);
  t.mock.timers.tick(250);
  assert.equal(store.db.prepare('SELECT diff FROM task_diffs WHERE id=?').get(streamed.id).diff, patch);

  const blocked = task({ requestKey: 'child-key', status: 'blocked', dependsOn: [streamed.id] });
  store.persist(blocked, true);
  blocked.delivery = 'retry';
  blocked.deliveryError = 'old conversation unavailable';
  store.persist(blocked, false, null, { delivered: 0, attempts: 2, retryAt: 9999999999 });

  const discussion = task({
    requestKey: 'disc-key', kind: 'discussion', status: 'review', runKey: 'r1',
    reviewedRunKey: 'r1', delegateOrigin: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', awaitingDelegate: true,
  });
  store.persist(discussion, true);
  const discussionNotice = discussion.noticeId;
  discussion.delivery = 'failed';
  discussion.deliveryError = 'old delegate unavailable';
  store.persist(discussion, false, null, { delivered: 2, attempts: 12, retryAt: 0 });

  store.db.exec(`CREATE TRIGGER fail_adopt BEFORE UPDATE ON tasks
    BEGIN SELECT RAISE(ABORT, 'adopt failed'); END`);
  try {
    assert.throws(() => store.adoptTasks([streamed, blocked, discussion], nextOrigin), /adopt failed/);
  } finally {
    store.db.exec('DROP TRIGGER fail_adopt');
  }
  assert.equal(streamed.origin, origin);
  assert.equal(streamed.requestKey, 'shared-key');
  assert.equal(store.db.prepare('SELECT diff FROM task_diffs WHERE id=?').get(streamed.id).diff, patch);
  assert.equal(blocked.deliveryError, 'old conversation unavailable');
  assert.equal(discussion.delivery, 'failed');
  assert.equal(discussion.deliveryError, 'old delegate unavailable');

  const adopted = store.adoptTasks([streamed, blocked, discussion], nextOrigin);
  assert.equal(adopted.length, 3);
  assert.equal(streamed.origin, nextOrigin);
  assert.equal(streamed.originalOrigin, origin);
  assert.equal(streamed.originalRequestKey, 'shared-key');
  assert.notEqual(streamed.requestKey, 'shared-key');
  assert.equal(blocked.delivery, 'pending');
  assert.equal(blocked.deliveryError, '');
  assert.equal(discussion.delivery, 'pending');
  assert.equal(discussion.deliveryError, '');
  assert.equal(discussion.noticeId, discussionNotice);
  assert.deepEqual({ ...store.db.prepare('SELECT origin, delivered, attempts, retry_at FROM notices WHERE id=?').get(discussionNotice) },
    { origin: nextOrigin, delivered: 0, attempts: 0, retry_at: 0 });
  assert.equal(discussion.delegateOrigin, null);
  assert.equal(discussion.awaitingDelegate, false);
  assert.equal(discussion.reviewedRunKey, undefined);
  assert.equal(store.waitInfo(blocked), null);
  assert.equal(store.db.prepare('SELECT diff FROM task_diffs WHERE id=?').get(streamed.id).diff, patch);
  const noticeRow = store.db.prepare('SELECT origin, attempts, retry_at FROM notices WHERE task_id=?').get(blocked.id);
  assert.deepEqual({ ...noticeRow }, { origin: nextOrigin, attempts: 0, retry_at: 0 });
  const sqlRow = store.db.prepare('SELECT origin, request_key, body FROM tasks WHERE id=?').get(streamed.id);
  assert.equal(sqlRow.origin, nextOrigin);
  assert.equal(sqlRow.request_key, streamed.requestKey);
  assert.equal(JSON.parse(sqlRow.body).diff, undefined);
  store.close();

  const reopened = f.open();
  assert.equal(reopened.tasks.get(streamed.id).origin, nextOrigin);
  assert.equal(reopened.readDiff(reopened.tasks.get(streamed.id)), patch);
  assert.equal(reopened.tasks.get(blocked.id).dependsOn[0], streamed.id);
});
