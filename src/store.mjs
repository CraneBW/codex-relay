import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { modelName, sessionPermission } from './models.mjs';
import { inside, realWorkspacePath, worktreesPath } from './paths.mjs';
import { removeWorktree } from './worktrees.mjs';
import { templateSnapshot } from './templates.mjs';
import { orderTasks } from './board-order.mjs';

export const terminal = new Set(['done', 'cancelled']);
export const active = new Set(['starting', 'running', 'stopping']);
const defaultDiscussionLimit = 8;
const maxDiscussionLimit = 100;
export const clip = (value, size = 2400) => String(value ?? '').slice(0, size);
export const tail = (value, size = 2400) => String(value ?? '').slice(-size);
export const now = () => new Date().toISOString();
export const taskLabel = task => task.nodeLabel || task.title;
export const defaultRetentionDays = 30;
const dayMs = 86400000;
// Days to keep finished tasks. 0 disables pruning; an unset or invalid value uses the default.
export function retentionDays(value = process.env.CODEX_RELAY_RETENTION_DAYS) {
  if (value === undefined || String(value).trim() === '') return defaultRetentionDays;
  const days = Number(value);
  return Number.isFinite(days) && days >= 0 ? days : defaultRetentionDays;
}
const reference = task => ({ id: task.id, label: taskLabel(task), status: task.status });
const holdsWriteLock = task => task.mode === 'write' && !task.worktree && !!task.lease;
const blocked = new Set(['blocked', 'waiting_user', 'host']);
const matchesStatus = (status, filter) => filter === 'all' ||
  (filter === 'active' && (active.has(status) || status === 'queued')) ||
  (filter === 'attention' && (blocked.has(status) || status === 'review')) ||
  (filter === 'done' && status === 'done');

