import { globalLimit } from './hub-path.mjs';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { effortName, modelName, sessionPermission } from './models.mjs';
import { inside, realWorkspacePath, worktreesPath } from './paths.mjs';
import { removeWorktree } from './worktrees.mjs';
import { templateSnapshot } from './templates.mjs';
import { orderTasks } from './board-order.mjs';
import { acceptedDiscussionConclusion, discussionActor, replyText } from './discussion.mjs';
import { DiscussionArchive, textPage } from './discussion-archive.mjs';
import { criticalBusyTimeout, initializeSchema, iterateRows } from './store-schema.mjs';
import { FilePages, convertFilePages } from './file-pages.mjs';
import { runningStates } from './task-contract.mjs';

export const terminal = new Set(['done', 'cancelled']);
export const active = new Set(runningStates);
const choiceHash = label => createHash('sha256').update(label).digest('hex');
const defaultDiscussionLimit = 8;
const maxDiscussionLimit = 100;
const archivedSummaryLimit = 100;
const discussionColumns = "message_key AS messageKey, speaker, body, at, CASE WHEN speaker GLOB 'Astra *' THEN 'astra' ELSE actor END AS actor";
const previewFlushDelays = [250, 1000, 4000];
const historyFields = ['goal', 'prompt', 'events', 'commands', 'command', 'result'];
export const clip = (value, size = 2400) => String(value ?? '').slice(0, size);
export const tail = (value, size = 2400) => String(value ?? '').slice(-size);
export const now = () => new Date().toISOString();
export const noticeRecipient = task => task.delegateOrigin || task.origin;
export const noticeReplyRoute = task => task.delegateOrigin ? task.delegateReplyRoute ?? task.replyRoute : task.replyRoute;
export const actionableNotice = task => task?.noticeId && (task.status === 'review' || task.status === 'blocked');
const handoffFields = ['handoffState', 'handoffReminderAt', 'handoffStartedAt', 'handoffError',
  'handoffSentAt', 'handoffReminders', 'handoffContinued', 'handoffSession', 'handoffNoticeId',
  'handoffProgressAt', 'handoffDeadlineAt', 'handoffQuotaUntil', 'noticeRouteWaiting'];
export function clearHandoff(task) {
  for (const key of handoffFields) delete task[key];
}
export const taskLabel = task => task.nodeLabel || task.title;
export const defaultRetentionDays = 30;
const dayMs = 86400000;
// Days to keep finished tasks. 0 disables pruning; an unset or invalid value uses the default.
export function retentionDays(value = process.env.CODEX_RELAY_RETENTION_DAYS) {
  if (value === undefined || String(value).trim() === '') return defaultRetentionDays;
  const days = Number(value);
  return Number.isFinite(days) && days >= 0 ? days : defaultRetentionDays;
}
// Doctor and the worker use one rule, even after an upgrade or a failed merge cleanup.
export function retentionCandidates(rows, days, at = Date.now()) {
  if (!(days > 0)) return [];
  const cutoff = at - days * dayMs;
  const referenced = new Set();
  const expired = [];
  for (const task of rows) {
    if (!terminal.has(task.status)) {
      for (const id of task.dependsOn || []) referenced.add(id);
      continue;
    }
    if (task.targetReleasePending || task.worktreeAcceptance?.releasePending) continue;
    // Age alone cannot authorize forcing an overdue archive. The checkout may still
    // hold ignored files, a staged-only change, or writes after acceptance.
    if (task.worktree && task.worktreePath && !task.worktreeCleanedAt &&
        (task.mergeStatus === 'merged' || task.worktreeCleanupError)) continue;
    if (Date.parse(task.updated) < cutoff) expired.push(task);
  }
  return expired.filter(task => !referenced.has(task.id));
}

const reference = task => ({ id: task.id, label: taskLabel(task), status: task.status });
const holdsWriteLock = task => task.mode === 'write' && !task.worktree && !!task.lease;
// The sender lease completes before its asynchronous target release is acknowledged.
const reservesWritePath = task => holdsWriteLock(task) ||
  (task.mode === 'write' && !task.worktree && !!task.targetReleasePending);
const blocked = new Set(['blocked', 'waiting_user', 'host']);
const matchesStatus = (status, filter) => filter === 'all' ||
  (filter === 'active' && (active.has(status) || status === 'queued')) ||
  (filter === 'attention' && (blocked.has(status) || status === 'review')) ||
  (filter === 'done' && status === 'done');

// Local worktrees belong to their dispatch project. SSH reports its physical cwd after connecting.
const boardCwd = task => task.host ? task.executionCwd || task.cwd : task.cwd;
function localWorkspace(path) {
  if (path && process.platform === 'darwin') {
    try { return realWorkspacePath(path); } catch { /* Retain the recorded path for removed projects. */ }
  }
  return path;
}

function searchText(task) {
  const { id, title, nodeLabel, graphTitle, graphId, model, effort, cwd, mode, status, template } = task;
  const { permission, sandbox, approvalPolicy } = sessionPermission({ mode }, task);
  return [id, title, nodeLabel, graphTitle, graphId, model, modelName(model), effort, cwd, task.host, task.sessionName, template,
    permission, sandbox, approvalPolicy, status, effortName(effort)].join(' ').toLowerCase();
}

const tokenFields = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens',
  'outputTokens', 'reasoningOutputTokens'];
const tokenBreakdown = (usage = {}) => Object.fromEntries(tokenFields.map(key =>
  [key, Number.isSafeInteger(usage[key]) && usage[key] > 0 ? usage[key] : 0]));
const emptyUsage = () => ({ ...tokenBreakdown(), modelContextWindow: null });
const modelTotals = () => ({ turns: 0, durationMs: 0, usage: emptyUsage(), contextTokens: null });
function taskModels(task) {
  return task.modelUsage ?? (task.model ? { [task.model]: {
    turns: task.turns ?? 0, durationMs: task.durationMs ?? 0, usage: task.usage ?? emptyUsage(),
    contextTokens: task.contextTokens ?? null,
  } } : {});
}
function addTokens(target, source) {
  for (const key of tokenFields) target[key] += source?.[key] ?? 0;
}
function taskStats() {
  return { total: 0, statuses: {}, durationMs: 0, usage: tokenBreakdown(), models: {}, difficulties: {} };
}
function taskDay(created) {
  const date = new Date(created ?? NaN);
  if (!Number.isFinite(date.valueOf())) return null;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}
function addDailyStats(days, date, task) {
  if (!date) return;
  if (!days.has(date)) days.set(date, { date, total: 0, durationMs: 0, usage: tokenBreakdown() });
  const day = days.get(date);
  day.total++;
  day.durationMs += task.durationMs ?? 0;
  addTokens(day.usage, task.usage);
}
const recentDays = days => [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-14);

function addTaskStats(stats, task) {
  stats.total++;
  stats.statuses[task.status] = (stats.statuses[task.status] ?? 0) + 1;
  const difficulty = task.difficulty || 'unknown';
  stats.difficulties[difficulty] = (stats.difficulties[difficulty] ?? 0) + 1;
  stats.durationMs += task.durationMs ?? 0;
  addTokens(stats.usage, task.usage);
  const models = taskModels(task), current = task.model || 'unknown';
  for (const name of new Set([current, ...Object.keys(models)])) {
    const bucket = stats.models[name] ??= { tasks: 0, turns: 0, durationMs: 0, usage: tokenBreakdown() };
    const model = models[name];
    bucket.tasks++;
    bucket.turns += model?.turns ?? 0;
    bucket.durationMs += model?.durationMs ?? 0;
    addTokens(bucket.usage, model?.usage);
  }
}

function topologyKey(task) {
  return JSON.stringify([task.origin, task.cwd, task.host, boardCwd(task), task.title, task.nodeLabel, task.graphId, task.graphTitle,
    task.status, task.mode, task.worktree, holdsWriteLock(task), reservesWritePath(task), task.dependsOn, task.awaitingDelegate]);
}

function statsKey(task) {
  return JSON.stringify([task.created, task.status, task.difficulty, task.durationMs, task.usage,
    task.model, task.modelUsage, task.turns]);
}

const taskOrder = (a, b) => Number(terminal.has(a.status)) - Number(terminal.has(b.status)) ||
  b.updated.localeCompare(a.updated);

function addIndexedTask(index, key, task) {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(task);
}

function removeIndexedTask(index, key, task) {
  const tasks = index.get(key);
  if (tasks?.delete(task) && !tasks.size) index.delete(key);
}

function normalizeCommands(task) {
  task.commands ??= task.command ? [task.command] : [];
  if (task.commands.length) task.command = task.commands.at(-1);
  return task;
}

function checkpointBody(task) {
  // The loader already reconstructs the current command from the retained list.
  if (task.command && task.command === task.commands?.at(-1))
    return JSON.stringify({ ...task, command:undefined });
  return JSON.stringify(task);
}

