import { iterateRows } from './store-schema.mjs';
import { FilePages } from './file-pages.mjs';

// All released stores use SQLite user_version 0. These features distinguish their on-disk layouts.
const tableColumns = {
  tasks: ['id', 'origin', 'request_key', 'body'],
  peer_messages:['seq','room','sender','recipient','msg_key','text','created'],
  notices: ['id', 'task_id', 'origin', 'status', 'delivered', 'attempts', 'retry_at'],
  discussion_messages: ['task_id', 'message_key', 'speaker', 'body', 'at'],
  task_diffs: ['id', 'diff', 'updated'],
  task_outputs: ['task_id', 'reply_key', 'body'],
  task_file_pages: ['task_id','page_index','files_key','body','digest'],
  conversation_adoptions: ['target', 'source', 'title', 'task_ids', 'history_ids'],
  adoption_choices: ['target', 'workspace', 'title_hash', 'source'],
};
const primaryKeys = {
  peer_messages:['seq'], tasks: ['id'], notices: ['id'], discussion_messages: ['task_id', 'message_key'],
  task_outputs:['task_id','reply_key'], task_file_pages:['task_id','page_index'],
  task_diffs: ['id'], conversation_adoptions: ['target'], adoption_choices: ['target', 'workspace', 'title_hash'],
};
const integerColumns = new Set(['seq','delivered', 'attempts', 'retry_at', 'updated','page_index']);
const defaults = { delivered: '0', attempts: '0', retry_at: '0', actor: "'main'" };
const noticeIndexes = [
  ['notices_by_task', 'task_id', ''],
  ['pending_notices', 'delivered', 'delivered=0'],
  ['reminder_notices', 'retry_at', 'delivered=1 AND retry_at>0'],
];

function checkTable(db, name, expected) {
  const columns = db.prepare('SELECT * FROM pragma_table_info(?) ORDER BY cid').all(name);
  const primary = primaryKeys[name];
  // The worker uses rowid for task load order, notice delivery, and discussion pagination.
  if (['tasks', 'notices', 'discussion_messages'].includes(name) &&
      db.prepare("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?").get(name).wr)
    throw Error('必需表缺少 rowid · ' + name);
  for (const key of expected) {
    const column = columns.find(c => c.name === key);
    if (!column) throw Error(`缺少必需列 ${name}.${key}`);
    const type = integerColumns.has(key) ? 'INTEGER' : 'TEXT';
    if (column.type.toUpperCase() !== type || column.pk !== primary.indexOf(key) + 1 ||
        ((!column.pk || primary.length > 1) && !column.notnull && !(name === 'peer_messages' && key === 'recipient')))
      throw Error(`列类型、非空约束或主键不符 ${name}.${key}`);
    if (Object.hasOwn(defaults, key) && column.dflt_value !== defaults[key])
      throw Error(`列默认值不符 ${name}.${key}`);
  }
  if (columns.filter(column => column.pk).length !== primary.length)
    throw Error('主键列数量不符 ' + name);
  // Store inserts these two records positionally.
  if (['tasks', 'task_diffs','task_outputs'].includes(name) && columns.map(c => c.name).join() !== expected.join())
    throw Error('列顺序或数量不符 ' + name);
}

function checkIndexes(db, requiredNoticeCount) {
  const indexKeys = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno');
  const listIndexes = db.prepare('SELECT * FROM pragma_index_list(?)');
  const unique = listIndexes.all('tasks').some(i => i.unique && !i.partial &&
    indexKeys.all(i.name).map(k => k.name).join() === 'origin,request_key');
  if (!unique) throw Error('缺少唯一索引 tasks(origin,request_key)');
  const noticeList = listIndexes.all('notices');
  for (const [name, key, where] of noticeIndexes.slice(0, requiredNoticeCount)) {
    const index = noticeList.find(i => i.name === name);
    if (!index) throw Error('缺少必需索引 ' + name);
    const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(name);
    const normalize = text => text.replace(/\s+/g, '').toLowerCase();
    const predicate = sql.split(/\bwhere\b/i)[1] || '';
    if (index.unique || indexKeys.all(name).map(k => k.name).join() !== key || normalize(predicate) !== normalize(where))
      throw Error('索引列或筛选条件不符 ' + name);
  }
}

