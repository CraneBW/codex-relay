import {
  $, button, delegateBadge, delegateLabel, el, modelBadge, patch, permissionBadge, plainPreview, queueText, readSetting,
  setText, stateBadge, statusLabel, taskLabel, worktreeBadge, writeSetting,
} from './ui.mjs';

import { orderTasks } from '../board-order.mjs';
export { orderTasks };

const upstreamCancelled = task => task.status === 'queued' && task.waitInfo?.kind === 'upstream_cancelled';

function taskRow(task, onSelect) {
  const row = button(null, 'task');
  row.dataset.taskId = task.id;
  row.onclick = () => onSelect(task.id);
  const title = el('strong');
  const light = el('span', null, 'task-light');
  const line = el('span', null, 'task-line');
  line.append(title, light);
  const model = el('span', null, 'task-model');
  row.append(line, model, el('span', null, 'task-preview'));
  updateTaskRow(row, task);
  return row;
}

function updateTaskRow(row, task) {
  const title = task.title || taskLabel(task);
  setText(row.querySelector('strong'), title);
  row.title = title;
  row.classList.toggle('upstream-cancelled', upstreamCancelled(task));
  const light = row.querySelector('.task-light');
  if (light.firstElementChild?.title !== statusLabel(task)) light.replaceChildren(stateBadge(task, task.status !== 'review'));
  patch(row.querySelector('.task-model'), [
    ['model', [task.model, task.effort], () => modelBadge(task)],
    ['permission', [task.mode, task.sandbox, task.approvalPolicy], () => permissionBadge(task)],
    ...(task.worktree ? [['worktree', true, worktreeBadge]] : []),
    ...(delegateLabel(task) ? [['delegate', delegateLabel(task), () => delegateBadge(task)]] : []),
  ]);
  const preview = row.querySelector('.task-preview');
  setText(preview, plainPreview(queueText(task) || task.current));
  preview.classList.toggle('queue-note', !!task.waitInfo);
  preview.hidden = !preview.textContent;
}

export function createNavigation({ onSelect, onCriteriaChange }) {
  const app = $('app');
  const workspace = $('workspace');
  const scroll = $('list-scroll');
  const filterBar = $('filters');
  const search = $('search');
  const workspacePicker = $('workspace-filter');
  const compact = matchMedia('(max-width: 639px)');
  let filter = 'all', searchTimer;
  let visibleBeforeSwitch = 0;
  const groups = ['active', 'done', 'cancelled'].map(id => {
    const node = $(`${id}-group`);
    let saved = readSetting(`fold.${id}`, false);
    let forced = false;
    if (node.localName === 'details') {
      node.open = saved;
      node.querySelector('summary').onclick = event => {
        event.preventDefault();
        node.open = !node.open;
        if (!forced) {
          saved = node.open;
          writeSetting(`fold.${id}`, saved);
        }
      };
    }
    return {
      id, node, list:$(`${id}-list`), count:$(`${id}-count`),
      setForced(value) {
        if (node.localName !== 'details' || value === forced) return;
        forced = value;
        node.open = forced || saved;
      },
    };
  });
  function applyCriteria() {
    clearTimeout(searchTimer);
    scroll.scrollTop = 0;
    const [workspace = '', workspaceHost] = JSON.parse(workspacePicker.value || '[]');
    onCriteriaChange({ query:search.value.trim(), filter, workspace, workspaceHost });
  }
  search.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(applyCriteria, 160);
  };
  workspacePicker.onchange = applyCriteria;
  filterBar.onclick = event => {
    const chip = event.target.closest('[data-filter]');
    if (!chip || filter === chip.dataset.filter) return;
    filter = chip.dataset.filter;
    for (const other of filterBar.children) other.setAttribute('aria-pressed', String(chip === other));
    applyCriteria();
  };

  function mobileView(view, focus = false) {
    if (!compact.matches || app.dataset.mobile === view) return;
    if (app.dataset.mobile === 'nav') visibleBeforeSwitch = scroll.scrollTop;
    app.dataset.mobile = view;
    $('mobile-nav').setAttribute('aria-expanded', String(view === 'nav'));
    setText($('mobile-nav'), view === 'nav' ? '返回详情' : '任务列表');
    if (view === 'nav') {
      scroll.scrollTop = visibleBeforeSwitch;
      if (focus) search.focus({ preventScroll:true });
    }
  }
  $('mobile-nav').onclick = () => mobileView(app.dataset.mobile === 'nav' ? 'detail' : 'nav', true);
  setupSplitter(workspace);

  function select(id) {
    for (const row of scroll.querySelectorAll('[data-task-id]')) {
      row.setAttribute('aria-pressed', String(row.dataset.taskId === id));
    }
  }

  function render({ tasks, total, filteredTotal = total, workspaces = [],
    workspaceLocations = workspaces.map(cwd => ({ cwd })), offset, limit, selected, filtered }) {
    const selectedWorkspace = workspacePicker.value;
    const choices = new Map([['', '全部工作区']]);
    for (const { host, cwd } of workspaceLocations) {
      const value = JSON.stringify(host === undefined ? [cwd] : [cwd, host]);
      choices.set(value, host === undefined ? cwd : (host || '本机') + ':' + cwd);
    }
    // A running task can move from its requested SSH path to the remote physical path.
    if (selectedWorkspace && !choices.has(selectedWorkspace)) {
      choices.set(selectedWorkspace, workspacePicker.selectedOptions[0].textContent);
    }
    patch(workspacePicker, [...choices].map(([value, label]) => [value, label, name => {
      const option = el('option', name);
      option.value = value;
      option.title = name;
      return option;
    }]));
    workspacePicker.value = selectedWorkspace || '';
    workspacePicker.hidden = workspaceLocations.length < 2 && !selectedWorkspace;
    const items = orderTasks(tasks);
    const grouped = { active:[], done:[], cancelled:[] };
    for (const task of items) {
      const group = ['done', 'cancelled'].includes(task.status) ? task.status : 'active';
      grouped[group].push(task);
    }
    const oldTop = scroll.scrollTop;
    for (const group of groups) {
      const entries = grouped[group.id];
      group.node.hidden = !entries.length;
      group.setForced(!!filtered && !!entries.length);
      setText(group.count, `· ${entries.length}`);
      patch(group.list, entries.map(({ id, title, nodeLabel, status, kind, model, effort, mode, sandbox, approvalPolicy, worktree, current,
        waitInfo, delegateOrigin, awaitingDelegate }) => [
        id, { id, title, nodeLabel, status, kind, model, effort, mode, sandbox, approvalPolicy, worktree, current,
          waitInfo, delegateOrigin, awaitingDelegate },
        value => taskRow(value, onSelect), updateTaskRow,
      ]));
    }
    if (oldTop) scroll.scrollTop = oldTop;
    select(selected);
    setText($('count'), filtered ? `${filteredTotal} / ${total} 项` : `${total} 项`);
    const empty = $('list-empty');
    empty.hidden = !!items.length;
    setText(empty, total ? '没有匹配的任务。' : '还没有任务。');
    $('pager').hidden = filteredTotal <= limit;
    $('prev').disabled = !offset;
    $('next').disabled = offset + limit >= filteredTotal;
    setText($('page'), `${Math.floor(offset / limit) + 1} / ${Math.max(1, Math.ceil(filteredTotal / limit))}`);
  }

  return { render, select, showDetail: () => mobileView('detail') };
}

