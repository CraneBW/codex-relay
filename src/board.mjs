import { App, applyDocumentTheme, applyHostStyleVariables } from './board/client.mjs';
import 'temml/dist/Temml-Local.css';
import './board/board.css';
import { $, graphName, setText, showStorageIssue } from './board/ui.mjs';
import { createNavigation, orderTasks } from './board/navigation.mjs';
import { createDetail } from './board/detail.mjs';
import { needsFileData } from './board/diff.mjs';
import { createGraph } from './board/graph.mjs';
import { createTemplatesDialog } from './board/templates.mjs';
import { createStatsDialog } from './board/stats.mjs';
import { mergeBoard } from './board/snapshot.mjs';
import { version } from './version.mjs';

const app = new App({ name:'Codex 任务', version }, {});
const limit = 30;
const maxDiscussionLimit = 100;
let selected, offset = 0, connected = false, generation = 0, poll, diffRequestedFor;
let board, listingKey, taskIndex = new Map(), groups = new Map(), frame, queued;
const details = new Map();
const discussionWindows = new Map();
const fileWindows = new Map();
let criteria = { query:'', filter:'all', workspace:'' };

const nav = createNavigation({ onSelect:selectTask, onCriteriaChange:filterTasks });
const graph = createGraph({ onSelect:selectTask, showDetail:nav.showDetail, onExpansionChange:restart });
const detail = createDetail({
  onSelect:selectTask, onOpenGraph:id => selectTask(id, true), onDiscussionWindow:changeDiscussionWindow,
  onNeedDiff:requestDiff,
  onFileWindow(task, filesOffset) {
    if (task.id !== selected || !task.filesKey) return;
    fileWindows.set(selected, { filesKey:task.filesKey, filesOffset });
    restart();
  },
});
const renderTemplates = createTemplatesDialog();
const renderStats = createStatsDialog();
const filtered = () => !!(criteria.query || criteria.workspace || criteria.filter !== 'all');

function showError(message) {
  setText($('error'), message || '');
  $('error').hidden = !message;
}

async function readBoard(args, signal) {
  const response = await app.callServerTool({ name:'relay_board_changes', arguments:args }, { signal, timeout:35000 });
  if (response.isError || !response.structuredContent) {
    throw Error(response.content?.[0]?.text || '任务进程未返回视图。');
  }
  if (response.structuredContent.offline) throw Error(response.structuredContent.offline);
  return response.structuredContent;
}

function filterTasks(value) {
  if (value.query === criteria.query && value.filter === criteria.filter &&
      value.workspace === criteria.workspace && value.workspaceHost === criteria.workspaceHost) return;
  criteria = value;
  listingKey = undefined;
  offset = 0;
  selected = undefined;
  showSelected(false);
  restart();
}

function showSelected(loading) {
  // Graphs can link across workspaces. Wait for the scoped detail response before
  // previewing a linked task outside the list, even if another view cached it.
  const waitForScope = loading && criteria.workspaceHost !== undefined &&
    (!listingKey || !board?.tasks.some(task => task.id === selected));
  const task = waitForScope ? undefined : details.get(selected) || (loading ? taskIndex.get(selected) : undefined);
  detail.render({
    id:selected, task, group:groups.get(selected) || task?.graphTitle || task?.graphId,
    canOpenGraph:!!task?.graphId,
    pending:!!selected && loading && (waitForScope || !details.has(selected)),
  });
}

function selectTask(id, openGraph = false) {
  const changed = selected !== id;
  selected = id;
  nav.showDetail();
  nav.select(id);
  const wasExpanded = graph.expanded;
  graph.select(id, openGraph);
  if (changed) showSelected(true);
  if (changed || wasExpanded !== graph.expanded) restart();
  if (!openGraph && matchMedia('(max-width: 639px)').matches) requestAnimationFrame(detail.focusHeading);
}

function changeDiscussionWindow(task, latest) {
  if (task.id !== selected) return;
  const size = task.discussion.length;
  const discussionLimit = Math.min(maxDiscussionLimit, Math.max(size * 2, task.discussionTotal || 0));
  const discussionOffset = latest || size < maxDiscussionLimit ? 0 : (task.discussionOffset || 0) + task.discussion.length;
  const previous = discussionWindows.get(selected);
  if (previous?.discussionLimit === discussionLimit && previous.discussionOffset === discussionOffset) return;
  discussionWindows.set(selected, { discussionLimit, discussionOffset });
  restart();
}

function receive(data, answeredSelection, key) {
  if (data.offline) {
    showError(data.offline);
    return;
  }
  const listingChanged = data.tasks !== board?.tasks || data.graphs !== board?.graphs;
  if (listingChanged) {
    taskIndex = new Map();
    groups = new Map();
    for (const g of data.graphs || []) {
      for (const task of g.nodes) {
        taskIndex.set(task.id, task);
        groups.set(task.id, graphName(g));
      }
      for (const task of g.externalNodes || []) if (!taskIndex.has(task.id)) taskIndex.set(task.id, task);
    }
    for (const task of data.tasks) taskIndex.set(task.id, task);
  }
  board = data;
  listingKey = key;
  if (data.selected?.id === selected && data.selected) {
    details.delete(selected);
    details.set(selected, data.selected);
    if (fileWindows.get(selected)?.filesKey !== data.selected.filesKey) fileWindows.delete(selected);
    if (details.size > 16) {
      const evicted = details.keys().next().value;
      details.delete(evicted);
      discussionWindows.delete(evicted);
      fileWindows.delete(evicted);
    }
  } else if (selected && answeredSelection === selected) details.delete(selected);
  showError('');
  renderTemplates(data);
  renderStats(data.stats, filtered());
  if (listingChanged) {
    nav.render({ ...data, limit, selected, filtered:filtered() });
    graph.render(data.graphs || [], data.hasGraphs ?? !!data.graphs?.length, selected);
  }
  showSelected(answeredSelection !== selected);
  if (needsFileData(data.selected) && detail.needsDiff(data.selected.id)) requestDiff(data.selected.id);
}

