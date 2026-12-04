import {
  button, copyButton, el, formatCount, formatDuration, hostLabel, interrupted, modeLabel, openReader, patch, plainPreview, queueLabels, running,
  setText, stateBadge, taskLinks, time, withKeys,
} from './ui.mjs';
import { prose } from './markdown.mjs';
import { changeSummary, hasDiff } from './diff.mjs';
import { stackedBar, taskOverview, usageFields, usageModels } from './stats.mjs';

const eventLabels = {
  model:'模型', permission:'会话权限', command:'命令', file:'文件', tool:'工具', host:hostLabel, accepted:'验收',
  blocked:'阻塞', review:'交付', retry:'重试', message:'消息', user:'用户', cancelled:'取消',
  delegate:'讨论委托', handover:'控制权交接', delivery:'通知投递',
  handoff_started:'开始处理结果', handoff_unacknowledged:'结果尚待处理', handoff_wait:'等待人工验收', handoff_resumed:'继续处理结果',
  worktree_merge:'工作树合并', worktree_cleanup:'工作树清理',
  rpc_idle:'无活动超时', command_idle:'命令无输出卡死', turn_timeout:'总耗时超时',
};
const timeoutLabels = new Map(['rpc_idle', 'command_idle', 'turn_timeout'].map(reason => [reason, eventLabels[reason]]));
const mergeLabels = { changed:'交付已更新', merged:'已合入', skipped:'已跳过', conflict:'合并冲突', blocked:'合并受阻', failed:'合并失败' };
const deliveryLabels = { pending:'等待投递通知', sent:'后台已接收通知', retry:'正在重试投递通知', failed:'通知投递失败' };
const handoffLabels = {
  awaiting:'后台已接收通知，等待负责对话处理', retry:'尚未开始处理，已安排再次提醒',
  unacknowledged:'多次提醒后，负责对话仍未开始处理', started:'负责对话已开始处理', waiting_user:'等待用户亲自验收',
};
const failedCommand = new Set(['failed', 'declined', 'interrupted']);

export const hasText = value => typeof value === 'string' && !!value.trim();
export const sameText = (a, b) => hasText(a) && hasText(b) && (a.trim() === b.trim() || a.trim() === b.slice(0, 400).trim());

export function section(title, classes = '') {
  const block = el('section', null, `content-block ${classes}`);
  block.dataset.scrollAnchor = '';
  if (title) block.append(el('h3', title));
  return block;
}

export function field(parent, label, value) {
  if (!hasText(value)) return;
  const block = el('div', null, 'result-field');
  block.append(el('h4', label), prose(value));
  parent.append(block);
}

function tabLink(label, tab, showTab) {
  const control = button(label, 'text-control tab-link');
  control.onclick = () => showTab(tab, true);
  return control;
}

export function goalEntry(value, { tab, showTab, preview = false, rendered = false, discussion = false }) {
  if (!hasText(value)) return [];
  return [['goal', [value, preview, rendered, discussion], ([text, compact, rich, isDiscussion]) => {
    const node = section(isDiscussion ? '原始议题' : '任务目标', compact ? 'goal-block goal-preview' : 'goal-block');
    if (!compact) node.append(prose(text));
    else {
      if (rich) {
        const excerpt = prose(text);
        while (excerpt.children.length > 3) excerpt.lastElementChild.remove();
        excerpt.inert = true;
        node.append(excerpt);
      } else node.append(el('p', plainPreview(text, 148), 'goal-snippet'));
      node.append(tabLink(isDiscussion ? '查看完整议题' : '查看完整目标', tab, showTab));
    }
    return node;
  }]];
}

const raw = new WeakMap();

function rawBlock(title, full = false, state) {
  const root = el('div', null, 'code-box raw-box');
  const header = el('div', null, 'code-head');
  const actions = el('div', null, 'code-actions');
  const pre = el('pre');
  pre.setAttribute('aria-label', title);
  pre.tabIndex = 0;
  const record = { value:'', title, full, pre, state };
  actions.append(copyButton(() => record.value, title));
  if (!full) {
    const expand = button('展开全文', 'text-control');
    expand.setAttribute('aria-expanded', 'false');
    expand.onclick = () => {
      state.expanded = !state.expanded;
      updateRaw(root, record.value);
    };
    const reader = button('独立阅读', 'text-control');
    reader.onclick = () => openReader(title, record.value);
    actions.append(expand, reader);
    Object.assign(record, { expand, reader });
  }
  header.append(el('span', title), actions);
  root.append(header, pre);
  raw.set(root, record);
  return root;
}

