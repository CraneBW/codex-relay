export const criticalBusyTimeout = 5000;
export const scheduledNotice = '(delivered=0 OR (delivered IN (1,2) AND retry_at>0))';
const retainedStatement = Symbol('retained SQLite statement');

export function iterateRows(db, sql) {
  const statement = db.prepare(sql);
  const iterator = statement.iterate();
  // Node 22.13 can collect the statement while the native iterator is still active.
  Object.defineProperty(iterator, retainedStatement, { value:statement });
  return iterator;
}

export function initializeSchema(db) {
  db.exec(`
      PRAGMA busy_timeout=${criticalBusyTimeout};
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, origin TEXT NOT NULL, request_key TEXT NOT NULL, body TEXT NOT NULL,
        UNIQUE(origin,request_key)
      );
      CREATE INDEX IF NOT EXISTS tasks_by_request ON tasks(request_key);
      CREATE TABLE IF NOT EXISTS peer_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL,
        sender TEXT NOT NULL, recipient TEXT, msg_key TEXT NOT NULL,
        text TEXT NOT NULL, created TEXT NOT NULL, UNIQUE(sender,msg_key)
      );
      CREATE INDEX IF NOT EXISTS peers_by_room ON peer_messages(room,seq);
      CREATE INDEX IF NOT EXISTS peers_by_recipient ON peer_messages(recipient);
      CREATE TABLE IF NOT EXISTS task_outputs (
        task_id TEXT NOT NULL, reply_key TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(task_id,reply_key)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS task_diffs (
        id TEXT PRIMARY KEY, diff TEXT NOT NULL, updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_adoptions (
        target TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL, task_ids TEXT NOT NULL, history_ids TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS adoption_choices (
        target TEXT NOT NULL, workspace TEXT NOT NULL, title_hash TEXT NOT NULL, source TEXT NOT NULL,
        PRIMARY KEY(target,workspace,title_hash)
      );
      CREATE TABLE IF NOT EXISTS notices (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS notices_by_task ON notices(task_id);
      CREATE INDEX IF NOT EXISTS pending_notices ON notices(delivered) WHERE delivered=0;
      CREATE INDEX IF NOT EXISTS reminder_notices ON notices(retry_at) WHERE delivered=1 AND retry_at>0;
      CREATE INDEX IF NOT EXISTS scheduled_notices ON notices(retry_at) WHERE ${scheduledNotice};
      CREATE TABLE IF NOT EXISTS discussion_messages (
        task_id TEXT NOT NULL, message_key TEXT NOT NULL, speaker TEXT NOT NULL, body TEXT NOT NULL, at TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'main',
        PRIMARY KEY(task_id,message_key)
      );
    `);
  if (!db.prepare('PRAGMA table_info(discussion_messages)').all().some(column => column.name === 'actor'))
    db.exec("ALTER TABLE discussion_messages ADD COLUMN actor TEXT NOT NULL DEFAULT 'main'");
  db.exec(`DELETE FROM notices WHERE delivered<>0 AND NOT EXISTS (
      SELECT 1 FROM tasks WHERE tasks.id=notices.task_id
        AND json_extract(tasks.body, '$.noticeId')=notices.id AND json_extract(tasks.body, '$.status')=notices.status
    )`);
  const adoptionColumns = db.prepare('PRAGMA table_info(conversation_adoptions)').all().map(column => column.name);
  if (!adoptionColumns.includes('history_owners'))
    db.exec("ALTER TABLE conversation_adoptions ADD COLUMN history_owners TEXT NOT NULL DEFAULT '{}'");
  if (!adoptionColumns.includes('workspace'))
    db.exec("ALTER TABLE conversation_adoptions ADD COLUMN workspace TEXT NOT NULL DEFAULT ''");
}