function queueBoard(data, token, requestedId, key) {
  queued = { data, token, requestedId, key };
  if (!frame) frame = requestAnimationFrame(() => {
    frame = undefined;
    const next = queued;
    queued = undefined;
    if (next.token === generation) receive(next.data, next.requestedId, next.key);
  });
}

function restart() {
  generation++;
  poll?.abort();
  diffRequestedFor = undefined;
  if (connected && !document.hidden) void follow(generation);
}

function requestDiff(id) {
  if (id === selected && id !== diffRequestedFor) restart();
}

async function follow(token) {
  let revision;
  let useHints = true;
  while (token === generation && !document.hidden) {
    try {
      poll = new AbortController();
      const requestedId = selected;
      const args = { offset, limit, ...criteria, includeGraphs:graph.expanded };
      const key = JSON.stringify(args);
      args.includeDiff = !!requestedId && detail.needsDiff(requestedId);
      diffRequestedFor = args.includeDiff ? requestedId : undefined;
      const pending = queued?.token === token ? queued : undefined;
      const base = pending?.data ?? board;
      const knownDetail = requestedId && pending?.data.selected?.id === requestedId
        ? pending.data.selected : details.get(requestedId);
      if (requestedId) Object.assign(args, { selected:requestedId }, discussionWindows.get(requestedId),
        args.includeDiff ? fileWindows.get(requestedId) : undefined);
      else args.autoSelect = true;
      if (useHints) {
        if (key === (pending?.key ?? listingKey)) args.knownRevision = base.revision;
        args.templatesVersion = base?.templatesVersion ?? '';
        if (knownDetail?.diffKey && typeof knownDetail.diff === 'string' && !knownDetail.diffDeferred) {
          args.knownDiffKey = knownDetail.diffKey;
        }
      }
      if (revision) args.revision = revision;
      const incoming = await readBoard(args, poll.signal);
      if (token !== generation) return;
      const data = mergeBoard(base, incoming, knownDetail);
      showStorageIssue(data.storage);
      useHints = true;
      const total = data.filteredTotal ?? data.total;
      if (offset && offset >= total) {
        offset = Math.max(0, Math.floor((total - 1) / limit) * limit);
        selected = undefined;
        revision = undefined;
        continue;
      }
      if (!selected && data.tasks.length) {
        selected = data.selected?.id ?? orderTasks(data.tasks)[0].id;
        queueBoard(data, token, data.selected?.id, key);
        if (!data.selected) continue; // Older workers still need a second request.
      } else if (data.revision !== revision || data.templatesVersion !== base?.templatesVersion ||
          data.selected?.diffDeferred !== knownDetail?.diffDeferred || data.selected?.diffKey !== knownDetail?.diffKey) {
        queueBoard(data, token, requestedId, key);
      } else {
        showError('');
        renderTemplates(data);
      }
      revision = data.revision;
    } catch (error) {
      if (token !== generation) return;
      showError(error.message);
      useHints = false;
      await new Promise(resolve => setTimeout(resolve, 3000));
      revision = undefined;
    }
  }
}

function pageBy(step) {
  offset = Math.max(0, offset + step * limit);
  selected = undefined;
  $('list-scroll').scrollTop = 0;
  restart();
}

function theme(context) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

$('prev').onclick = () => pageBy(-1);
$('next').onclick = () => pageBy(1);
$('detail-content').addEventListener('click', event => {
  const link = event.target.closest?.('.prose a[href]');
  if (!link || event.defaultPrevented || !app.getHostCapabilities()?.openLinks) return;
  event.preventDefault();
  void app.openLink({ url:link.href }, { timeout:8000 }).then(result => {
    if (result.isError) showError('宿主未打开该链接。');
  }).catch(() => showError('宿主未打开该链接。'));
});
app.ontoolresult = response => {
  const data = response.structuredContent;
  if (!data || board) return;
  if (data.offline) { showError(data.offline); return; }
  if (!data.tasks) return;
  showStorageIssue(data.storage);
  if (!selected && data.tasks.length) selected = orderTasks(data.tasks)[0].id;
  receive({ ...data, tasks:data.tasks.slice(0, limit) });
  if (connected) restart();
};
app.onhostcontextchanged = theme;
app.onteardown = () => { connected = false; restart(); };
document.addEventListener('visibilitychange', restart);
window.addEventListener('pagehide', () => {
  generation++;
  poll?.abort();
});
window.addEventListener('pageshow', event => { if (event.persisted) restart(); });
app.connect().then(() => {
  connected = true;
  theme(app.getHostContext());
  restart();
}).catch(error => showError(error.message));