function updateRaw(root, value) {
  const record = raw.get(root);
  record.value = value;
  const lines = value.split('\n');
  const trimmed = !record.full && (lines.length > 14 || value.length > 3000);
  const expanded = trimmed && record.state.expanded;
  const visible = trimmed && !expanded ? lines.slice(0, 14).join('\n').slice(0, 3000) : value;
  if (!record.full) {
    setText(record.expand, expanded ? '收起输出' : '展开全文');
    record.expand.setAttribute('aria-expanded', String(!!expanded));
    record.expand.hidden = record.reader.hidden = !trimmed;
    root.classList.toggle('has-preview', trimmed && !expanded);
  }
  setText(record.pre, visible);
}

function commandStatus({ command, status }) {
  if (command.code != null) return ['退出码 ' + command.code, command.code === 0 ? 'ok' : 'failure'];
  if (command.status === 'inProgress') return running.has(status) ? ['运行中', 'live'] : ['已中断', 'failure'];
  return [{
    failed:'执行失败', declined:'未获批准', interrupted:'已中断',
  }[command.status] || '无退出码', failedCommand.has(command.status) ? 'failure' : 'neutral'];
}

function commandEntry(task, context, command = task.command, latest = true) {
  if (!command?.text && !command?.output) return [];
  const id = String(command.id ?? command.text);
  const { outputs } = context.state;
  if (!outputs.has(id)) outputs.set(id, { expanded:false });
  const state = outputs.get(id);
  const update = (root, data) => {
    setText(root.querySelector('h3'), data.latest ? '最近命令' : '此前命令');
    const [label, tone] = commandStatus(data);
    const mark = root.querySelector('.command-status');
    setText(mark, label);
    mark.className = `command-status ${tone}`;
    root.classList.toggle('command-failure', tone === 'failure');
    const [input, output] = root.querySelectorAll('.raw-box');
    updateRaw(input, data.command.text || '');
    updateRaw(output, data.command.output || '');
    input.hidden = !data.command.text;
    output.hidden = !data.command.output;
  };
  return [[`command-${id}`, { command, status:task.status, latest }, data => {
    const root = section(null, 'command-block');
    const heading = el('div', null, 'section-line');
    heading.append(el('h3'), el('span', null, 'command-status'));
    root.append(heading, rawBlock('命令', true), rawBlock('输出', false, state));
    update(root, data);
    return root;
  }, update]];
}

function eventTone(event) {
  if (event.kind === 'accepted') return 'ok';
  if (event.kind === 'review' || event.kind === 'handoff_started') return 'review';
  if (['blocked', 'retry', 'delivery', 'handoff_unacknowledged'].includes(event.kind)) return 'failure';
  if (event.kind === 'command') {
    const match = /^结束\s+(-?\d+|failed|declined|interrupted)\b/.exec(event.text || '');
    if (match) return Number(match[1]) === 0 ? 'ok' : 'failure';
  }
  return 'neutral';
}

function eventRow(event) {
  const item = el('li', null, `event-row ${eventTone(event)}`);
  item.dataset.scrollAnchor = '';
  const meta = el('div', null, 'event-meta');
  const label = Object.hasOwn(eventLabels, event.kind) ? eventLabels[event.kind] : '活动';
  meta.append(el('span', null, 'event-dot'), time(event.time), el('span', label, 'event-kind'));
  const value = event.text || '';
  const technical = ['command', 'tool', 'file'].includes(event.kind);
  const body = el('div', null, 'event-body');
  body.append(el('p', value, technical ? 'event-text mono' : 'event-text'));
  if (value) {
    const actions = el('div', null, 'event-actions');
    actions.append(copyButton(value, '活动原文'));
    if (value.length > 105 || value.split('\n').length > 2) {
      const reader = button('阅读', 'text-control');
      reader.onclick = () => openReader(label + '记录', value, technical);
      actions.prepend(reader);
    }
    body.append(actions);
  }
  item.append(meta, body);
  return item;
}