function checkRecords(db, tables) {
  const findNotice = db.prepare('SELECT task_id, status FROM notices WHERE id=?');
  const pages = tables.includes('task_file_pages') && new FilePages(db);
  const paged = new Set();
  for (const { id, origin, request_key, body } of iterateRows(db, 'SELECT id, origin, request_key, body FROM tasks')) {
    let task;
    try { task = JSON.parse(body); } catch { throw Error(`tasks.body JSON 损坏 · id=${id}`); }
    if (typeof id !== 'string' || task?.id !== id || task.origin !== origin || task.requestKey !== request_key)
      throw Error(`tasks.body 与 id、origin 或 request_key 不符 · id=${id}`);
    if (task.filesKey || task.changedFilesTotal != null) {
      if (!pages || !task.filesKey) throw Error('文件清单缺少索引或数据表 · id=' + id);
      pages.full(task,true);
      paged.add(id);
    }
    if (!Array.isArray(task.events) || task.events.some(event => !event || typeof event !== 'object' || Array.isArray(event)))
      throw Error(`tasks.body.events 格式错误 · id=${id}`);
    if ((task.commands != null && !Array.isArray(task.commands)) || (task.dependsOn != null && !Array.isArray(task.dependsOn)))
      throw Error(`tasks.body.commands 或 dependsOn 格式错误 · id=${id}`);
    if (task.noticeId != null) {
      if (typeof task.noticeId !== 'string') throw Error(`tasks.body.noticeId 格式错误 · id=${id}`);
      const notice = findNotice.get(task.noticeId);
      if (notice && notice.task_id !== id) throw Error(`tasks.body.noticeId 引用其他任务的通知 · id=${id}`);
      // Closed tasks may retain a previous notice ID after the outbox entry is removed.
      if (['review', 'blocked'].includes(task.status) && notice?.status !== task.status)
        throw Error(`tasks.body.noticeId 与当前待处理通知不符 · id=${id}`);
    }
  }
  if (pages) for (const row of iterateRows(db,'SELECT DISTINCT task_id FROM task_file_pages'))
    if (!paged.has(row.task_id)) throw Error('文件清单缺少关联任务 · id=' + row.task_id);
  for (const [name, key] of [['discussion_messages', 'task_id'], ['notices', 'task_id'], ['task_diffs', 'id'], ['task_outputs','task_id']]) {
    if (!tables.includes(name)) continue;
    const orphan = db.prepare(`SELECT child.${key} AS id FROM ${name} child
      WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id=child.${key}) LIMIT 1`).get();
    if (orphan) throw Error(`${name}.${key} 引用不存在的任务 · id=${orphan.id}`);
  }
  if (tables.includes('peer_messages')) {
    const invalid = db.prepare(`SELECT m.seq FROM peer_messages m
      LEFT JOIN tasks s ON s.id=m.sender LEFT JOIN tasks r ON r.id=m.recipient
      WHERE json_extract(s.body,'$.room') IS NOT m.room OR (m.recipient IS NOT NULL AND
        json_extract(r.body,'$.room') IS NOT m.room) LIMIT 1`).get();
    if (invalid) throw Error('频道消息与任务不匹配 · seq=' + invalid.seq);
  }
  const text = value => typeof value === 'string' && value.length > 0;
  const list = value => Array.isArray(value) && value.every(text);
  const owners = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([id, owner]) => text(id) && text(owner));
  function checkJson(table, row, key, matches) {
    let value;
    if (typeof row[key] === 'string') {
      try { value = JSON.parse(row[key]); } catch { /* Report the column and affected owner below. */ }
    }
    if (!matches(value)) throw Error(`${table}.${key} JSON 类型或数据损坏 · target=${row.target}`);
  }
  // An adoption records historical IDs, which retention may legitimately have pruned.
  if (tables.includes('conversation_adoptions')) {
    for (const row of iterateRows(db, 'SELECT * FROM conversation_adoptions')) {
      for (const key of ['task_ids', 'history_ids']) checkJson('conversation_adoptions', row, key, list);
      if (tables.includes('adoption_choices')) {
        checkJson('conversation_adoptions', row, 'history_owners', owners);
        // The migration uses an empty TEXT sentinel for bindings created before workspace scoping.
        if (row.workspace !== '') checkJson('conversation_adoptions', row, 'workspace', list);
      }
    }
  }
  if (tables.includes('adoption_choices')) {
    for (const row of iterateRows(db, 'SELECT target,workspace,title_hash,source FROM adoption_choices')) {
      checkJson('adoption_choices', row, 'workspace', list);
      // Empty source is the retained tombstone protecting a previously shown title from reuse.
      if (!text(row.target) || typeof row.source !== 'string' || typeof row.title_hash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(row.title_hash))
        throw Error('adoption_choices 的候选标识损坏 · target=' + row.target);
    }
  }
}