function matchesQuery(task, words) {
  if (!words.length) return true;
  const { id, title, nodeLabel, graphTitle, graphId, model, effort, cwd, mode, status, template } = task;
  const { permission, sandbox, approvalPolicy } = sessionPermission({ mode }, task);
  const text = [id, title, nodeLabel, graphTitle, graphId, model, modelName(model), effort, cwd, task.host, task.sessionName, template,
    permission, sandbox, approvalPolicy, status].join(' ').toLowerCase();
  return words.every(word => text.includes(word));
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

export class Store {
  #syncMode = 'FULL';
  #persisted = new WeakMap();
  #diffs = new WeakMap();
  #boardCache;
  #upsertTask;
  #deleteNotices;
  #discussionCount;
  #discussionPage;

  constructor(dir) {
    this.db = new DatabaseSync(join(dir, 'tasks.sqlite'));
    this.worktreesDir = worktreesPath(dir);
    const concurrency = Number(process.env.CODEX_RELAY_MAX_CONCURRENT);
    this.maxConcurrent = Number.isSafeInteger(concurrency) && concurrency > 0 ? concurrency : 4;
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, origin TEXT NOT NULL, request_key TEXT NOT NULL, body TEXT NOT NULL,
        UNIQUE(origin,request_key)
      );
      CREATE TABLE IF NOT EXISTS notices (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS notices_by_task ON notices(task_id);
      CREATE INDEX IF NOT EXISTS pending_notices ON notices(delivered) WHERE delivered=0;
      CREATE TABLE IF NOT EXISTS discussion_messages (
        task_id TEXT NOT NULL, message_key TEXT NOT NULL, speaker TEXT NOT NULL, body TEXT NOT NULL, at TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'main',
        PRIMARY KEY(task_id,message_key)
      );
    `);
    if (!this.db.prepare('PRAGMA table_info(discussion_messages)').all().some(column => column.name === 'actor'))
      this.db.exec("ALTER TABLE discussion_messages ADD COLUMN actor TEXT NOT NULL DEFAULT 'main'");
    this.db.exec(`DELETE FROM notices WHERE delivered<>0 AND NOT EXISTS (
      SELECT 1 FROM tasks WHERE tasks.id=notices.task_id
        AND json_extract(tasks.body, '$.noticeId')=notices.id AND json_extract(tasks.body, '$.status')=notices.status
    )`);
    this.tasks = new Map(this.db.prepare('SELECT body FROM tasks ORDER BY rowid').all().map(row => {
      const task = JSON.parse(row.body);
      if (process.platform === 'darwin' && !task.host) {
        try { task.cwd = realWorkspacePath(task.cwd); } catch { /* The workspace may have been removed. */ }
      }
      task.commands ??= task.command ? [task.command] : [];
      if (task.commands.length) task.command = task.commands.at(-1);
      this.#rememberCommit(task);
      return [task.id, task];
    }));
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
    if (!(days > 0)) return [];
    const cutoff = at - days * dayMs;
    const referenced = new Set();
    for (const task of this.tasks.values())
      if (!terminal.has(task.status)) for (const id of task.dependsOn || []) referenced.add(id);
    return [...this.tasks.values()].filter(task => terminal.has(task.status) && !referenced.has(task.id) &&
      Date.parse(task.updated) < cutoff);
  }

  prune(days = retentionDays(), at = Date.now()) {
    const removed = this.pruneCandidates(days, at).filter(task => {
      try { removeWorktree(task); return true; }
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
      const statements = ['tasks WHERE id', 'notices WHERE task_id', 'discussion_messages WHERE task_id']
        .map(target => this.db.prepare('DELETE FROM ' + target + '=?'));
      for (const task of removed) for (const statement of statements) statement.run(task.id);
      this.db.exec('COMMIT');
    } catch (error) {
      if (inTransaction) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve the delete error. */ } }
      throw error;
    }
    for (const task of removed) {
      clearTimeout(this.previewTimers.get(task.id));
      this.previewTimers.delete(task.id);
      this.tasks.delete(task.id);
    }
    this.sequence++;
    this.changes.emit('change');
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    return removed.length;
  }

  close() {
    for (const timer of this.previewTimers.values()) clearTimeout(timer);
    this.previewTimers.clear();
    this.db.close();
  }

  persist(task, notice = false, message = null, noticeState = null) {
    this.#persist(task, notice, message, noticeState, false);
  }

  #sync(mode) {
    if (this.#syncMode === mode) return;
    this.db.exec('PRAGMA synchronous=' + mode);
    this.#syncMode = mode;
  }

  #rememberCommit(task) {
    this.#persisted.set(task, { status:task.status, noticeId:task.noticeId, delivery:task.delivery, lease:task.lease });
  }

  #persist(task, notice, message, noticeState, streaming) {
    const snapshot = ['updated', 'noticeId', 'delivery'].map(key => [key, Object.getOwnPropertyDescriptor(task, key)]);
    let inTransaction = false;
    try {
      this.#sync(streaming ? 'NORMAL' : 'FULL');
      this.db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      task.updated = now();
      if (notice) {
        task.noticeId = randomUUID();
        task.delivery = 'pending';
        this.db.prepare('INSERT INTO notices(id, task_id, origin, status) VALUES(?,?,?,?)')
          .run(task.noticeId, task.id, task.origin, task.status);
      }
      if (noticeState) this.db.prepare('UPDATE notices SET delivered=?,attempts=?,retry_at=? WHERE id=?')
        .run(noticeState.delivered, noticeState.attempts, noticeState.retryAt, task.noticeId);
      if (message) this.db.prepare(`INSERT INTO discussion_messages(task_id,message_key,speaker,body,at,actor) VALUES(?,?,?,?,?,?)
        ON CONFLICT(task_id,message_key) DO UPDATE SET body=excluded.body WHERE ?`)
        .run(task.id, message.key, message.speaker, clip(message.text, 16000), task.updated,
          message.actor ?? (message.speaker === 'Astra Max' ? 'astra' : 'main'), Number(!!message.amend));
      (this.#upsertTask ??= this.db.prepare('INSERT INTO tasks VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body'))
        .run(task.id, task.origin, task.requestKey, JSON.stringify(task));
      if (!streaming) {
        (this.#deleteNotices ??= this.db.prepare('DELETE FROM notices WHERE task_id=? AND delivered<>0 AND (id IS NOT ? OR status<>?)'))
          .run(task.id, task.noticeId ?? null, task.status);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      if (inTransaction) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve the write error. */ } }
      for (const [key, descriptor] of snapshot) {
        if (descriptor) Object.defineProperty(task, key, descriptor);
        else delete task[key];
      }
      throw error;
    }
    clearTimeout(this.previewTimers.get(task.id));
    this.previewTimers.delete(task.id);
    this.tasks.set(task.id, task);
    if (!streaming) this.#rememberCommit(task);
    this.sequence++;
    this.changes.emit('change');
    if (notice) this.changes.emit('notice');
  }

  preview(task) {
    // Batch streaming stdout. Command completion, ownership and notices still commit immediately.
    if (this.previewTimers.has(task.id)) return;
    this.previewTimers.set(task.id, setTimeout(() => {
      this.previewTimers.delete(task.id);
      const committed = this.#persisted.get(task);
      const streaming = task.status === 'running' && committed?.status === task.status &&
        committed.noticeId === task.noticeId && committed.delivery === task.delivery && committed.lease === task.lease;
      this.#persist(task, false, null, null, streaming);
    }, 250));
  }

  log(task, kind, text) {
    if (!text) return;
    task.events.push({ time: now(), kind, text: clip(text) });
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
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, 20000);
      this.changes.once('change', finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  pendingUpstreams(task) {
    return (task.dependsOn || []).flatMap(id => {
      const upstream = this.tasks.get(id);
      if (!upstream || upstream.origin !== task.origin) return [{ id, label: id, status: 'missing' }];
      return upstream.status === 'done' ? [] : [reference(upstream)];
    });
  }

  writeOwners() {
    return [...this.tasks.values()].filter(holdsWriteLock);
  }

  writeBlockers(task, owners) {
    if (task.mode !== 'write' || task.worktree) return [];
    return (owners ?? this.writeOwners()).filter(other => !other.worktree && other.id !== task.id &&
      (other.host ?? null) === (task.host ?? null) && (task.host || inside(task.cwd, other.cwd) || inside(other.cwd, task.cwd)));
  }

  queueSnapshot() {
    const owners = [], running = [];
    for (const task of this.tasks.values()) {
      if (holdsWriteLock(task)) owners.push(task);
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
    const conflicts = this.writeBlockers(task, snapshot.owners);
    if (conflicts.length) return { kind: 'write_lock', blockers: conflicts.map(t => ({ ...reference(t), cwd: t.cwd, ...(t.host ? { host: t.host } : {}) })) };
    if (task.awaitingDelegate) return { kind: 'awaiting_delegate', blockers: [] };
    return snapshot.concurrency;
  }

  view(task, detail = false, { discussionLimit = defaultDiscussionLimit, discussionOffset = 0 } = {}, snapshot) {
    const { id, title, cwd, mode, model, effort, status, current, updated, delivery, noticeId, created } = task;
    const summary = { id, title, cwd, mode, model, effort, difficulty:task.difficulty || null,
      host: task.host ?? null, executionCwd: task.executionCwd || cwd, sessionName: task.sessionName ?? null,
      ...(task.template ? { template: task.template } : {}),
      ...sessionPermission({ mode }, task),
      kind: task.kind || 'execution', status, current: clip(current, 400), updated, created, delivery,
      delegateOrigin: task.delegateOrigin || null, awaitingDelegate: !!task.awaitingDelegate, hasHandoff: !!task.handoff?.note,
      graphId: task.graphId ?? null, graphTitle: task.graphTitle ?? null, nodeLabel: task.nodeLabel ?? null,
      dependsOn: task.dependsOn || [], waitInfo: this.waitInfo(task, snapshot), holdsWriteLock: holdsWriteLock(task),
      worktree: !!task.worktree, repoRoot: task.repoRoot ?? null, worktreePath: task.worktreePath ?? null,
      worktreeBranch: task.worktreeBranch ?? null, worktreeSubdir: task.worktreeSubdir ?? null, baseCommit: task.baseCommit ?? null,
      mergeStatus: task.mergeStatus ?? null, mergeError: task.mergeError ?? null, conflicts: task.conflicts ?? [],
      worktreeCleanedAt: task.worktreeCleanedAt ?? null, worktreeCleanupError: task.worktreeCleanupError ?? null,
      usage: task.usage ?? emptyUsage(), contextTokens: task.contextTokens ?? null, modelUsage: taskModels(task),
      changedFilesCount: task.changedFiles?.length ?? 0 };
    if (!detail) return summary;
    const isDiscussion = task.kind === 'discussion';
    const discussionTotal = isDiscussion ? (this.#discussionCount ??= this.db.prepare('SELECT COUNT(*) AS total FROM discussion_messages WHERE task_id=?'))
      .get(task.id).total : 0;
    const discussion = isDiscussion ? (this.#discussionPage ??= this.db.prepare(
      `SELECT speaker,body,at,CASE WHEN speaker='Astra Max' THEN 'astra' ELSE actor END AS actor
       FROM discussion_messages WHERE task_id=? ORDER BY rowid DESC LIMIT ? OFFSET ?`
    )).all(task.id, Math.min(maxDiscussionLimit, Math.max(1, discussionLimit)), discussionOffset).reverse() : [];
    const upstreams = summary.dependsOn.map(id => this.tasks.get(id)).filter(t => t?.origin === task.origin).map(reference);
    const downstreams = [...this.tasks.values()].filter(t => t.origin === task.origin && t.dependsOn?.includes(id)).map(reference);
    return { ...summary, goal: task.goal, threadId: task.threadId, upstreams, downstreams,
      ...(task.template ? { acceptanceCriteria: task.acceptanceCriteria } : {}),
      result: task.result, command: task.command, commands: task.commands, events: task.events, noticeId, discussion, discussionTotal, discussionOffset,
      discussionTruncated: discussionOffset + discussion.length < discussionTotal, handoff: task.handoff || null,
      deliveryError: task.deliveryError || '', turnId: task.turnId, turns: task.turns ?? null,
      startedAt: task.startedAt ?? null, finishedAt: task.finishedAt ?? null, durationMs: task.durationMs ?? null,
      timeouts: task.timeouts ?? {}, diff: task.diff ?? '', diffTruncated: !!task.diffTruncated, changedFiles: task.changedFiles ?? [] };
  }

  #boardState() {
    if (this.#boardCache?.sequence !== this.sequence) this.#boardCache = { sequence:this.sequence };
    return this.#boardCache;
  }

  graphs(snapshot) {
    const cache = this.#boardState();
    if (cache.graphs) return cache.graphs;
    snapshot ??= (cache.snapshot ??= this.queueSnapshot());
    const graphs = new Map();
    for (const t of this.tasks.values()) {
      if (!t.graphId) continue;
      const key = JSON.stringify([t.origin, t.graphId]);
      if (!graphs.has(key)) graphs.set(key, { origin: t.origin, graphId: t.graphId, graphTitle: null, nodes: [], stats: taskStats() });
      const graph = graphs.get(key);
      graph.graphTitle ||= t.graphTitle || null;
      graph.nodes.push(this.view(t, false, undefined, snapshot));
      addTaskStats(graph.stats, t);
    }
    for (const graph of graphs.values()) {
      const members = new Set(graph.nodes.map(t => t.id));
      const sources = new Set();
      for (const node of graph.nodes) {
        for (const id of node.dependsOn) if (this.tasks.get(id)?.origin === graph.origin) sources.add(id);
        // Lock blockers are already visible in the board's queue information, including across conversations.
        if (node.waitInfo?.kind === 'write_lock') for (const blocker of node.waitInfo.blockers) sources.add(blocker.id);
      }
      graph.externalNodes = [...sources].filter(id => !members.has(id))
        .map(id => this.view(this.tasks.get(id), false, undefined, snapshot));
    }
    return cache.graphs = [...graphs.values()];
  }

  #globalBoard(cache) {
    if (cache.global) return cache.global;
    const stats = taskStats(), days = new Map(), workspaces = new Set();
    let hasGraphs = false;
    for (const task of this.tasks.values()) {
      if (task.cwd) workspaces.add(task.cwd);
      hasGraphs ||= !!task.graphId;
      addTaskStats(stats, task);
      addDailyStats(days, taskDay(task.created), task);
    }
    return cache.global = { stats, timeline:recentDays(days), workspaces:[...workspaces].sort(), hasGraphs };
  }

  #diffKey(task) {
    if (!task.diff) return undefined;
    const previous = this.#diffs.get(task);
    if (previous?.diff === task.diff && previous.turnId === task.diffTurnId) return previous.key;
    const key = createHash('sha256').update(JSON.stringify([task.id, task.diffTurnId, task.diff.length]))
      .update(task.diff, 'utf16le').digest('base64url');
    this.#diffs.set(task, { key, diff:task.diff, turnId:task.diffTurnId });
    return key;
  }

  board({ selected, limit = 40, offset = 0, discussionLimit, discussionOffset,
    filter = 'all', query = '', workspace, includeGraphs = true, summaryOnly = false, autoSelect = false,
    knownRevision, templatesVersion, knownDiffKey } = {}) {
    const total = this.tasks.size;
    if (summaryOnly) return { total };

    const incremental = autoSelect || knownRevision !== undefined || templatesVersion !== undefined || knownDiffKey !== undefined;
    const { templatesVersion:version, templates, templateError } = templateSnapshot();
    const metadata = { revision:this.revision, total, offset };
    if (!incremental || version !== templatesVersion) {
      metadata.templates = templates.map(entry => ({ ...entry }));
      if (templateError) metadata.templateError = templateError;
      if (incremental) metadata.templatesVersion = version;
    }

    const cache = this.#boardState();
    const snapshot = cache.snapshot ??= this.queueSnapshot();
    let task = this.tasks.get(selected);
    const detail = () => {
      if (!task) return null;
      const view = this.view(task, true, { discussionLimit, discussionOffset }, snapshot);
      if (incremental) view.detailVersion =
        `${this.revision}:${discussionLimit ?? defaultDiscussionLimit}:${discussionOffset ?? 0}`;
      const key = incremental ? this.#diffKey(task) : undefined;
      if (key) {
        view.diffKey = key;
        if (key === knownDiffKey) {
          delete view.diff;
          view.diffUnchanged = true;
        }
      }
      return view;
    };
    // knownRevision describes the client's view for these same listing parameters.
    if (!autoSelect && knownRevision === this.revision) return { ...metadata, selected:detail() };

    if (workspace && process.platform === 'darwin') {
      try { workspace = realWorkspacePath(workspace); } catch { /* A removed workspace can still be filtered by path. */ }
    }
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const matches = [];
    const global = this.#globalBoard(cache);
    const filtered = filter !== 'all' || !!workspace || words.length > 0;
    const filteredStats = filtered ? taskStats() : global.stats;
    const filteredDays = new Map();
    for (const task of this.tasks.values()) {
      if (matchesStatus(task.status, filter) && (!workspace || (task.cwd && inside(workspace, task.cwd))) &&
          matchesQuery(task, words)) {
        matches.push(task);
        if (filtered) {
          addTaskStats(filteredStats, task);
          addDailyStats(filteredDays, taskDay(task.created), task);
        }
      }
    }
    const stats = { global:global.stats, filtered:filteredStats,
      timeline:{ global:global.timeline, filtered:filtered ? recentDays(filteredDays) : global.timeline } };
    matches.sort((a, b) =>
      Number(terminal.has(a.status)) - Number(terminal.has(b.status)) || b.updated.localeCompare(a.updated));
    const tasks = matches.slice(offset, offset + limit).map(t => this.view(t, false, undefined, snapshot));
    if (autoSelect && selected == null && tasks.length) task = this.tasks.get(orderTasks(tasks)[0].id);
    return { ...metadata, filteredTotal:matches.length, workspaces:global.workspaces, hasGraphs:global.hasGraphs, stats, tasks,
      graphs:includeGraphs ? this.graphs(snapshot) : [], selected:detail() };
  }
}