export class Store {
  #syncMode = 'FULL';
  #previewBatches = new Map();
  #previewFailures = new Map();
  #previewOffsets = new WeakMap();
  #utf8Checkpoints;
  #persisted = new WeakMap();
  #diffs = new WeakMap();
  #patchSources = new Map();
  #readArchivedPatch;
  #readLegacyPatch;
  #history = new WeakMap();
  #selectHistory;
  #selectGoal;
  #selectResult;
  #historyView;
  #lastReply;
  #derived = new WeakMap();
  #indexed = new WeakMap();
  #nextPosition = 0;
  #scheduling = new Set();
  #openTasks = new Set();
  #dependents = new Map();
  #movedReceipts = new Map();
  #conversations = new Map();
  #ownedRequest;
  #topology;
  #global;
  #ordered;
  #archived;
  #archivedSummaries = new Map();
  #boardCache;
  #upsertTask;
  #updatePreview;
  #upsertDiff;
  #deleteDiff;
  #deleteNotices;
  #discussionCount;
  #discussionPage;
  #discussionByKey;

  constructor(dir, hub) {
    this.hub = hub;
    this.db = new DatabaseSync(join(dir, 'tasks.sqlite'));
    this.replies = new DiscussionArchive(dir);
    this.outputs = new DiscussionArchive(dir, 'execution');
    this.worktreesDir = hub?.worktreesDir ?? worktreesPath(dir);
    const concurrency = Number(process.env.CODEX_RELAY_MAX_CONCURRENT);
    this.maxConcurrent = Number.isSafeInteger(concurrency) && concurrency > 0 ? Math.min(globalLimit, concurrency) : globalLimit;
    initializeSchema(this.db);
    // A failed upgrade rolls back the marker table together with every page.
    // Further opens avoid a second JSON pass over the entire history.
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_file_pages'").get()) {
      try { convertFilePages(this.db); }
      catch (error) { this.db.close(); throw error; }
    }
    this.fileLists = new FilePages(this.db);
    this.#utf8Checkpoints = this.db.prepare('PRAGMA encoding').get().encoding === 'UTF-8';
    this.pruneAdoptionBindings();
    this.tasks = new Map();
    const localPaths = new Map();
    const finished = "json_extract(tasks.body,'$.status') IN ('done','cancelled')";
    const historyPaths = historyFields.map(key => "'$." + key + "'").join(', ');
    const rows = iterateRows(this.db, `
      SELECT CASE WHEN ${finished} THEN json_remove(tasks.body,'$.diff',${historyPaths})
                  WHEN json_type(tasks.body,'$.diff') IS NULL THEN tasks.body
                  ELSE json_remove(tasks.body,'$.diff') END AS body,
        CASE WHEN ${finished} THEN json_remove(coalesce(tasks.body->'$.commands[#-1]',tasks.body->'$.command'),'$.output') END AS command,
        CASE WHEN json_type(tasks.body,'$.diff') = 'text' AND json_extract(tasks.body,'$.diff') <> '' THEN 'legacy'
             WHEN json_type(tasks.body,'$.diff') IS NULL AND task_diffs.id IS NOT NULL THEN 'archive' END AS patch
      FROM tasks LEFT JOIN task_diffs USING(id) ORDER BY tasks.rowid`);
    for (const row of rows) {
      const task = JSON.parse(row.body);
      if (row.patch) this.#patchSources.set(task.id, row.patch);
      if (!task.host && task.cwd) {
        if (!localPaths.has(task.cwd)) localPaths.set(task.cwd, localWorkspace(task.cwd));
        task.cwd = localPaths.get(task.cwd);
      }
      if (terminal.has(task.status)) this.#compactHistory(task, row.command && JSON.parse(row.command));
      else normalizeCommands(task);
      this.fileLists.remember(task);
      this.#rememberCommit(task);
      this.#indexChange(task, false);
      this.tasks.set(task.id, task);
    }
    this.changes = new EventEmitter();
    this.changes.setMaxListeners(0);
    this.run = randomUUID();
    this.sequence = 0;
    this.previewTimers = new Map();
  }

  get revision() { return this.run + '/' + this.sequence; }

  // Finished tasks that may be removed. A finished upstream of an unfinished task stays so that
  // the scheduler and the dependency context can still read its result.
  pruneCandidates(days = retentionDays(), at = Date.now()) {
    return retentionCandidates(this.tasks.values(), days, at);
  }

  prune(days = retentionDays(), at = Date.now()) {
    const removed = this.pruneCandidates(days, at).filter(task => {
      try { removeWorktree(task, { prune:true }); return true; }
      catch (error) {
        console.error(`[codex-relay] 清理任务 ${task.id} 的 Worktree 失败 ${error.message}`);
        return false;
      }
    });
    if (!removed.length) return 0;
    let inTransaction = false;
    try {
      this.#sync('FULL');
      this.db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      const statements = ['tasks WHERE id', 'task_diffs WHERE id', 'notices WHERE task_id', 'discussion_messages WHERE task_id',
        'task_outputs WHERE task_id', 'task_file_pages WHERE task_id',
        'peer_messages WHERE sender', 'peer_messages WHERE recipient']
        .map(target => this.db.prepare('DELETE FROM ' + target + '=?'));
      for (const task of removed) for (const statement of statements) statement.run(task.id);
      this.pruneAdoptionBindings();
      this.db.exec('COMMIT');
    } catch (error) {
      if (inTransaction) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve the delete error. */ } }
      throw error;
    }
    for (const task of removed) {
      if (task.kind === 'discussion') this.replies.remove(task.id);
      else this.outputs.remove(task.id);
      if (this.#lastReply?.id === task.id) this.#lastReply = undefined;
      this.#cancelPreview(task.id);
      if (this.#historyView?.task === task) this.#historyView = undefined;
      this.tasks.delete(task.id);
      this.#patchSources.delete(task.id);
      this.#archivedSummaries.delete(task);
      this.#scheduling.delete(task);
      const indexed = this.#indexed.get(task);
      removeIndexedTask(this.#movedReceipts, indexed?.movedReceipt, task);
      removeIndexedTask(this.#conversations, indexed?.origin, task);
      removeIndexedTask(this.#conversations, indexed?.delegateOrigin, task);
      for (const id of indexed?.parents ?? []) removeIndexedTask(this.#dependents, id, task);
    }
    this.#topology = this.#global = this.#archived = undefined;
    this.#storageRecovered(removed);
    this.sequence++;
    this.changes.emit('change');
    for (const task of removed) this.changes.emit('task:' + task.id);
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    return removed.length;
  }

  close() {
    for (const batch of this.#previewBatches.values()) clearTimeout(batch.timer);
    this.#previewBatches.clear();
    this.previewTimers.clear();
    this.#previewFailures.clear();
    this.db.close();
    this.hub?.close();
  }

  savePeerMessage(task,key,to,text) {
    this.#sync('FULL');
    return this.db.prepare('INSERT INTO peer_messages(room,sender,recipient,msg_key,text,created) VALUES(?,?,?,?,?,?)')
      .run(task.room,task.id,to,key,text,now()).lastInsertRowid;
  }

  persist(task, notice = false, message = null, noticeState = null) {
    return this.#persist(task, notice, message, noticeState, false);
  }

  #sync(mode) {
    if (this.#syncMode === mode) return;
    // A preview can be retried later. Waiting on a writer here would block every socket on the worker.
    this.db.exec(`PRAGMA synchronous=${mode}; PRAGMA busy_timeout=${mode === 'NORMAL' ? 0 : criticalBusyTimeout}`);
    this.#syncMode = mode;
  }

  taskVersion(id) {
    return this.#persisted.get(this.tasks.get(id))?.version;
  }

  ownedRequest(origin, requestKey) {
    const row = (this.#ownedRequest ??= this.db.prepare('SELECT id FROM tasks WHERE origin=? AND request_key=?'))
      .get(origin, requestKey);
    return row && this.tasks.get(row.id);
  }

  dispatchReceipt(origin, requestKey) {
    const owned = this.ownedRequest(origin, requestKey);
    let first = owned && (owned.originalOrigin ?? owned.origin) === origin &&
      (owned.originalRequestKey ?? owned.requestKey) === requestKey ? owned : undefined;
    // Old databases may have dispatched the same key again after a transfer.
    // Keep returning the earliest receipt from the original conversation.
    for (const receipt of this.#movedReceipts.get(JSON.stringify([origin, requestKey])) ?? []) {
      if (!first || this.#indexed.get(receipt).position < this.#indexed.get(first).position) first = receipt;
    }
    return first ?? owned;
  }

  // Long-polling a terminal inbox should not sort the entire project history
  // on every transition. The subscriber sorts only matching receipts.
  *ownedTasks(origin) {
    for (const task of this.#conversations.get(origin) ?? []) if (task.origin === origin) yield task;
  }

  conversationTasks(origin) {
    return [...(this.#conversations.get(origin) ?? [])].filter(task => task.origin === origin || task.delegateOrigin === origin)
      .sort((a, b) => taskOrder(a, b) || this.#indexed.get(a).position - this.#indexed.get(b).position);
  }

  dependents(id, origin) {
    const tasks = this.#dependents.get(id);
    if (!tasks) return [];
    return [...tasks].filter(task => task.origin === origin)
      .sort((a, b) => this.#indexed.get(a).position - this.#indexed.get(b).position);
  }

  hasDiff(task) {
    return Object.hasOwn(task, 'diff') ? !!task.diff : this.#patchSources.has(task.id);
  }

  readDiff(task) {
    if (Object.hasOwn(task, 'diff')) return task.diff ?? '';
    const source = this.#patchSources.get(task.id);
    if (source === 'legacy') {
      const row = (this.#readLegacyPatch ??= this.db.prepare('SELECT body FROM tasks WHERE id=?')).get(task.id);
      return row ? JSON.parse(row.body).diff ?? '' : '';
    }
    if (source !== 'archive') return '';
    const row = (this.#readArchivedPatch ??= this.db.prepare('SELECT diff FROM task_diffs WHERE id=?')).get(task.id);
    if (!row) return '';
    return typeof row.diff === 'string' ? row.diff : Buffer.from(row.diff).toString('utf16le');
  }

  // Keep patches independently readable while committing their metadata and notices atomically.
  #writeDiff(task) {
    const prior = this.#patchSources.get(task.id);
    const edited = Object.hasOwn(task, 'diff');
    if (!edited && prior !== 'legacy') return undefined;
    const patch = this.readDiff(task);
    delete task.diff;
    delete task.diffReplyKey; delete task.diffLength;
    if (patch && !task.diffTruncated) {
      task.diffReplyKey = 'diff:' + createHash('sha256').update(patch, 'utf16le').digest('hex');
      task.diffLength = patch.length;
    }
    if (typeof patch === 'string' && patch.length) {
      // Text bindings cannot round trip NULs or isolated UTF-16 surrogate code units.
      const value = patch.isWellFormed() && !patch.includes('\0') ? patch : Buffer.from(patch, 'utf16le');
      (this.#upsertDiff ??= this.db.prepare(`INSERT INTO task_diffs VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET diff=excluded.diff, updated=excluded.updated`)).run(task.id, value, Date.parse(task.updated));
      return 'archive';
    }
    (this.#deleteDiff ??= this.db.prepare('DELETE FROM task_diffs WHERE id=?')).run(task.id);
    return null;
  }

  #publishDiff(task, source) {
    if (source === undefined) return;
    delete task.diff;
    this.#diffs.delete(task);
    if (source) this.#patchSources.set(task.id, source);
    else this.#patchSources.delete(task.id);
  }

  #compactHistory(task, command = Object.hasOwn(task, 'command') ? task.command : this.#history.get(task)) {
    if (terminal.has(task.status)) {
      this.#history.set(task, command ? { ...command, output:undefined } : null);
      for (const key of historyFields) delete task[key];
      this.#derived.get(task)?.pages.clear();
    } else this.#history.delete(task);
  }

  #readHistory(task) {
    const row = (this.#selectHistory ??= this.db.prepare('SELECT ' + historyFields.map(key =>
      "body->'$." + key + "' AS " + key).join(', ') + ' FROM tasks WHERE id=?')).get(task.id);
    if (!row) throw Error('任务历史已不存在。');
    const details = {};
    for (const key of historyFields) if (row[key] !== null) details[key] = JSON.parse(row[key]);
    return normalizeCommands(details);
  }

  readGoal(task) {
    if (Object.hasOwn(task, 'goal') || !this.#history.has(this.tasks.get(task.id))) return task.goal;
    const row = (this.#selectGoal ??= this.db.prepare("SELECT body->'$.goal' AS goal FROM tasks WHERE id=?")).get(task.id);
    return row?.goal ? JSON.parse(row.goal) : undefined;
  }

  readResult(task) {
    if (Object.hasOwn(task, 'result') || !this.#history.has(this.tasks.get(task.id))) return task.result;
    const row = (this.#selectResult ??= this.db.prepare("SELECT body->'$.result' AS result FROM tasks WHERE id=?")).get(task.id);
    return row?.result ? JSON.parse(row.result) : undefined;
  }

  #writeSnapshot(task) {
    // An old or compact live record keeps its payload in the original SQLite row.
    const details = this.#history.has(this.tasks.get(task.id)) ? this.#readHistory(task) : null;
    return { ...details, ...task };
  }

  #writeCheckpoint(task, live, streaming = false) {
    let offset, body;
    if (streaming && this.#utf8Checkpoints && Array.isArray(task.commands) && task.command === task.commands.at(-1)) {
      const previous = this.#previewOffsets.get(live);
      const suffix = ',"updated":' + JSON.stringify(task.updated) + ',"commands":' + JSON.stringify(task.commands) + '}';
      // Keep the unchanged UTF-8 prefix in SQLite. Offsets are learned only by
      // a committed preview and the member boundary must still match on use.
      if (previous !== undefined && (this.#updatePreview ??= this.db.prepare(`
        UPDATE tasks SET body=CAST(substr(CAST(body AS BLOB),1,?) AS TEXT) || ?
        WHERE id=? AND substr(CAST(body AS BLOB),?+1,length(',"updated":'))=CAST(',"updated":' AS BLOB)
      `)).run(previous, suffix, task.id, previous).changes) return;
      const prefix = JSON.stringify({ ...task, updated:undefined, command:undefined, commands:undefined }).slice(0, -1);
      offset = Buffer.byteLength(prefix);
      body = prefix + suffix;
    } else {
      body = checkpointBody(task);
    }
    this.#previewOffsets.delete(live);
    (this.#upsertTask ??= this.db.prepare(
      'INSERT INTO tasks VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET origin=excluded.origin, request_key=excluded.request_key, body=excluded.body'
    )).run(task.id, task.origin, task.requestKey, body);
    return offset;
  }

  #rememberCommit(task) {
    this.#persisted.set(task, { version:(this.#persisted.get(task)?.version ?? 0) + 1,
      status:task.status, noticeId:task.noticeId, delivery:task.delivery, lease:task.lease,
      origin:task.origin, delegateOrigin:task.delegateOrigin, requestKey:task.requestKey });
  }

  #persist(task, notice, message, noticeState, streaming) {
    return this.#commitTasks([{ task, notice, message, noticeState }], streaming)[0];
  }

  persistAll(changes) {
    return this.#commitTasks(changes, false);
  }

  repairReplyRoutes(aliases) {
    if (!aliases.size) return 0;
    const changes = [];
    for (const task of this.tasks.values()) {
      if (task.status === 'cancelled') continue;
      const replyRoute = aliases.get(task.replyRoute) ?? task.replyRoute;
      const delegateReplyRoute = aliases.get(task.delegateReplyRoute) ?? task.delegateReplyRoute;
      if (replyRoute === task.replyRoute && delegateReplyRoute === task.delegateReplyRoute) continue;
      const next = { ...task, replyRoute, delegateReplyRoute };
      const retry = actionableNotice(task) && task.handoffState !== 'waiting_user' &&
        noticeReplyRoute(task) !== noticeReplyRoute(next) && ['pending', 'retry'].includes(task.delivery);
      if (retry) Object.assign(next, { delivery:'pending', deliveryError:'' });
      changes.push({ task:next, preserveUpdated:true,
        noticeState:retry ? { retryAt:Date.parse(task.handoffQuotaUntil) || 0 } : null });
    }
    return this.persistAll(changes).length;
  }

  #commitTasks(changes, streaming) {
    if (!changes.length) return [];
    this.#sync(streaming ? 'NORMAL' : 'FULL');
    this.db.exec('BEGIN IMMEDIATE');
    let written;
    try {
      written = changes.map(change => this.#writeTask(change, streaming));
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* Preserve the write error. */ }
      throw error;
    }

    // The runner and its command callbacks retain these live objects. Publish only
    // after the whole transaction commits, before waking any board or notice reader.
    for (const { live, task, diffSource, message, previewOffset } of written) {
      if (task.result && task.runKey && task.kind !== 'discussion' && task.result !== live.result)
        this.outputs.result(task, task.result);
      if (message) {
        if (this.#lastReply?.id === task.id) this.#lastReply = undefined;
        for (const entry of Array.isArray(message) ? message : [message]) {
          if (entry.actor === 'astra') this.replies.file(task.id, entry.key, entry.text);
        }
      }
      for (const key of Object.keys(live)) if (!Object.hasOwn(task, key)) delete live[key];
      Object.assign(live, task);
      this.#cancelPreview(task.id);
      this.#publishDiff(live, diffSource);
      if (previewOffset !== undefined) this.#previewOffsets.set(live, previewOffset);
      this.#compactHistory(live);
      this.fileLists.remember(live);
      this.tasks.set(task.id, live);
      this.#indexChange(live, !!message);
      if (!streaming) this.#rememberCommit(live);
    }
    const committed = written.map(change => change.live);
    this.#storageRecovered(committed);
    this.sequence++;
    this.changes.emit('change');
    for (const { task, signalTask } of written) {
      if (signalTask) {
        this.changes.emit('task:' + task.id);
        this.changes.emit('inbox:' + task.origin);
      }
      this.changes.emit('progress:' + task.id);
    }
    if (written.some(change => change.signalNotice)) this.changes.emit('notice');
    return committed;
  }

  #writeTask({ task: proposed, notice, message, noticeState, preserveUpdated }, streaming) {
    const live = this.tasks.get(proposed.id) ?? proposed;
    const previous = this.#persisted.get(live);
    const task = this.#writeSnapshot(proposed);
    if (!preserveUpdated) task.updated = now();
    if (!previous && !task.host && task.cwd) task.cwd = localWorkspace(task.cwd);
    const invalidatedNotice = !!previous?.noticeId && (task.status !== previous.status || task.noticeId !== previous.noticeId);
    const resetHandoff = notice || !streaming && !actionableNotice(task) && (task.handoffState || task.handoffContinued);
    if (resetHandoff) clearHandoff(task);
    if (notice) {
      task.noticeId = randomUUID();
      task.delivery = 'pending';
      task.deliveryError = '';
      this.db.prepare('INSERT INTO notices(id, task_id, origin, status) VALUES(?,?,?,?)')
        .run(task.noticeId, task.id, task.origin, task.status);
    }
    if (noticeState) this.db.prepare(`UPDATE notices SET delivered=coalesce(?,delivered),
      attempts=coalesce(?,attempts),retry_at=? WHERE id=?`)
      .run(noticeState.delivered ?? null, noticeState.attempts ?? null, noticeState.retryAt, task.noticeId);
    for (const entry of Array.isArray(message) ? message : message ? [message] : []) {
      this.db.prepare(`INSERT INTO discussion_messages(task_id,message_key,speaker,body,at,actor) VALUES(?,?,?,?,?,?)
        ON CONFLICT(task_id,message_key) DO UPDATE SET body=excluded.body WHERE ?`)
        .run(task.id, entry.key, entry.speaker, entry.text, task.updated,
          discussionActor(entry), Number(!!entry.amend));
    }
    // Run-scoped text survives a follow-up that clears the live result.
    if (task.runKey && task.result && task.kind !== 'discussion' && !streaming) {
      const body = replyText(task.result);
      if (body.length > 4000) this.db.prepare('INSERT OR REPLACE INTO task_outputs VALUES(?,?,?)')
        .run(task.id, task.runKey + '/reply', body.includes('\0') || !body.isWellFormed() ? Buffer.from(body, 'utf16le') : body);
    }
    const diffSource = this.#writeDiff(task);
    const filesChanged = this.fileLists.prepare(task, live);
    const previewOffset = this.#writeCheckpoint(task, live, streaming && diffSource === undefined && !filesChanged);
    if (!streaming) {
      (this.#deleteNotices ??= this.db.prepare('DELETE FROM notices WHERE task_id=? AND (id IS NOT ? OR status<>?)'))
        .run(task.id, task.noticeId ?? null, task.status);
    }
    const signalTask = previous?.status !== task.status || previous?.noticeId !== task.noticeId ||
      previous?.origin !== task.origin || previous?.delegateOrigin !== task.delegateOrigin;
    return { live, task, diffSource, message, previewOffset, signalTask, signalNotice:notice || noticeState || invalidatedNotice };
  }

  pruneAdoptionBindings() {
    // Backfill databases that were already pruned by an older worker, too.
    // All JSON columns retain the v0.2 string-ID representation.
    this.db.exec(`
      UPDATE conversation_adoptions AS binding SET
        task_ids=(SELECT json_group_array(ref.value) FROM json_each(binding.task_ids) ref JOIN tasks ON tasks.id=ref.value),
        history_ids=(SELECT json_group_array(ref.value) FROM json_each(binding.history_ids) ref JOIN tasks ON tasks.id=ref.value),
        history_owners=(SELECT json_group_object(ref.key,ref.value) FROM json_each(binding.history_owners) ref JOIN tasks ON tasks.id=ref.key)
      WHERE EXISTS (SELECT 1 FROM json_each(binding.task_ids) ref WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE id=ref.value))
         OR EXISTS (SELECT 1 FROM json_each(binding.history_ids) ref WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE id=ref.value));
      DELETE FROM conversation_adoptions WHERE json_array_length(task_ids)=0 AND json_array_length(history_ids)=0;
      UPDATE adoption_choices SET source='' WHERE source<>'' AND NOT EXISTS (SELECT 1 FROM tasks WHERE origin=adoption_choices.source);
    `);
  }

  offeredSource(target, workspace, label) {
    return this.db.prepare('SELECT source FROM adoption_choices WHERE target=? AND workspace=? AND title_hash=?')
      .get(target, workspace, choiceHash(label))?.source;
  }

  offerAdoption(target, workspace, candidate) {
    // A previously shown label must never silently select a different source.
    const base = candidate.sourceTitle;
    let label = base, index = 1;
    for (;;) {
      const prior = this.offeredSource(target, workspace, label);
      if (prior === candidate.origin) return label;
      if (prior === undefined) {
        this.db.prepare('INSERT INTO adoption_choices(target,workspace,title_hash,source) VALUES(?,?,?,?)')
          .run(target, workspace, choiceHash(label), candidate.origin);
        return label;
      }
      label = base + '（候选 ' + ++index + '）';
    }
  }

  conversationAdoption(target) {
    const row = this.db.prepare('SELECT source, title, task_ids, history_ids, history_owners, workspace FROM conversation_adoptions WHERE target=?').get(target);
    return row && { source:row.source, title:row.title, taskIds:JSON.parse(row.task_ids), historyIds:JSON.parse(row.history_ids),
      historyOwners:JSON.parse(row.history_owners), workspace:row.workspace };
  }

  adoptTasks(tasks, newOrigin, conversation = null, replyRoute = undefined) {
    if (!tasks.length && !conversation) return [];
    if (tasks.some(task => task.worktreeAcceptance?.status === 'running' || task.worktreeAcceptance?.releasePending))
      throw Error('工作树验收正在进行，请在验收结束后重新接管。');
    const usedKeys = new Set();
    for (const task of this.#conversations.get(newOrigin) ?? []) {
      if (task.origin === newOrigin) usedKeys.add(task.requestKey);
    }
    const snapshots = [], diffSources = new Map(), fileDrafts = new Map();
    let pendingNotices = false;
    let inTransaction = false;
    try {
      this.#sync('FULL');
      this.db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      const timestamp = now();
      if (conversation) {
        const liveIds = this.db.prepare("SELECT id FROM tasks WHERE origin=? AND json_extract(body,'$.status') NOT IN ('done','cancelled')")
          .all(conversation.source);
        const selected = new Set(tasks.map(task => task.id));
        if (liveIds.length !== selected.size || liveIds.some(({ id }) => !selected.has(id)))
          throw Error('接管期间原会话的任务发生了变化，请重新查看之前派出的任务。');
        this.db.prepare('DELETE FROM adoption_choices WHERE target=?').run(newOrigin);
        this.db.prepare(
          'INSERT INTO conversation_adoptions(target,source,title,task_ids,history_ids,history_owners,workspace) VALUES(?,?,?,?,?,?,?)'
        ).run(newOrigin, conversation.source, conversation.title, JSON.stringify(tasks.map(task => task.id)),
          JSON.stringify(conversation.historyIds), JSON.stringify(conversation.historyOwners ?? {}), conversation.workspace ?? '');
      }
      const updateNotice = this.db.prepare(
        'UPDATE notices SET origin=?, delivered=0, attempts=0, retry_at=0 WHERE task_id=? AND id=? AND status=?'
      );
      for (const task of tasks) {
        snapshots.push([task, {
          origin: task.origin, originalOrigin: task.originalOrigin, adoptedAt: task.adoptedAt,
          requestKey: task.requestKey, originalRequestKey: task.originalRequestKey,
          delegateOrigin: task.delegateOrigin, awaitingDelegate: task.awaitingDelegate,
          replyRoute: task.replyRoute, delegateReplyRoute: task.delegateReplyRoute,
          reviewedRunKey: task.reviewedRunKey, reviewedNoticeId: task.reviewedNoticeId,
          delivery: task.delivery, deliveryError: task.deliveryError,
          updated: task.updated, events: task.events,
          ...Object.fromEntries(handoffFields.map(key => [key, task[key]])),
        }]);
        const fromOrigin = task.origin;
        task.originalOrigin ??= fromOrigin;
        task.originalRequestKey ??= task.requestKey;
        task.origin = newOrigin;
        // An authorized change of conversation also changes the Antigravity backend used for its results.
        task.replyRoute = replyRoute;
        delete task.delegateReplyRoute;
        task.adoptedAt = timestamp;
        task.updated = timestamp;
        if (usedKeys.has(task.requestKey)) {
          let candidate = `${task.requestKey}#${task.id.slice(0, 8)}`;
          while (usedKeys.has(candidate)) candidate += '-a';
          task.requestKey = candidate;
        }
        usedKeys.add(task.requestKey);
        if (task.delegateOrigin || task.awaitingDelegate) {
          task.delegateOrigin = null;
          task.awaitingDelegate = false;
        }
        if (task.kind === 'discussion' && task.status === 'review') delete task.reviewedRunKey;
        delete task.reviewedNoticeId;
        const waitingForUser = task.status === 'review' && task.handoffState === 'waiting_user';
        clearHandoff(task);
        if (waitingForUser) task.handoffState = 'waiting_user';
        task.events = task.events ? [...task.events] : this.#readHistory(task).events;
        this.log(task, 'adopted', `已由对话 ${newOrigin} 从原对话 ${fromOrigin} 接管`);
        if (task.noticeId && updateNotice.run(newOrigin, task.id, task.noticeId, task.status).changes > 0) {
          pendingNotices = true;
          task.delivery = 'pending';
          task.deliveryError = '';
        }
        const draft = this.#writeSnapshot(task);
        diffSources.set(task.id, this.#writeDiff(draft));
        if (this.fileLists.prepare(draft, task)) fileDrafts.set(task, draft);
        this.#writeCheckpoint(draft, task);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      if (inTransaction) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve the write error. */ } }
      for (const [task, previous] of snapshots) {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete task[key];
          else task[key] = value;
        }
      }
      throw error;
    }
    if (!tasks.length) return [];
    for (const task of tasks) {
      this.#cancelPreview(task.id);
      const files = fileDrafts.get(task);
      if (files) {
        for (const key of ['changedFiles','filesKey','changedFilesTotal','fileTotals']) {
          if (Object.hasOwn(files,key)) task[key] = files[key];
          else delete task[key];
        }
        this.fileLists.remember(task);
      }
      this.#publishDiff(task, diffSources.get(task.id));
      this.#compactHistory(task);
      this.#indexChange(task, false);
      this.#rememberCommit(task);
    }
    this.#storageRecovered(tasks);
    this.sequence++;
    this.changes.emit('change');
    for (const task of tasks) this.changes.emit('task:' + task.id);
    if (pendingNotices) this.changes.emit('notice');
    return tasks;
  }

  preview(task) {
    this.#previewOffsets.delete(task);
    this.#queuePreview(task);
  }

  appendCommandOutput(task, command, delta) {
    command.output = tail(command.output + delta);
    this.#queuePreview(task);
  }

  #queuePreview(task) {
    // Batch streaming stdout. Command completion, ownership and notices still commit immediately.
    this.#invalidateView(task);
    if (this.previewTimers.has(task.id)) return;
    this.#schedulePreview(task, 0);
  }

  #schedulePreview(task, attempt) {
    // After the last retry, only a new output event or an authoritative write will attempt to save again.
    const delay = this.#previewFailures.has(task.id) && attempt === 0 ? previewFlushDelays.at(-1) : previewFlushDelays[attempt];
    let batch = this.#previewBatches.get(delay);
    if (!batch) {
      batch = { delay, jobs:new Map(), timer:setTimeout(() => this.#flushPreviews(batch), delay) };
      this.#previewBatches.set(delay, batch);
    }
    batch.jobs.set(task.id, { task, attempt });
    this.previewTimers.set(task.id, batch);
  }

  #cancelPreview(id) {
    const batch = this.previewTimers.get(id);
    if (!batch) return;
    this.previewTimers.delete(id);
    batch.jobs.delete(id);
    if (!batch.jobs.size) {
      clearTimeout(batch.timer);
      this.#previewBatches.delete(batch.delay);
    }
  }

  #canStream(task) {
    const committed = this.#persisted.get(task);
    return task.status === 'running' && committed?.status === task.status &&
      committed.noticeId === task.noticeId && committed.delivery === task.delivery && committed.lease === task.lease &&
      committed.origin === task.origin && committed.delegateOrigin === task.delegateOrigin && committed.requestKey === task.requestKey;
  }

  #flushPreviews(batch) {
    this.#previewBatches.delete(batch.delay);
    const streaming = [], authoritative = [];
    for (const job of batch.jobs.values()) {
      const { task, attempt } = job, current = this.tasks.get(task.id);
      this.previewTimers.delete(task.id);
      if (current && current !== task) continue;
      if (this.#canStream(task)) streaming.push(job);
      else if (!attempt) authoritative.push(job);
    }
    if (streaming.length > 1) {
      try { this.#commitTasks(streaming, true); }
      // A rejected row must not keep unrelated previews from reaching SQLite.
      catch { for (const job of streaming) this.#flushPreview(job); }
    } else if (streaming.length) this.#flushPreview(streaming[0]);
    for (const job of authoritative) this.#flushPreview(job);
  }

  #flushPreview({ task, attempt }) {
    const current = this.tasks.get(task.id);
    if (current && current !== task) return;
    const streaming = this.#canStream(task);
    if (attempt && !streaming) return;
    try { this.#persist(task, false, null, null, streaming); }
    catch (error) {
      if (!this.#previewFailures.has(task.id)) {
        const issue = { degraded:true, operation:'preview', taskId:task.id, since:now(), message:clip(error.message, 450) };
        this.#previewFailures.set(task.id, issue);
        this.changes.emit('storage', issue);
      }
      if (streaming && attempt + 1 < previewFlushDelays.length && !this.previewTimers.has(task.id))
        this.#schedulePreview(task, attempt + 1);
    }
  }

  #storageRecovered(tasks) {
    if (!this.#previewFailures.size) return;
    for (const task of tasks) this.#previewFailures.delete(task.id);
    if (!this.#previewFailures.size) this.changes.emit('storage', { degraded:false });
  }

  log(task, kind, text) {
    if (!text) return;
    this.#previewOffsets.delete(task);
    if (!task.events && this.#history.has(this.tasks.get(task.id))) task.events = this.#readHistory(task).events;
    (task.events ??= []).push({ time: now(), kind, text: clip(text) });
    if (task.events.length > 36) task.events.shift();
  }

  modelBucket(task, model = task.model || 'unknown') {
    task.modelUsage ??= taskModels(task);
    return task.modelUsage[model] ??= modelTotals();
  }

  recordUsage(task, { turnId, tokenUsage }, { replay = false, first = false, resumed = false } = {}) {
    const previous = task.threadUsage;
    const total = tokenBreakdown(tokenUsage.total);
    const last = tokenUsage.last;
    const contextTokens = last == null ? null : last.totalTokens ?? ((last.inputTokens ?? 0) + (last.outputTokens ?? 0));
    if (replay) {
      if (previous && total.totalTokens < previous.total.totalTokens) return false;
      const model = previous?.model ?? task.model;
      task.threadUsage = { turnId, total, model };
      if (contextTokens != null) {
        const bucket = this.modelBucket(task, model);
        task.contextTokens ??= contextTokens;
        bucket.contextTokens ??= contextTokens;
      }
      return true;
    }
    // `total` is a thread snapshot and `last` is a single sampling increment. Older servers
    // may restart their counters on attachment. Detect that at the first update of a new turn.
    let baseline = previous?.total;
    if (first && previous?.turnId !== turnId) {
      const increment = last && tokenBreakdown({ ...last, totalTokens: contextTokens });
      if (baseline && (total.totalTokens < baseline.totalTokens ||
          (baseline.totalTokens > 0 && increment?.totalTokens === total.totalTokens))) baseline = undefined;
      else if (!baseline && resumed && increment)
        baseline = Object.fromEntries(tokenFields.map(key => [key, total[key] - increment[key]]));
    }
    if (baseline && total.totalTokens < baseline.totalTokens) return false;
    const delta = Object.fromEntries(tokenFields.map(key => [key, Math.max(0, total[key] - (baseline?.[key] ?? 0))]));
    task.threadUsage = { turnId, model: task.model,
      total: Object.fromEntries(tokenFields.map(key => [key, Math.max(total[key], baseline?.[key] ?? 0)])) };
    const usage = task.usage ??= emptyUsage();
    const bucket = this.modelBucket(task);
    const model = bucket.usage;
    addTokens(usage, delta);
    if (model !== usage) addTokens(model, delta);
    usage.modelContextWindow = model.modelContextWindow = tokenUsage.modelContextWindow ?? null;
    task.contextTokens = bucket.contextTokens = contextTokens;
    return true;
  }

  wait(revision, signal) {
    if (revision !== this.revision || signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.changes.off('change', finish);
        this.changes.off('storage', finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, 20000);
      this.changes.once('change', finish);
      this.changes.once('storage', finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  waitTask(id, signal, progress = false) {
    if (signal.aborted) return Promise.resolve();
    const event = (progress ? 'progress:' : 'task:') + id;
    return new Promise(resolve => {
      const finish = () => {
        this.changes.off(event, finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      this.changes.once(event, finish);
      signal.addEventListener('abort', finish, { once:true });
    });
  }

  pendingUpstreams(task) {
    return (task.dependsOn || []).flatMap(id => {
      const upstream = this.tasks.get(id);
      // Previously admitted dependencies remain valid when either endpoint is explicitly adopted.
      if (!upstream || (upstream.origin !== task.origin && !upstream.originalOrigin && !task.originalOrigin))
        return [{ id, label: id, status: 'missing' }];
      if (upstream.status === 'done') return [];
      return [upstream.origin === task.origin ? reference(upstream) : { id, label: id, status: upstream.status }];
    });
  }

  writeOwners(candidates = this.schedulingTasks()) {
    return candidates.filter(reservesWritePath);
  }

  schedulingTasks() {
    return [...this.#scheduling].sort((a, b) => this.#indexed.get(a).position - this.#indexed.get(b).position);
  }

  writeBlockers(task, owners) {
    if (task.mode !== 'write' || task.worktree) return [];
    return (owners ?? this.writeOwners()).filter(other => !other.worktree && other.id !== task.id &&
      (other.host ?? null) === (task.host ?? null) && (inside(task.cwd, other.cwd) || inside(other.cwd, task.cwd)));
  }

  queueSnapshot() {
    const owners = [], running = [];
    for (const task of this.schedulingTasks()) {
      if (reservesWritePath(task)) owners.push(task);
      if (active.has(task.status)) running.push(task);
    }
    const concurrency = running.length >= this.maxConcurrent ? { kind: 'concurrency', blockers: running.map(reference) } : null;
    return { owners, concurrency };
  }

  waitInfo(task, snapshot) {
    if (task.status !== 'queued') return null;
    const upstreams = this.pendingUpstreams(task);
    if (upstreams.length) {
      const kind = upstreams.some(t => t.status === 'cancelled') ? 'upstream_cancelled'
        : upstreams.some(t => blocked.has(t.status) || t.status === 'missing') ? 'upstream_blocked' : 'upstream';
      return { kind, blockers: upstreams };
    }
    snapshot ??= this.queueSnapshot();
    const scoped = !!task.entry || process.env.CODEX_RELAY_TERMINAL === '1';
    const visible = ({id}) => !scoped || this.tasks.get(id)?.origin === task.origin;
    const conflicts = this.writeBlockers(task, snapshot.owners);
    if (conflicts.length) return { kind: 'write_lock', blockers: conflicts.filter(visible).map(t => ({ ...reference(t), cwd: t.cwd, ...(t.host ? { host: t.host } : {}) })) };
    if (task.targetBlocker) return { kind:'write_lock', blockers:[{ ...(!scoped || visible({id:task.targetBlocker}) ? {id:task.targetBlocker} : {}), label:'目标机目录写锁', status:'held' }] };
    if (task.awaitingDelegate) return { kind: 'awaiting_delegate', blockers: [] };
    if (snapshot.concurrency) return !scoped ? snapshot.concurrency
      : { ...snapshot.concurrency, blockers:snapshot.concurrency.blockers.filter(visible) };
    return this.hub?.waiting ? { kind:'concurrency', scope:'global', limit:globalLimit, blockers:[] } : null;
  }

  #summary(task, snapshot) {
    const { id, title, cwd, mode, model, effort, status, current, updated, delivery, created } = task;
    return { id, title, cwd, mode, model, effort, difficulty:task.difficulty || null,
      host: task.host ?? null, executionCwd: task.executionCwd || cwd, sessionName: task.sessionName ?? null,
      ...(task.channel && task.channelOwner === task.origin ? { channel:task.channel } : {}),
      ...(task.entry ? { entry:task.entry } : {}),
      ...(process.env.CODEX_RELAY_TERMINAL === '1' ? { requestKey:task.requestKey, noticeId:task.noticeId } : {}),
      ...(task.notifyGroup ? { notifyGroup: task.notifyGroup } : {}),
      ...(task.template ? { template: task.template } : {}),
      ...sessionPermission({ mode }, task),
      kind: task.kind || 'execution', ...(task.goalMode ? { goalMode:true } : {}),
      status, current: clip(current, 400), updated, created, delivery,
      ...(task.handoffState ? { handoffState: task.handoffState, handoffReminderAt: task.handoffReminderAt ?? null,
        handoffStartedAt: task.handoffStartedAt ?? null, handoffError: task.handoffError ?? '',
        ...(task.handoffNoticeId ? { handoffSession:task.handoffSession, handoffNoticeId:task.handoffNoticeId,
          handoffProgressAt:task.handoffProgressAt, handoffDeadlineAt:task.handoffDeadlineAt ?? null } : {}) } : {}),
      delegateOrigin: task.delegateOrigin || null, awaitingDelegate: !!task.awaitingDelegate, hasHandoff: !!task.handoff?.note,
      graphId: task.graphId ?? null, graphTitle: task.graphTitle ?? null, nodeLabel: task.nodeLabel ?? null,
      dependsOn: task.dependsOn || [], waitInfo: this.waitInfo(task, snapshot), holdsWriteLock: holdsWriteLock(task),
      worktree: !!task.worktree, repoRoot: task.repoRoot ?? null, worktreePath: task.worktreePath ?? null,
      worktreeBranch: task.worktreeBranch ?? null, worktreeSubdir: task.worktreeSubdir ?? null, baseCommit: task.baseCommit ?? null,
      ...(task.worktree ? { worktreeTarget:task.worktreeTarget, deliveryTree:task.deliveryTree, worktreeArchive:task.worktreeArchive,
        worktreeAcceptance:task.worktreeAcceptance ? { id:task.worktreeAcceptance.id, status:task.worktreeAcceptance.status,
          commit:task.worktreeAcceptance.commit } : null } : {}),
      mergeStatus: task.mergeStatus ?? null, mergeError: task.mergeError ?? null, conflicts: task.conflicts ?? [],
      worktreeCleanedAt: task.worktreeCleanedAt ?? null, worktreeCleanupError: task.worktreeCleanupError ?? null,
      usage: task.usage ?? emptyUsage(), contextTokens: task.contextTokens ?? null, modelUsage: taskModels(task),
      changedFilesCount: task.changedFilesTotal ?? task.changedFiles?.length ?? 0 };
  }

  #entry(task) {
    let entry = this.#derived.get(task);
    if (!entry) {
      entry = { pages: new Map() };
      this.#derived.set(task, entry);
    }
    return entry;
  }

  #invalidateView(task) {
    this.#archivedSummaries.delete(task);
    const entry = this.#derived.get(task);
    if (entry) entry.summary = entry.detail = undefined;
    if (this.#historyView?.task === task) this.#historyView = undefined;
  }

  #indexChange(task, message) {
    const previous = this.#indexed.get(task);
    const archived = terminal.has(task.status), wasArchived = terminal.has(previous?.status);
    const archiveChanged = archived || wasArchived;
    const parents = task.dependsOn ?? [];
    const oldParents = previous?.parents ?? [];
    const parentsChanged = oldParents.length !== parents.length || parents.some((id, i) => id !== oldParents[i]);
    if (parentsChanged) {
      for (const id of oldParents) removeIndexedTask(this.#dependents, id, task);
      for (const id of parents) addIndexedTask(this.#dependents, id, task);
    }
    const originalOrigin = task.originalOrigin ?? task.origin;
    const originalKey = task.originalRequestKey ?? task.requestKey;
    const movedReceipt = originalOrigin !== task.origin || originalKey !== task.requestKey ?
      JSON.stringify([originalOrigin, originalKey]) : undefined;
    if (movedReceipt !== previous?.movedReceipt) {
      removeIndexedTask(this.#movedReceipts, previous?.movedReceipt, task);
      if (movedReceipt !== undefined) addIndexedTask(this.#movedReceipts, movedReceipt, task);
    }
    if (task.origin !== previous?.origin || task.delegateOrigin !== previous?.delegateOrigin) {
      removeIndexedTask(this.#conversations, previous?.origin, task);
      removeIndexedTask(this.#conversations, previous?.delegateOrigin, task);
      addIndexedTask(this.#conversations, task.origin, task);
      if (task.delegateOrigin && task.delegateOrigin !== task.origin)
        addIndexedTask(this.#conversations, task.delegateOrigin, task);
    }
    if (task.status === 'queued' || active.has(task.status) || reservesWritePath(task) || task.targetReleasePending)
      this.#scheduling.add(task);
    else this.#scheduling.delete(task);
    if (archived) this.#openTasks.delete(task);
    else this.#openTasks.add(task);
    const next = { topology:archived ? undefined : topologyKey(task), stats:archived ? undefined : statsKey(task),
      updated:task.updated, status:task.status, created:task.created,
      day:previous?.created === task.created ? previous?.day : undefined,
      movedReceipt, origin:task.origin, delegateOrigin:task.delegateOrigin, parents:parentsChanged ? [...parents] : oldParents,
      position:previous?.position ?? this.#nextPosition++ };
    this.#indexed.set(task, next);
    this.#invalidateView(task);
    const entry = this.#derived.get(task);
    if (entry) {
      entry.search = undefined;
      if (message) entry.pages.clear();
    }
    if ((!archived || !wasArchived) && (previous?.updated !== next.updated || previous?.status !== next.status))
      this.#ordered = undefined;
    if (archiveChanged) this.#archived = undefined;
    const statsChanged = archiveChanged || previous?.stats !== next.stats;
    if (statsChanged) this.#global = undefined;
    if (archiveChanged || previous?.topology !== next.topology) this.#topology = undefined;
    else if (this.#topology) {
      for (const graph of this.#topology.graphsByTask.get(task.id) ?? []) {
        graph.view = undefined;
        if (statsChanged) graph.stats = undefined;
        this.#topology.graphViews = undefined;
      }
    }
  }

  #day(task) {
    const entry = this.#indexed.get(task);
    if (entry.day === undefined || entry.created !== task.created) {
      entry.created = task.created;
      entry.day = taskDay(task.created);
    }
    return entry.day;
  }

  #boardSummary(task, snapshot) {
    if (terminal.has(task.status)) {
      let summary = this.#archivedSummaries.get(task);
      if (!summary) {
        if (this.#archivedSummaries.size >= archivedSummaryLimit)
          this.#archivedSummaries.delete(this.#archivedSummaries.keys().next().value);
        summary = Object.freeze(this.#summary(task, snapshot));
        this.#archivedSummaries.set(task, summary);
      }
      return summary;
    }
    const entry = this.#entry(task);
    const queue = task.status === 'queued' ? snapshot : null;
    if (!entry.summary || entry.queue !== queue) {
      entry.queue = queue;
      entry.summary = Object.freeze(this.#summary(task, snapshot));
    }
    return entry.summary;
  }

  view(task, detail = false, options = {}, snapshot) {
    const summary = this.#summary(task, snapshot);
    if (!detail) return summary;
    const { discussionLimit = defaultDiscussionLimit, discussionOffset = 0 } = options;
    let include = options.include;
    if (include && (options.discussionLimit !== undefined || options.discussionOffset !== undefined))
      include = [...include, 'discussion'];
    return this.#detail(task, summary, discussionLimit, discussionOffset, this.dependents(task.id, task.origin), { include });
  }

  #discussionRows() {
    return this.#discussionPage ??= this.db.prepare(
      `SELECT ${discussionColumns} FROM discussion_messages WHERE task_id=? ORDER BY rowid DESC LIMIT ? OFFSET ?`);
  }

  #discussion(task, limit, offset, pages) {
    if (task.kind !== 'discussion') return { discussion: [], discussionTotal: 0 };
    const key = limit + '/' + offset;
    if (pages?.has(key)) return pages.get(key);
    const discussionTotal = (this.#discussionCount ??= this.db.prepare(
      'SELECT COUNT(*) AS total FROM discussion_messages WHERE task_id=?')).get(task.id).total;
    const discussion = this.#discussionRows().all(task.id, limit, offset).reverse();
    const page = { discussion, discussionTotal };
    if (pages) {
      if (pages.size === 4) pages.delete(pages.keys().next().value);
      pages.set(key, page);
    }
    return page;
  }

  replyPage(task, replyKey = task.runKey + '/reply', offset = 0) {
    if (typeof replyKey !== 'string') throw Error('请指定回复键。');
    if (replyKey.startsWith('diff:') || replyKey.startsWith('delta:')) {
      const delta = replyKey.startsWith('delta:');
      const meta = delta ? task.worktreeReviewDelta : task;
      if (!meta || replyKey !== meta.diffReplyKey) throw Error('补丁已变化，请重新检查当前任务和事件。');
      if (!offset || this.#lastReply?.id !== task.id || this.#lastReply.replyKey !== replyKey) {
        const body = delta ? meta.diff : this.readDiff(task);
        if (!body || body.length !== meta.diffLength || replyKey !== (delta ? 'delta:' : 'diff:') +
            createHash('sha256').update(body, 'utf16le').digest('hex')) throw Error('补丁原文不可用，请核对执行目录。');
        this.#lastReply = {id:task.id,replyKey,body};
      }
      return { id:task.id, replyKey, ...textPage(this.#lastReply.body, offset) };
    }
    if (!replyKey.endsWith('/reply')) throw Error('请选择任务回复。');
    if (task.kind !== 'discussion' || replyKey === task.runKey + '/reply' && this.readResult(task)?.disagreement === undefined) {
      const row = this.db.prepare('SELECT body FROM task_outputs WHERE task_id=? AND reply_key=?').get(task.id, replyKey);
      const body = row && typeof row.body !== 'string' ? Buffer.from(row.body).toString('utf16le') :
        row?.body ?? (replyKey === task.runKey + '/reply' ? replyText(this.readResult(task)) : '');
      if (!body) throw Error('未找到这轮执行回复。');
      return { id:task.id, replyKey, replyFile:offset ? undefined : (task.kind === 'discussion' ? this.replies : this.outputs).file(task.id, replyKey, body), ...textPage(body, offset) };
    }
    // A sequential reader should not reload the entire message from disk for every page.
    if (!offset || this.#lastReply?.id !== task.id || this.#lastReply.replyKey !== replyKey) {
      const row = this.#discussionMessage(task.id, replyKey);
      if (row?.actor !== 'astra') throw Error('未找到这轮讨论回复。');
      const replyFile = this.replies.file(task.id, replyKey, row.body);
      this.#lastReply = { id:task.id, replyKey, replyFile, body:row.body };
    }
    const { body, replyFile } = this.#lastReply;
    return { id:task.id, replyKey, replyFile, ...textPage(body, offset) };
  }

  #discussionMessage(id, key) {
    return (this.#discussionByKey ??= this.db.prepare(
      `SELECT ${discussionColumns} FROM discussion_messages WHERE task_id=? AND message_key=?`
    )).get(id, key);
  }

  #discussionConclusion(task, history) {
    if (task.status !== 'done') return null;
    // A reopened discussion keeps the previous run's conclusion in its transcript.
    const row = task.runKey ? this.#discussionMessage(task.id, task.runKey + '/conclusion') : this.#discussionRows().get(task.id, 1, 0);
    if (row?.messageKey.endsWith('/conclusion') && row.body.trim()) return row;
    const details = history ?? (this.#history.has(task) ? this.#readHistory(task) : task);
    return acceptedDiscussionConclusion(task, details.events);
  }

  #deliveryResult(task, result) {
    if (task.kind === 'discussion') return this.replies.result(task, result);
    const reply = this.outputs.result(task, result);
    if (result && !task.fullResult && (result.summary?.length === 4000 || result.evidence?.length === 4000 ||
        result.next?.length === 2400 || result.disagreement?.length === 3000))
      return { ...reply, legacyWarning:'旧版回执可能已裁剪，当前存档仅含当时保留的内容。验收前请核对执行机原会话。' };
    return reply;
  }

  #detail(task, summary, limit, discussionOffset, downstreams, { pages, include, primaryPatch = true } = {}) {
    const full = include === undefined || include.includes('full');
    const wants = section => full || include.includes(section);
    let transcript;
    if (wants('discussion')) {
      const { discussion, discussionTotal } = this.#discussion(task,
        Math.min(maxDiscussionLimit, Math.max(1, limit)), discussionOffset, pages);
      transcript = { discussion, discussionTotal, discussionOffset,
        discussionTruncated:discussionOffset + discussion.length < discussionTotal };
    }
    const patch = wants('diff');
    const delta = task.worktreeReviewDelta;
    const archived = this.#history.has(task);
    const history = archived && wants('activity') ? this.#readHistory(task) : null;
    const details = history ?? task;
    const activity = wants('activity') ? { command:details.command, commands:details.commands, events:details.events } :
      { command:archived ? this.#history.get(task) : task.command ? { ...task.command, output:undefined } : null };
    const upstreams = summary.dependsOn.map(id => this.tasks.get(id)).filter(t => t?.origin === task.origin).map(reference);
    return { ...summary, ...(delta ? { worktreeReviewDelta:patch ? delta : { ...delta, diff:undefined } } : {}),
      ...(wants('goal') || task.originalOrigin || task.delegateOrigin ? { goal:history ? history.goal : this.readGoal(task) } : {}),
      threadId: task.threadId, upstreams, downstreams: downstreams.map(reference),
      ...(task.template ? { acceptanceCriteria: task.acceptanceCriteria } : {}),
      ...(task.originalOrigin ? { originalOrigin: task.originalOrigin, adoptedAt: task.adoptedAt } : {}),
      result: this.#deliveryResult(task, history ? history.result : this.readResult(task)), ...activity, noticeId: task.noticeId, ...transcript,
      ...(task.kind === 'discussion' ? { discussionConclusion:this.#discussionConclusion(task, history) } : {}),
      handoff: task.handoff || null,
      ...(task.reconciliation ? { reconciliation:task.reconciliation } : {}),
      deliveryError: task.deliveryError || '', turnId: task.turnId, turns: task.turns ?? null,
      startedAt: task.startedAt ?? null, finishedAt: task.finishedAt ?? null, durationMs: task.durationMs ?? null,
      timeouts: task.timeouts ?? {},
      ...(primaryPatch ? patch ? { diff:this.readDiff(task) } : { diffAvailable:this.hasDiff(task) } : {}),
      ...(task.diffReplyKey ? { diffReplyKey:task.diffReplyKey, diffLength:task.diffLength } : {}),
      diffTruncated: !!task.diffTruncated, changedFiles: task.changedFiles ?? [],
      ...(task.filesKey ? { filesKey:task.filesKey, changedFilesPreview:true, changedFilesTotal:task.changedFilesTotal,
        fileTotals:task.fileTotals, readFiles:'用 relay_inspect 传 id、filesKey 和 filesOffset=0，沿用键按 nextOffset 读取到 null。' } : {}) };
  }

  #boardState() {
    if (this.#boardCache?.sequence !== this.sequence) this.#boardCache = { sequence:this.sequence };
    return this.#boardCache;
  }

  #boardTopology() {
    if (this.#topology?.maxConcurrent === this.maxConcurrent) return this.#topology;
    const snapshot = this.queueSnapshot(), workspaces = new Set(), locations = new Map(), groups = new Map();
    for (const task of this.tasks.values()) {
      if (task.cwd) workspaces.add(task.cwd);
      const host = task.host ?? null, cwd = boardCwd(task);
      if (cwd) locations.set(JSON.stringify([host, cwd]), { host, cwd });
      if (!task.graphId) continue;
      const key = JSON.stringify([task.origin, task.graphId]);
      if (!groups.has(key)) groups.set(key, { origin:task.origin, graphId:task.graphId, graphTitle:null, members:[] });
      const graph = groups.get(key);
      graph.graphTitle ||= task.graphTitle || null;
      graph.members.push(task);
    }
    const workspaceLocations = [...locations.values()].sort((a, b) =>
      (a.host ?? '').localeCompare(b.host ?? '') || a.cwd.localeCompare(b.cwd));
    return this.#topology = { maxConcurrent:this.maxConcurrent, snapshot, workspaces:[...workspaces].sort(), workspaceLocations,
      groups, graphsByTask:new Map() };
  }

  graphs() {
    const topology = this.#boardTopology();
    if (topology.graphViews) return topology.graphViews;
    const { groups, snapshot, graphsByTask } = topology;
    return topology.graphViews = Array.from(groups.values(), graph => {
      if (graph.view) return graph.view;
      const { origin, graphId, graphTitle, members } = graph;
      const nodes = members.map(task => this.#boardSummary(task, snapshot));
      if (!graph.external) {
        const memberIds = new Set(nodes.map(t => t.id));
        const sources = new Set();
        for (const node of nodes) {
          for (const id of node.dependsOn) if (this.tasks.get(id)?.origin === origin) sources.add(id);
          if (node.waitInfo?.kind === 'write_lock') for (const blocker of node.waitInfo.blockers) sources.add(blocker.id);
        }
        graph.external = [...sources].filter(id => !memberIds.has(id)).map(id => this.tasks.get(id));
        for (const task of [...members, ...graph.external]) {
          if (!graphsByTask.has(task.id)) graphsByTask.set(task.id, new Set());
          graphsByTask.get(task.id).add(graph);
        }
      }
      if (!graph.stats) {
        graph.stats = taskStats();
        for (const task of members) addTaskStats(graph.stats, task);
      }
      return graph.view = { origin, graphId, graphTitle, nodes, stats:graph.stats,
        externalNodes:graph.external.map(task => this.#boardSummary(task, snapshot)) };
    });
  }

  #boardTotals(tasks, base) {
    const stats = base ? structuredClone(base.stats) : taskStats();
    const days = new Map(base?.timeline.map(day => [day.date, { ...day, usage:{ ...day.usage } }]));
    for (const task of tasks) {
      addTaskStats(stats, task);
      addDailyStats(days, this.#day(task), task);
    }
    return { stats, timeline:recentDays(days) };
  }

  #boardArchive() {
    if (this.#archived) return this.#archived;
    const tasks = [...this.tasks.values()].filter(task => terminal.has(task.status));
    const totals = this.#boardTotals(tasks);
    return this.#archived = { tasks:tasks.sort(taskOrder), totals };
  }

  #diffKey(task, read) {
    if (!this.hasDiff(task)) return undefined;
    const preview = task.diff;
    const previous = this.#diffs.get(task);
    if (previous && previous.preview === preview && previous.turnId === task.diffTurnId) return previous.key;
    const diff = read();
    const key = createHash('sha256').update(JSON.stringify([task.id, task.diffTurnId, diff.length]))
      .update(diff, 'utf16le').digest('base64url');
    this.#diffs.set(task, { key, preview, turnId:task.diffTurnId });
    return key;
  }

  board({ selected, limit = 40, offset = 0, discussionLimit = defaultDiscussionLimit, discussionOffset = 0,
    filter = 'all', query = '', workspace, workspaceHost, includeGraphs = true, summaryOnly = false, autoSelect = false,
    knownRevision, templatesVersion, knownDiffKey, includeDiff = true, filesOffset, filesKey } = {}) {
    const total = this.tasks.size;
    const issue = this.#previewFailures.values().next().value;
    const storage = issue ? { storage:{ ...issue, affectedTasks:this.#previewFailures.size } } : {};
    if (summaryOnly) return { total, ...storage };

    const incremental = autoSelect || knownRevision !== undefined || templatesVersion !== undefined || knownDiffKey !== undefined;
    const { templatesVersion:version, templates, templateError } = templateSnapshot();
    const metadata = { revision:this.revision, total, offset, ...storage };
    if (!incremental || version !== templatesVersion) {
      metadata.templates = templates.map(entry => ({ ...entry }));
      if (templateError) metadata.templateError = templateError;
      if (incremental) metadata.templatesVersion = version;
    }

    const topology = this.#boardTopology();
    const { snapshot } = topology;
    const scopedHost = workspaceHost !== undefined;
    const localRoot = workspace && (workspaceHost == null) ? localWorkspace(workspace) : workspace;
    const inWorkspace = task => {
      if (scopedHost && (task.host ?? null) !== workspaceHost) return false;
      if (!workspace) return true;
      const root = task.host ? workspace : localRoot;
      const cwd = scopedHost ? boardCwd(task) : task.cwd;
      return !!cwd && inside(root, cwd);
    };
    let task = this.tasks.get(selected);
    const detail = () => {
      if (!task || (scopedHost && !inWorkspace(task))) return null;
      let entry;
      if (this.#history.has(task)) {
        // Opening older tasks must not accumulate their full transcripts in the board cache.
        if (this.#historyView?.task !== task) this.#historyView = { task, pages:new Map() };
        entry = this.#historyView;
      } else entry = this.#entry(task);
      let cached = entry.detail;
      if (cached?.snapshot !== snapshot || cached.limit !== discussionLimit || cached.offset !== discussionOffset) {
        const view = this.#detail(task, this.#boardSummary(task, snapshot), discussionLimit, discussionOffset,
          this.dependents(task.id, task.origin), { pages:entry.pages, primaryPatch:false });
        cached = entry.detail = { snapshot, limit:discussionLimit, offset:discussionOffset,
          view:Object.freeze({ ...view, diff:'' }) };
      }
      const hasDiff = this.hasDiff(task);
      if (!incremental && !hasDiff && !task.filesKey) return cached.view;
      const deferred = includeDiff === false && hasDiff && cached.view.changedFilesCount > 0;
      const view = { ...cached.view };
      if (task.filesKey && (includeDiff || filesOffset !== undefined)) {
        const offset = filesKey === task.filesKey ? filesOffset ?? 0 : 0;
        const page = this.fileLists.read(task, task.filesKey, offset, true);
        Object.assign(view, { changedFiles:page.changedFiles, filesOffset:offset,
          filesPreviousOffset:page.previousOffset, filesNextOffset:page.nextOffset });
      }
      if (incremental) view.detailVersion = `${this.revision}:${discussionLimit}:${discussionOffset}`;
      if (incremental && view.filesKey) view.detailVersion += ':' + (view.filesOffset ?? 'preview');
      let diff;
      const key = incremental ? this.#diffKey(task, () => diff ??= this.readDiff(task)) : undefined;
      if (key) view.diffKey = key;
      if (deferred) {
        delete view.diff;
        view.diffDeferred = true;
      } else if (key && key === knownDiffKey) {
        delete view.diff;
        view.diffUnchanged = true;
      } else view.diff = diff ?? this.readDiff(task);
      return view;
    };
    // knownRevision describes the client's view for these same listing parameters.
    if (!autoSelect && knownRevision === this.revision) return { ...metadata, selected:detail() };

    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const archived = this.#boardArchive();
    const global = this.#global ??= this.#boardTotals(this.#openTasks, archived.totals);
    const filtered = filter !== 'all' || !!workspace || scopedHost || words.length > 0;
    const ordered = this.#ordered ??= [...this.#openTasks].sort((a, b) =>
      taskOrder(a, b) || this.#indexed.get(a).position - this.#indexed.get(b).position);
    let open = ordered, finished = archived.tasks, totals = global;
    if (filtered) {
      const cache = this.#boardState();
      const key = JSON.stringify({ filter, workspace, localRoot, workspaceHost, words });
      if (cache.list?.key !== key) {
        const matches = task => {
          if (!matchesStatus(task.status, filter) || !inWorkspace(task)) return false;
          if (!words.length) return true;
          const entry = this.#entry(task);
          const text = entry.search ??= searchText(task);
          return words.every(word => text.includes(word));
        };
        if (archived.list?.key !== key) {
          const finished = archived.tasks.filter(matches);
          archived.list = { key, finished, totals:this.#boardTotals(finished) };
        }
        const open = ordered.filter(matches);
        cache.list = { key, open, finished:archived.list.finished, totals:this.#boardTotals(open, archived.list.totals) };
      }
      ({ open, finished, totals } = cache.list);
    }
    const stats = { global:global.stats, filtered:totals.stats,
      timeline:{ global:global.timeline, filtered:totals.timeline } };
    const end = offset + limit, page = open.slice(offset, end);
    if (end > open.length) page.push(...finished.slice(Math.max(0, offset - open.length), end - open.length));
    const tasks = page.map(t => this.#boardSummary(t, snapshot));
    if (autoSelect && selected == null && tasks.length) task = this.tasks.get(orderTasks(tasks)[0].id);
    return { ...metadata, filteredTotal:open.length + finished.length, workspaces:topology.workspaces, workspaceLocations:topology.workspaceLocations,
      hasGraphs:topology.groups.size > 0, stats, tasks, graphs:includeGraphs ? this.graphs() : [], selected:detail() };
  }
}
