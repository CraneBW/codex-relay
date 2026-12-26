import { active, clip, terminal } from '../store.mjs';
import { inside } from '../paths.mjs';
import { checkAdoption, checkConversationAdoption, normalizeSourceTitle } from '../context.mjs';
import { conversationWorkspacePaths } from '../lineage.mjs';
import { isDshReplyRoute } from '../reply-route.mjs';
import { canonicalPath, owner } from './task.mjs';

const dispatchedAt = task => task.created || task.updated || '';
const byDispatch = (a, b) => dispatchedAt(b).localeCompare(dispatchedAt(a)) || a.id.localeCompare(b.id);
const adoptionTask = task => ({ id:task.id, title:task.title, status:task.status, kind:task.kind || 'execution',
  host:task.host ?? null, cwd:task.cwd, executionCwd:task.executionCwd || task.cwd, threadId:task.threadId ?? null,
  noticeId:task.noticeId ?? null, dependsOn:task.dependsOn || [], current:clip(task.current, 300),
  updated:task.updated, created:task.created });

export const adoption = {
  adopt(a) {
    const caller = owner(a);
    const conversation = a.scope === 'conversation';
    if (conversation && (a.id !== undefined || a.fromOrigin !== undefined || a.includeRemote !== undefined))
      throw Error('按原会话接管时，请使用标题选择，或让 Relay 查找候选。');
    if (!conversation && (a.scope !== undefined || a.sourceTitle !== undefined || (!a.id && a.fromOrigin)))
      throw Error('跨对话接管须指定单笔任务 ID。');
    if (conversation && !checkConversationAdoption(a)) throw Error('整批接管须由用户明确授权。');
    if (a.id && !checkAdoption(a)) throw Error('跨对话接管须由用户明确授权此任务。');
    if (!Array.isArray(a.roots) || !a.roots.length) throw Error('当前对话没有挂载工作目录。请打开目标项目后再接管任务。');
    const callerRoots = a.roots.map(canonicalPath);
    const mounted = new Map();
    const inMountedWorkspace = path => {
      if (!mounted.has(path)) {
        const resolved = canonicalPath(path);
        mounted.set(path, callerRoots.some(root => inside(root, resolved)));
      }
      return mounted.get(path);
    };
    const inWorkspace = task => {
      if (task.host) return false;
      const path = task.recoveryWorktree?.originalRepoRoot || task.repoRoot || task.cwd;
      return !!path && inMountedWorkspace(path);
    };
    if (conversation) {
      const workspace = JSON.stringify([...new Set(callerRoots)].sort());
      return this.adoptConversation(caller, normalizeSourceTitle(a.sourceTitle), workspace, inWorkspace, inMountedWorkspace, a.replyRoute);
    }
    if (!a.id) {
      const sessions = [];
      for (const [origin, originTasks] of this.adoptionSources(caller)) {
        const allowRemote = a.includeRemote !== false &&
          (a.includeRemote === true || originTasks.some(inWorkspace) || originTasks.every(t => !!t.host));
        const visible = originTasks.filter(t => (t.host ? allowRemote : inWorkspace(t)));
        if (!visible.length) continue;
        const counts = { running: 0, queued: 0, review: 0, blocked: 0, waiting_user: 0, host: 0, done: 0, cancelled: 0 };
        const pendingTasks = [];
        let latestUpdated = '', latestTitle = '';
        for (const task of visible) {
          if (active.has(task.status)) counts.running++;
          else if (counts[task.status] !== undefined) counts[task.status]++;
          if (task.updated > latestUpdated) {
            latestUpdated = task.updated;
            latestTitle = task.title;
          }
          if (!terminal.has(task.status)) {
            pendingTasks.push({
              id: task.id, title: task.title, status: task.status, kind: task.kind || 'execution',
              cwd: task.cwd, host: task.host ?? null, updated: task.updated, noticeId: task.noticeId ?? null,
            });
          }
        }
        pendingTasks.sort((x, y) => y.updated.localeCompare(x.updated));
        sessions.push({
          origin, total: visible.length, counts, latestUpdated, latestTitle,
          pendingTasks: pendingTasks.slice(0, 12),
        });
      }
      sessions.sort((x, y) => y.latestUpdated.localeCompare(x.latestUpdated));
      return { caller, sessions: sessions.slice(0, 20) };
    }

    const task = this.store.tasks.get(a.id);
    if (!task) throw Error('找不到指定的任务：' + a.id);
    const fromOrigin = task.origin;
    if (a.fromOrigin && a.fromOrigin !== fromOrigin)
      throw Error('指定任务不属于该原对话：' + a.fromOrigin);
    if (fromOrigin === caller) return { adoptedCount: 0, fromOrigin, tasks: [] };
    if (task.host ? a.includeRemote === false : !inWorkspace(task))
      throw Error('被接管任务的工作目录必须位于当前对话挂载的工作区，或明确接管该远端任务。');
    this.store.adoptTasks([task], caller, null, a.replyRoute);
    this.schedule();
    return {
      adoptedCount: 1,
      fromOrigin,
      tasks: [{ ...this.store.view(task), ...(task.noticeId ? { noticeId: task.noticeId } : {}) }],
    };
  },

  adoptionSources(caller) {
    const sources = new Map();
    for (const task of this.store.tasks.values()) {
      if (task.origin === caller) continue;
      if (!sources.has(task.origin)) sources.set(task.origin, []);
      sources.get(task.origin).push(task);
    }
    return sources;
  },

  conversationAdoptionResult(caller, binding, adoptedCount, visible) {
    const tasks = binding.taskIds.map(id => this.store.tasks.get(id)).filter(task => task?.origin === caller && visible(task, binding));
    const history = binding.historyIds.map(id => this.store.tasks.get(id)).filter(task => task &&
      task.origin === (binding.historyOwners?.[task.id] ?? binding.source) && terminal.has(task.status) && visible(task, binding));
    return { adoptedCount, fromOrigin:binding.source, sourceTitle:binding.title, tasks:tasks.map(adoptionTask),
      history:history.map(adoptionTask), historyCount:history.length };
  },

  async adoptConversation(caller, selectedTitle, workspace, inWorkspace, inMountedWorkspace, replyRoute) {
    const visible = (task, binding) => {
      if (!task.host) return inWorkspace(task);
      if (task.originRoots?.length) return task.originRoots.some(inMountedWorkspace);
      if (binding.workspace) return binding.workspace === workspace;
      return binding.taskIds.concat(binding.historyIds).some(id => {
        const member = this.store.tasks.get(id);
        return member && inWorkspace(member);
      });
    };
    const existing = () => {
      const binding = this.store.conversationAdoption(caller);
      if (!binding) return null;
      if (selectedTitle && selectedTitle !== binding.title) throw Error('本对话已接管另一条原会话。');
      return this.conversationAdoptionResult(caller, binding, 0, visible);
    };
    const repeated = existing();
    if (repeated) return repeated;
    const initialSources = this.adoptionSources(caller);
    // Older SSH tasks lack their dispatch workspace. Ask the host about their original chats.
    const legacy = isDshReplyRoute(replyRoute) ? [] : [...initialSources].filter(([, tasks]) =>
      !tasks.some(inWorkspace) && tasks.some(task => task.host && !task.originRoots?.length));
    const legacyRoots = new Map(await Promise.all(legacy.slice(0, 12).map(async ([origin]) =>
      [origin, await conversationWorkspacePaths(origin)])));
    if (this.closing) throw Error('Relay 后台正在关闭，进度已保存。');
    const takenWhileReading = existing();
    if (takenWhileReading) return takenWhileReading;
    const sources = [];
    const movedDuringLookup = [...initialSources].some(([origin, tasks]) =>
      tasks.some(task => this.store.tasks.get(task.id)?.origin !== origin));
    // The data directory has one writer. From here through the commit there is no await.
    // Include dispatches that completed while the host was resolving older SSH workspaces.
    for (const [origin, tasks] of this.adoptionSources(caller)) {
      const localMatch = tasks.some(inWorkspace);
      const roots = legacyRoots.get(origin) ?? [];
      const access = task => {
        if (!task.host) return inWorkspace(task) ? 'eligible' : 'outside';
        if (task.originRoots?.length) return task.originRoots.some(inMountedWorkspace) ? 'eligible' : 'outside';
        if (localMatch || roots.some(inMountedWorkspace)) return 'eligible';
        return roots.length ? 'outside' : 'unknown';
      };
      const visible = tasks.filter(task => access(task) !== 'outside').sort(byDispatch);
      if (!visible.length) continue;
      const pending = visible.filter(task => !terminal.has(task.status));
      const latest = visible[0];
      const outsideCount = tasks.filter(task => !terminal.has(task.status) && access(task) === 'outside').length;
      sources.push({ origin, latestTitle:normalizeSourceTitle(latest.title) || '未命名任务', lastDispatchedAt:dispatchedAt(latest),
        pending, history:visible.filter(task => terminal.has(task.status)), outsideCount,
        requiresSelection:!visible.some(task => access(task) === 'eligible') || pending.some(task => access(task) === 'unknown') });
    }
    sources.sort((a, b) => b.lastDispatchedAt.localeCompare(a.lastDispatchedAt) || a.origin.localeCompare(b.origin));
    const labels = new Map();
    for (const source of sources) labels.set(source.latestTitle, (labels.get(source.latestTitle) ?? 0) + 1);
    const usedLabels = new Set();
    for (const source of sources) {
      const label = labels.get(source.latestTitle) === 1 ? source.latestTitle
        : source.latestTitle + '（' + source.lastDispatchedAt + '）';
      source.sourceTitle = label;
      let index = 2;
      while (usedLabels.has(source.sourceTitle)) source.sourceTitle = label + '（候选 ' + index++ + '）';
      usedLabels.add(source.sourceTitle);
    }
    const pendingSources = sources.filter(source => source.pending.length > 0);
    const candidates = pendingSources.length ? pendingSources : sources;
    const offered = selectedTitle && this.store.offeredSource(caller, workspace, selectedTitle);
    const chosen = selectedTitle ? sources.find(source => source.origin === offered) :
      !movedDuringLookup && candidates.length === 1 && !candidates[0].requiresSelection ? candidates[0] : null;
    if (!chosen) return { adoptedCount:0, tasks:[], history:[], historyCount:0,
      candidates:candidates.map(source => ({
        origin:source.origin, sourceTitle:this.store.offerAdoption(caller, workspace, source), latestTitle:source.latestTitle,
        lastDispatchedAt:source.lastDispatchedAt, pendingCount:source.pending.length, outsideCount:source.outsideCount,
        taskTitles:source.pending.slice(0, 3).map(task => task.title),
      })) };
    if (chosen.outsideCount) throw Error('原会话有未结束的任务在当前工作区之外。请挂载涉及的原工作区后重试。');
    const history = new Map(chosen.history.map(task => [task.id, task.origin]));
    // Older bindings stored only direct history. Walk the chain and validate the actual
    // owner of every terminal task rather than exposing all tasks from an ancestor.
    const visited = new Set();
    for (let source = chosen.origin; !visited.has(source);) {
      visited.add(source);
      const previous = this.store.conversationAdoption(source);
      if (!previous) break;
      for (const id of previous.historyIds) {
        const task = this.store.tasks.get(id);
        if (task && terminal.has(task.status) && task.origin === (previous.historyOwners[id] ?? previous.source) &&
            visible(task, previous)) history.set(id, task.origin);
      }
      if (previous.workspace) break; // Newer bindings contain the complete authorized snapshot.
      source = previous.source;
    }
    const binding = { source:chosen.origin, title:selectedTitle || chosen.sourceTitle, workspace,
      taskIds:chosen.pending.map(task => task.id), historyIds:[...history.keys()], historyOwners:Object.fromEntries(history) };
    this.store.adoptTasks(chosen.pending, caller, binding, replyRoute);
    if (chosen.pending.length) this.schedule();
    return this.conversationAdoptionResult(caller, binding, chosen.pending.length, visible);
  },
};