function timelineEntry(events, recent = false) {
  if (!events?.length) return [];
  const latest = recent ? events.slice(-4) : events;
  const update = (root, values) => {
    const list = root.querySelector('ol');
    patch(list, withKeys(values, event => [event.time, event.kind, event.text])
      .map(([key, event]) => [key, event, eventRow]));
  };
  return [['timeline', latest, values => {
    const root = section(recent ? '最近动态' : '活动时间线', 'activity-timeline');
    root.append(el('ol', null, 'timeline'));
    update(root, values);
    return root;
  }, update]];
}

export function recordEntries(task, context) {
  const commands = task.commands?.length ? [...task.commands].reverse() : [task.command];
  return [...commands.flatMap((command, index) => commandEntry(task, context, command, index === 0)), ...timelineEntry(task.events)];
}

function recordLink(task, { showTab }) {
  if (!task.events?.length && !task.command) return [];
  return [['record-link', [task.events?.length || 0, !!task.command], ([events, command]) => {
    const root = section(null, 'record-link');
    const text = [events ? `${events} 条动态` : '', command ? '最近命令与输出' : ''].filter(Boolean);
    root.append(el('span', text.join(' · ')), tabLink('查看执行记录', 'records', showTab));
    return root;
  }]];
}

export function deliveryDiagnostic(error, label = '通知投递错误') {
  const block = el('div', null, 'delivery-error');
  const heading = el('div', null, 'section-line');
  heading.append(el('h4', label), copyButton(error, label));
  block.append(heading, el('pre', error, 'raw-inline'));
  return block;
}

function interruption(task, warnings = timeoutEntry(task)) {
  const focus = {
    blocked:'阻塞原因', waiting_user:'待回答的问题', host:`${hostLabel}正在排障`,
  }[task.status];
  const { current, result, deliveryError, status } = task;
  if (!hasText(current) && !result && !deliveryError) return [];
  return [...warnings, ['interruption', { current, result, deliveryError, status }, data => {
    const root = section(focus, 'attention-block');
    const summary = data.result?.summary;
    if (hasText(data.current)) root.append(prose(sameText(data.current, summary) ? summary : data.current));
    else if (hasText(summary)) root.append(prose(summary));
    if (hasText(data.current) && !sameText(data.current, summary)) field(root, '阻塞说明', summary);
    if (data.deliveryError) root.append(deliveryDiagnostic(data.deliveryError));
    field(root, '恢复建议', data.result?.next);
    if (!timeoutLabels.has(data.result?.timeoutReason)) field(root, '已核对', data.result?.evidence);
    return root;
  }]];
}

function timeoutEntry(task) {
  const label = timeoutLabels.get(task.result?.timeoutReason);
  if (task.status !== 'blocked' || !label) return [];
  const { timeoutMs, evidence } = task.result;
  return [['timeout', [label, timeoutMs, evidence], ([kind, limit, preserved]) => {
    const root = section(kind, 'attention-block');
    const duration = formatDuration(limit);
    if (duration) root.append(el('p', '触发阈值 ' + duration));
    if (hasText(preserved)) {
      root.append(el('h4', '已保留的中断信息'), el('pre', preserved, 'raw-inline'));
    }
    return root;
  }]];
}

function queuedEntries(task, { onSelect }) {
  return [['queue', [task.waitInfo, task.upstreams, task.current], ([wait, upstreams, current]) => {
    const root = section('等待原因', 'queue-block');
    root.append(el('p', (wait && queueLabels[wait.kind]) || current || '等待调度'));
    const blockers = wait?.blockers || [];
    const refs = new Map((upstreams || []).map(ref => [ref.id, ref]));
    if (['write_lock', 'concurrency'].includes(wait?.kind)) root.append(taskLinks(blockers, onSelect));
    else for (const ref of blockers) if (!refs.has(ref.id)) refs.set(ref.id, ref);
    if (refs.size) {
      root.append(el('h4', '前置依赖'), taskLinks([...refs.values()], onSelect));
    }
    return root;
  }]];
}

function activeStep(task) {
  const isCommand = task.command?.status === 'inProgress' && task.current && task.command.text?.startsWith(task.current);
  const isTechnical = !isCommand && /^(已处理文件 |正在修改 )/.test(task.current || '');
  return [['step', [task.status, task.current, isCommand, isTechnical], ([status, current, command, technical]) => {
    const root = section(null, 'current-step');
    const heading = el('div', null, 'section-line');
    heading.append(el('h3', '当前步骤'), stateBadge({ status }));
    const value = command ? '正在执行下方命令。' : (current || '等待更新');
    root.append(heading, el('p', value, technical ? 'raw-inline' : 'step-text'));
    if (technical) root.append(copyButton(current, '当前步骤'));
    return root;
  }]];
}

