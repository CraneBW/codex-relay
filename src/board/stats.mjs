import { astra, difficulties, luna, modelName, sol, terra } from '../models.mjs';
import { $, difficultyLabels, el, formatCount, formatDuration, patch, setText } from './ui.mjs';

const models = [astra, sol, terra, luna];
const keysWithExtras = (keys, data) => [...keys, ...Object.keys(data).filter(key => !keys.includes(key))];
const modelLabel = id => id === 'unknown' ? '未知模型' : modelName(id);
const tokenFields = [
  ['总 token', 'totalTokens'], ['输入 token', 'inputTokens'], ['缓存命中', 'cachedInputTokens'],
  ['缓存写入', 'cacheWriteInputTokens'], ['输出 token', 'outputTokens'], ['推理 token', 'reasoningOutputTokens'],
];

export function usageFields(usage = {}) {
  const fields = tokenFields.filter(([, key]) => usage[key] != null).map(([label, key]) => [label, formatCount(usage[key])]);
  const window = usage.modelContextWindow;
  if (window > 0) {
    const share = new Intl.NumberFormat('zh-CN', { style:'percent', maximumFractionDigits:2 })
      .format((usage.totalTokens ?? 0) / window);
    fields.push(['上下文窗口占比', `${share}（累计 token ÷ 最近窗口 ${formatCount(window)}）`]);
  }
  return fields;
}

export function usageModels(modelUsage = {}) {
  return Object.entries(modelUsage).map(([id, data]) => [id, modelLabel(id), [
    ['执行轮次', formatCount(data.turns)], ['执行耗时', formatDuration(data.durationMs)], ...usageFields(data.usage),
  ]]);
}

function statsTotals(stats) {
  const list = el('dl', null, 'stats-totals');
  for (const [label, value] of [
    ['任务数', formatCount(stats.total)], ['总耗时', formatDuration(stats.durationMs)], ['总 token', formatCount(stats.usage?.totalTokens)],
  ]) {
    const item = el('div');
    item.append(el('dt', label), el('dd', value));
    list.append(item);
  }
  return list;
}

function distribution(title, entries) {
  const group = el('div', null, 'stat-distribution');
  const list = el('ul', null, 'stat-tags');
  for (const label of entries) list.append(el('li', label));
  group.append(el('strong', title), list);
  return group;
}

function difficultyCounts(data, all) {
  const counts = { ...data };
  if ('complex' in counts) {
    counts.standard = (counts.standard ?? 0) + counts.complex;
    delete counts.complex;
  }
  return keysWithExtras(all ? difficulties : [], counts)
    .map(key => `${key === 'unknown' ? difficultyLabels.unknown : key} ${formatCount(counts[key])}`);
}

export function graphStats(stats) {
  const root = el('div');
  root.append(statsTotals(stats));
  const { models:byModel = {}, difficulties:byDifficulty = {} } = stats;
  if (Object.keys(byModel).length) root.append(distribution('模型',
    keysWithExtras(models, byModel).filter(id => byModel[id]).map(id => `${modelLabel(id)} ${formatCount(byModel[id].tasks)}`)));
  if (Object.keys(byDifficulty).length) root.append(distribution('难度', difficultyCounts(byDifficulty, false)));
  return root;
}

export function boardStats(stats) {
  const root = el('div', null, 'stats-content');
  root.append(statsTotals(stats));
  const table = el('table', null, 'stats-models');
  table.append(el('caption', '按模型统计'));
  const head = el('thead'), labels = el('tr');
  for (const text of ['模型', '任务数', '总 token', '耗时']) {
    const label = el('th', text);
    label.scope = 'col';
    labels.append(label);
  }
  head.append(labels);
  const body = el('tbody'), byModel = stats.models ?? {};
  for (const id of keysWithExtras(models, byModel)) {
    const { tasks, usage, durationMs = 0 } = byModel[id] ?? {};
    const row = el('tr'), label = el('th', modelLabel(id));
    label.scope = 'row';
    row.append(label, el('td', formatCount(tasks)), el('td', formatCount(usage?.totalTokens)), el('td', formatDuration(durationMs)));
    body.append(row);
  }
  table.append(head, body);
  const scroll = el('div', null, 'table-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', '各模型用量与耗时');
  scroll.append(table);
  root.append(scroll, distribution('按难度统计', difficultyCounts(stats.difficulties, true)),
    el('p', '耗时按轮次累加。切换过模型的任务会计入用过的各模型。', 'stat-note'));
  return root;
}

export function createStatsDialog() {
  const dialog = $('stats'), toggle = $('stats-toggle'), scope = $('stats-scope'), content = $('stats-content');
  let stats, filtered = false;
  function paint() {
    const data = stats?.[filtered ? scope.value : 'global'];
    patch(content, data ? [['stats', data, boardStats]] : []);
  }
  toggle.onclick = () => { paint(); dialog.showModal(); };
  $('stats-close').onclick = () => dialog.close();
  scope.onchange = paint;
  return (data, hasFilters) => {
    stats = data;
    if (filtered !== hasFilters) scope.value = hasFilters ? 'filtered' : 'global';
    filtered = hasFilters;
    toggle.hidden = !stats;
    $('stats-scope-label').hidden = !filtered;
    setText($('stats-title'), filtered ? '任务统计' : '全部任务统计');
    if (dialog.open) paint();
  };
}