function setupSplitter(workspace) {
  const splitter = $('splitter');
  const minimum = 220;
  const detailMinimum = 320;
  const defaultRatio = 0.3;
  let ratio = readSetting('sidebar-ratio', defaultRatio);
  if (!Number.isFinite(ratio)) ratio = defaultRatio;
  let drag, frame, pending;

  const bounds = () => {
    const width = workspace.clientWidth;
    return [width, Math.max(minimum, Math.min(width * .55, width - detailMinimum - splitter.offsetWidth))];
  };

  function apply() {
    const [width, max] = bounds();
    if (!width || !splitter.offsetWidth) return;
    workspace.style.setProperty('--nav-width', `${ratio * 100}%`);
    splitter.setAttribute('aria-valuemin', Math.round(minimum / width * 100));
    splitter.setAttribute('aria-valuemax', Math.round(max / width * 100));
    splitter.setAttribute('aria-valuenow', Math.round(Math.max(minimum, Math.min(max, width * ratio)) / width * 100));
  }

  function resize(pixels, persist = false) {
    const [width, max] = bounds();
    ratio = Math.max(minimum, Math.min(max, pixels)) / width;
    apply();
    if (persist) writeSetting('sidebar-ratio', ratio);
  }

  splitter.onpointerdown = event => {
    if (event.button !== 0 || drag) return;
    drag = { id:event.pointerId, start:event.clientX, width:$('task-nav').getBoundingClientRect().width };
    pending = undefined;
    splitter.setPointerCapture(event.pointerId);
    workspace.classList.add('resizing');
  };
  splitter.onpointermove = event => {
    if (event.pointerId !== drag?.id) return;
    pending = drag.width + event.clientX - drag.start;
    if (!frame) frame = requestAnimationFrame(() => {
      resize(pending);
      frame = undefined;
    });
  };
  function finish(event) {
    if (event.pointerId !== drag?.id) return;
    if (frame) cancelAnimationFrame(frame);
    if (pending != null) resize(pending, true);
    drag = frame = pending = undefined;
    workspace.classList.remove('resizing');
  }
  splitter.onpointerup = splitter.onpointercancel = splitter.onlostpointercapture = finish;
  splitter.ondblclick = () => {
    ratio = defaultRatio;
    apply();
    writeSetting('sidebar-ratio', ratio);
  };
  splitter.onkeydown = event => {
    const step = event.shiftKey ? 32 : 16;
    const width = $('task-nav').getBoundingClientRect().width;
    const target = { ArrowLeft:width-step, ArrowRight:width+step, Home:minimum, End:bounds()[1] }[event.key];
    if (target == null) return;
    event.preventDefault();
    resize(target, true);
  };
  new ResizeObserver(apply).observe(workspace);
  apply();
}