function deliveryResult(task) {
  const { status, result, current, events } = task;
  const acceptance = status === 'done' ? events?.findLast(event => event.kind === 'accepted') : null;
  if (!result && !hasText(current) && !acceptance) return [];
  return [['delivery-result', { status, result, current, acceptance }, data => {
    const { status, result, current, acceptance } = data;
    const root = section(status === 'review' ? 'Codex 已交付 · 等待验收' : 'Codex 交付', 'delivery-result');
    if (hasText(result?.summary)) root.append(prose(result.summary));
    else if (hasText(current) && !acceptance) root.append(prose(current));
    field(root, 'Codex 报告的验证结果', result?.evidence);
    field(root, '下一步', result?.next);
    field(root, '分歧与限制', result?.disagreement);
    if (acceptance) field(root, `${hostLabel}验收记录`, acceptance.text);
    return root;
  }]];
}

export function handoffEntry(task) {
  const { status, kind, delegateOrigin, delivery, handoffState, handoffReminderAt, handoffStartedAt, handoffError } = task;
  if (status !== 'review' && status !== 'blocked') return [];
  const label = handoffStartedAt && handoffState === 'retry' ? '本轮处理已中断，已安排再次提醒' :
    handoffStartedAt && handoffState === 'unacknowledged' ? '多次提醒后，本轮结果仍待处理' :
    handoffLabels[handoffState] || (delivery === 'failed' ? deliveryLabels.failed : '');
  if (!label) return [];
  const needsAttention = handoffState === 'unacknowledged' || label === deliveryLabels.failed;
  const title = status === 'blocked' || delegateOrigin ? '处理进度' : kind === 'discussion' ? '主对话审核进度' : '验收进度';
  return [['result-handoff', { title, label, needsAttention, handoffReminderAt, handoffStartedAt, handoffError }, data => {
    const root = section(data.title, data.needsAttention ? 'handoff-status attention-block' : 'handoff-status');
    root.append(el('p', data.label));
    if (data.handoffReminderAt) {
      const next = el('p', '下次提醒 · ', 'handoff-detail');
      next.append(time(data.handoffReminderAt, 'date'));
      root.append(next);
    }
    if (data.handoffStartedAt) {
      const started = el('p', '开始处理 · ', 'handoff-detail');
      started.append(time(data.handoffStartedAt, 'date'));
      root.append(started);
    }
    if (data.handoffError) root.append(deliveryDiagnostic(data.handoffError, `${hostLabel}处理错误`));
    if (data.needsAttention) root.append(el('p', '回到负责这张单的主对话，请它继续处理本轮结果。', 'handoff-detail'));
    return root;
  }]];
}

function reviewDiff(task, { showTab }) {
  if (!hasDiff(task)) return [];
  return [['review-diff', [changeSummary(task), task.diffTruncated], ([{ count, added, deleted }, truncated]) => {
    const root = section('文件改动', 'review-diff');
    const line = el('div', null, 'section-line diff-overview');
    const summary = el('p', formatCount(count) + ' 个改动文件 · ');
    summary.append(el('span', '+' + formatCount(added), 'diff-count-add'), el('span', ' / '),
      el('span', '-' + formatCount(deleted), 'diff-count-delete'));
    if (truncated) summary.append(el('span', ' · Diff 已截断'));
    line.append(summary, tabLink('查看变更 Diff', 'diff', showTab));
    root.append(line, stackedBar([{ tone:'positive', value:added }, { tone:'negative', value:deleted }]));
    return root;
  }]];
}