// Inspect one consistent snapshot. The caller owns the read transaction and connection.
// Throws on an unsupported layout, corrupt data or a broken task association. Never migrates.
export function inspectDatabase(db) {
  const { user_version: userVersion } = db.prepare('PRAGMA user_version').get();
  if (userVersion !== 0) throw Error('不支持的 SQLite user_version=' + userVersion);
  const integrity = db.prepare('PRAGMA integrity_check(1)').get().integrity_check;
  if (integrity !== 'ok') throw Error('SQLite integrity_check 失败 · ' + integrity);
  const foreignKey = db.prepare('PRAGMA foreign_key_check').get();
  if (foreignKey) throw Error('SQLite foreign_key_check 失败 · ' + foreignKey.table);

  const objects = db.prepare("SELECT type, name FROM sqlite_schema WHERE type IN ('table','index')").all();
  const hasTable = name => objects.some(o => o.type === 'table' && o.name === name);
  const hasIndex = name => objects.some(o => o.type === 'index' && o.name === name);
  const adoptionColumns = db.prepare("SELECT name FROM pragma_table_info('conversation_adoptions')").all().map(row => row.name);
  const choices = hasTable('adoption_choices') || adoptionColumns.includes('history_owners') || adoptionColumns.includes('workspace');
  const adoptions = choices || hasTable('conversation_adoptions') || hasIndex('reminder_notices');
  const diffs = adoptions || hasTable('task_diffs');
  const indexed = diffs || hasIndex('notices_by_task') || hasIndex('pending_notices');
  const actors = indexed || !!db.prepare("SELECT 1 FROM pragma_table_info('discussion_messages') WHERE name='actor'").get();
  const schema = choices ? 'adoption-choices' : adoptions ? 'conversation-adoptions' : diffs ? 'task-diffs' : indexed ? 'indexed-notices' :
    actors ? 'discussion-actors' : 'legacy';
  const tables = ['tasks', 'notices', 'discussion_messages'];
  if (diffs) tables.push('task_diffs');
  for (const name of ['task_outputs','task_file_pages','peer_messages']) if (hasTable(name)) tables.push(name);
  if (adoptions) tables.push('conversation_adoptions');
  if (choices) tables.push('adoption_choices');
  for (const name of tables) {
    if (!hasTable(name)) throw Error('缺少必需表 ' + name);
    const columns = [...tableColumns[name]];
    if (name === 'discussion_messages' && actors) columns.push('actor');
    if (name === 'conversation_adoptions' && choices) columns.push('history_owners', 'workspace');
    checkTable(db, name, columns);
    if (name === 'conversation_adoptions' && choices) {
      for (const [key, value] of [['workspace', "''"], ['history_owners', "'{}'"]]) {
        const column = db.prepare('SELECT dflt_value FROM pragma_table_info(?) WHERE name=?').get(name, key);
        if (column.dflt_value !== value) throw Error(`列默认值不符 ${name}.${key}`);
      }
    }
  }
  checkIndexes(db, adoptions ? 3 : indexed ? 2 : 0);
  checkRecords(db, tables);
  const counts = Object.fromEntries(tables.sort().map(name => [
    name, db.prepare('SELECT count(*) AS total FROM ' + name).get().total,
  ]));
  return { userVersion, schema, counts };
}