function worktreeAlert(task) {
  const { mergeStatus, mergeError, conflicts, worktreePath, worktreeCleanupError, worktreeReviewDelta } = task;
  if (!mergeError && !conflicts?.length && !worktreeCleanupError) return [];
  return [['worktree-alert', { mergeStatus, mergeError, conflicts, worktreePath, worktreeCleanupError, worktreeReviewDelta }, data => {
    const mergeIssue = data.mergeError || data.conflicts?.length;
    const root = section(mergeIssue ? 'Worktree ' + (mergeLabels[data.mergeStatus] || '合并异常') : 'Worktree 清理异常', 'attention-block');
    if (data.mergeError) root.append(el('p', data.mergeError, 'raw-inline'));
    if (data.mergeStatus === 'changed' && data.worktreeReviewDelta) {
      const delta = el('details');
      delta.append(el('summary', '查看与上次交付的差异'), el('pre', data.worktreeReviewDelta.diff, 'raw-inline'));
      if (data.worktreeReviewDelta.truncated) delta.append(el('p', '差异仅显示前段。'));
      root.append(delta);
    }
    if (data.conflicts?.length) {
      const files = el('ul', null, 'conflict-files');
      for (const path of data.conflicts) {
        const item = el('li');
        item.append(el('code', path));
        files.append(item);
      }
      root.append(el('h4', '冲突文件'), files);
    }
    if (data.worktreePath) {
      const path = el('p', null, 'raw-inline');
      path.append(el('code', data.worktreePath), copyButton(data.worktreePath, '任务工作树路径'));
      root.append(path);
    }
    if (mergeIssue) root.append(el('p', data.conflicts?.length
      ? `请${hostLabel}检查冲突文件及任务 Worktree，处理后重新验收。`
      : `请${hostLabel}检查合并错误，处理后重新验收。`));
    if (data.worktreeCleanupError) root.append(el('p', data.worktreeCleanupError, 'raw-inline'));
    return root;
  }]];
}

export function taskOverviewEntry(task) {
  const { model, effort, turns, usage, contextTokens, modelUsage, durationMs, difficulty, kind, status, delegateOrigin } = task;
  return ['task-overview', { model, effort, turns, usage, contextTokens, modelUsage, durationMs, difficulty, kind, status, delegateOrigin }, data => {
    const root = section('数据概览', 'task-overview');
    root.append(taskOverview(data));
    return root;
  }];
}

export function overviewEntries(task, context) {
  const goal = (rendered = false) => goalEntry(task.goal, { ...context, tab:'goal', preview:true, rendered });
  const overview = [...worktreeAlert(task), ...timeoutEntry(task), taskOverviewEntry(task)];
  if (running.has(task.status)) {
    return [...overview, ...activeStep(task), ...commandEntry(task, context), ...timelineEntry(task.events, true), ...goal()];
  }
  if (task.status === 'review' || task.status === 'done') {
    return [...overview, ...handoffEntry(task), ...deliveryResult(task), ...reviewDiff(task, context), ...recordLink(task, context)];
  }
  if (interrupted.has(task.status)) {
    return [...overview, ...handoffEntry(task), ...interruption(task, []), ...commandEntry(task, context), ...recordLink(task, context)];
  }
  if (task.status === 'queued') return [...overview, ...queuedEntries(task, context), ...goal(true)];
  return [
    ...overview,
    ...(hasText(task.current) ? [['current', task.current, value => {
      const root = section('任务状态');
      root.append(el('p', value, 'step-text'));
      return root;
    }]] : []),
    ...recordLink(task, context),
    ...goal(),
  ];
}

function diagnosticField([label, value, type]) {
  const row = el('div');
  const description = el('dd');
  const text = type === 'time' ? time(value, 'exact') : el(type === 'raw' ? 'code' : 'span', value);
  description.append(text);
  if (type === 'raw') description.append(copyButton(value, label));
  row.append(el('dt', label), description);
  return row;
}

function patchFields(list, values) {
  patch(list, values.filter(([, value]) => value != null && value !== '')
    .map(data => [data[0], data, diagnosticField]));
}

function telemetryEntries({ usage, contextTokens, modelUsage }) {
  function update(root, [totals, context, models]) {
    const fields = usageFields(totals, context);
    const rows = usageModels(models);
    const fieldsList = values => {
      const list = el('dl', null, 'diagnostic-list');
      patchFields(list, values);
      return list;
    };
    patch(root, [
      ['title', true, () => el('h3', '模型用量')],
      ...(fields.length ? [['fields', fields, fieldsList, patchFields]]
        : [['empty', true, () => el('p', '暂无 token 用量。', 'stat-note')]]),
      ...(rows.length ? [['models-title', true, () => el('h4', '按模型明细')]] : []),
      ...rows.map(([id, name, values]) => ['model-' + id, values, data => {
        const model = el('details', null, 'model-usage');
        model.append(el('summary', name), fieldsList(data));
        return model;
      }, (model, data) => patchFields(model.querySelector('dl'), data)]),
    ]);
  }
  return [['usage', [usage, contextTokens, modelUsage], data => {
    const root = section(null, 'task-usage');
    update(root, data);
    return root;
  }, update]];
}

export function diagnosticEntries(task, { onSelect }) {
  const completed = task.status === 'done' && task.events?.findLast(event => event.kind === 'accepted')?.time;
  const entries = [...timeoutEntry(task), ...worktreeAlert(task), ...telemetryEntries(task)];
  const values = [
    ['任务 ID', task.id, 'raw'], ['Codex 会话', task.sessionName, 'raw'], ['线程 ID', task.threadId, 'raw'], ['轮次 ID', task.turnId, 'raw'],
    ['完整模型 ID', task.model, 'raw'], ['执行主机', task.host || '本机'], ['工作目录', task.executionCwd || task.cwd, 'raw'],
    ['创建时间', task.created, 'time'], ['更新时间', task.updated, 'time'], ['完成时间', completed || '', 'time'],
    ['开始执行', task.startedAt, 'time'], ['结束执行', task.finishedAt, 'time'],
    [running.has(task.status) ? '已结束的执行耗时' : '执行耗时', formatDuration(task.durationMs)], ['执行轮次', task.turns],
    ['任务模式', modeLabel(task)], ['沙盒模式', task.sandbox, 'raw'], ['审批策略', task.approvalPolicy, 'raw'],
    ['目录写锁', task.holdsWriteLock ? '持有' : '未持有'],
  ];
  if (task.kind === 'discussion') values.push(['讨论控制权', task.awaitingDelegate ? '等待子代理认领'
    : task.delegateOrigin ? '子代理代聊' : '主对话']);
  if (task.worktree) values.push(
    ['目标分支或分离提交', task.worktreeTarget?.ref || task.worktreeTarget?.head, 'raw'],
    ['本次交付树', task.deliveryTree, 'raw'], ['验收操作', task.worktreeAcceptance?.id, 'raw'],
    ['验收操作状态', ({ running:'合并中', done:'已完成', failed:'需要处理', superseded:'已生成新交付', manual:'恢复副本需人工核查' })[task.worktreeAcceptance?.status], 'raw'],
    ['工作树路径', task.worktreePath, 'raw'], ['工作树分支', task.worktreeBranch, 'raw'], ['起始提交', task.baseCommit, 'raw'],
    ['工作树合并', mergeLabels[task.mergeStatus] || '待验收'],
    ['保留期内的验收归档', task.worktreeArchive, 'raw'], ['工作树清理时间', task.worktreeCleanedAt, 'time'],
  );
  entries.push(['metadata', values, data => {
    const root = section('任务信息', 'task-metadata');
    const list = el('dl', null, 'diagnostic-list');
    patchFields(list, data);
    root.append(list);
    return root;
  }, (root, data) => patchFields(root.querySelector('dl'), data)]);
  if (task.upstreams?.length || task.downstreams?.length) {
    entries.push(['dependencies', [task.upstreams, task.downstreams], ([before, after]) => {
      const root = section('依赖关系', 'task-dependencies');
      for (const [label, refs] of [['前置任务', before], ['后续任务', after]]) {
        if (!refs?.length) continue;
        root.append(el('h4', label), taskLinks(refs, onSelect));
      }
      return root;
    }]);
  }
  const { delivery, noticeId, deliveryError, handoffState, handoffReminderAt, handoffStartedAt, handoffError } = task;
  if (delivery || noticeId || deliveryError || handoffState || handoffStartedAt || handoffError) {
    const values = [
      ['结果通知', deliveryLabels[delivery] || delivery], ['通知 ID', noticeId, 'raw'],
      ['负责对话', handoffLabels[handoffState]], ['下次提醒', handoffReminderAt, 'time'],
      ['开始处理', handoffStartedAt, 'time'],
    ];
    entries.push(['delivery', [values, deliveryError, handoffError], ([fields, transportError, processingError]) => {
      const root = section('通知与处理', 'delivery-diagnostics');
      const list = el('dl', null, 'diagnostic-list');
      patchFields(list, fields);
      if (list.childElementCount) root.append(list);
      if (transportError) root.append(deliveryDiagnostic(transportError));
      if (processingError) root.append(deliveryDiagnostic(processingError, `${hostLabel}处理错误`));
      return root;
    }]);
  }
  return entries;
}

export { interruption };
