import { difficulties, discussionModels, effortName, luna, modelName, sol, terra } from '../models.mjs';
import {
  $, difficultyLabels, el, formatCount, formatDuration, formatPercent, formatTokens, interrupted, labels,
  modelClass, patch, running, setText, statusLabel, svg,
} from './ui.mjs';

const models = [...discussionModels, sol, terra, luna];
const keysWithExtras = (keys, data) => [...keys, ...Object.keys(data).filter(key => !keys.includes(key))];
const modelLabel = id => !id || id === 'unknown' ? '未知模型' : modelName(id);
const tokenFields = [
  ['总 token', 'totalTokens'], ['输入 token', 'inputTokens'], ['缓存命中', 'cachedInputTokens'],
  ['缓存写入', 'cacheWriteInputTokens'], ['输出 token', 'outputTokens'], ['推理 token', 'reasoningOutputTokens'],
];

function cacheInput({ inputTokens, cachedInputTokens }) {
  if (!Number.isFinite(inputTokens) || !Number.isFinite(cachedInputTokens) ||
      inputTokens < 0 || cachedInputTokens < 0) return null;
  return cachedInputTokens > inputTokens ? cachedInputTokens + inputTokens : inputTokens;
}

export function cacheHitRate(usage = {}) {
  const input = cacheInput(usage);
  return input > 0 ? usage.cachedInputTokens / input : null;
}

function tokenParts(usage) {
  const { cachedInputTokens = 0, cacheWriteInputTokens = 0, outputTokens = 0, reasoningOutputTokens = 0 } = usage;
  const input = cacheInput(usage) ?? usage.inputTokens ?? 0;
  const parts = [
    { label:'缓存命中', tone:'cache-hit', value:cachedInputTokens },
    { label:'未命中输入', tone:'input', value:Math.max(0, input - cachedInputTokens - cacheWriteInputTokens) },
    { label:'缓存写入', tone:'cache-write', value:cacheWriteInputTokens },
    { label:'常规输出', tone:'output', value:Math.max(0, outputTokens - reasoningOutputTokens) },
    { label:'推理思考', tone:'reasoning', value:reasoningOutputTokens },
  ];
  const remainder = (usage.totalTokens ?? 0) - sumValues(parts);
  if (remainder > 0) parts.push({ label:'未细分', tone:'neutral', value:remainder });
  return parts;
}

const sumValues = parts => parts.reduce((sum, { value }) => sum + value, 0);
const exactCount = (node, value) => { node.title = formatCount(value); return node; };
const tokenDetails = (usage, format) => [
  ['输入', usage.inputTokens], ['输出', usage.outputTokens], ['推理', usage.reasoningOutputTokens],
].map(([label, value]) => label + ' ' + format(value)).join(' · ');

function cards(items) {
  const list = el('dl', null, 'stat-kpis');
  for (const { label, value, detail, title, tone } of items) {
    const card = el('div', null, 'stat-kpi');
    const number = el('dd', null, 'stat-value' + (tone ? ' ' + tone : ''));
    number.append(el('span', value));
    if (title) number.title = title;
    if (detail) number.append(el('span', detail, 'stat-caption'));
    card.append(el('dt', label), number);
    list.append(card);
  }
  return list;
}

function tokenCards(usage) {
  const input = cacheInput(usage);
  const rate = cacheHitRate(usage);
  return [{
    label:'总 Token', value:formatTokens(usage.totalTokens),
    detail:tokenDetails(usage, formatTokens),
    title:`总 Token ${formatCount(usage.totalTokens)} · ${tokenDetails(usage, formatCount)}`,
  }, {
    label:'缓存命中率', value:formatPercent(rate),
    detail:rate == null ? '暂无缓存用量' : `命中 ${formatTokens(usage.cachedInputTokens)} / 输入 ${formatTokens(input)}`,
    title:rate == null ? '' : `命中 ${formatCount(usage.cachedInputTokens)} / 输入 ${formatCount(input)}` +
      (input > usage.inputTokens ? `（含缓存命中，原输入 ${formatCount(usage.inputTokens)}）` : ''),
  }];
}

function legend(parts, format = formatCount) {
  const list = el('ul', null, 'stat-legend');
  for (const { label, tone, value } of parts) {
    const item = el('li');
    item.append(el('span', null, 'stat-swatch ' + tone), el('span', label),
      exactCount(el('strong', format(value)), value));
    list.append(item);
  }
  return list;
}

function rectangles(parts, x, y, width, height, maximum) {
  const bars = [];
  for (const { tone, value } of parts) {
    if (!(value > 0)) continue;
    const length = width * value / maximum;
    bars.push(svg('rect', { class:'stat-fill ' + tone, x, y, width:length, height }));
    x += length;
  }
  return bars;
}

export function stackedBar(parts, maximum = sumValues(parts)) {
  const track = svg('svg', { class:'stat-track', viewBox:'0 0 100 10', preserveAspectRatio:'none', 'aria-hidden':'true' });
  if (maximum > 0) track.append(...rectangles(parts, 0, 0, 100, 10, maximum));
  return track;
}

function contextOccupancy(window, tokens) {
  if (!(window > 0)) return null;
  const capacity = `窗口容量 ${formatCount(window)}`;
  if (!Number.isFinite(tokens) || tokens < 0) return { share: null, note: `未记录单次上下文 · ${capacity}` };
  return { share: tokens / window, note: `最近上下文 ${formatCount(tokens)} ÷ ${capacity}` };
}

export function taskOverview(task) {
  const usage = task.usage ?? {};
  const root = el('div', null, 'task-data');
  const model = {
    label:'模型', value:modelLabel(task.model), tone:modelClass(task.model), title:task.model,
    detail:[effortName(task.effort), formatCount(task.turns) + ' 轮', Object.keys(task.modelUsage ?? {}).length > 1 && '含多模型切换']
      .filter(Boolean).join(' · '),
  };
  const taskType = task.difficulty ? difficultyLabels[task.difficulty] ?? task.difficulty
    : task.kind === 'discussion' ? '科研讨论' : '';
  const elapsed = {
    label:'执行耗时', value:formatDuration(task.durationMs) || '—',
    detail:[statusLabel(task), taskType].filter(Boolean).join(' · '),
    title:task.durationMs == null ? '' : formatCount(task.durationMs) + ' 毫秒',
  };
  root.append(cards([model, ...tokenCards(usage), elapsed]));
  const parts = tokenParts(usage);
  if (sumValues(parts) > 0) {
    const mix = el('div', null, 'stat-compact');
    mix.append(el('h4', 'Token 构成'), stackedBar(parts), legend(parts, formatTokens));
    root.append(mix);
  } else root.append(el('p', '暂无 Token 用量', 'stat-note'));
  const occupancy = contextOccupancy(usage.modelContextWindow, task.contextTokens);
  if (occupancy) {
    const { share, note } = occupancy;
    const tone = share >= 0.85 ? 'negative' : share >= 0.65 ? 'warning' : 'accent';
    const context = el('div', null, 'stat-compact');
    const header = el('div', null, 'stat-heading');
    header.append(el('h4', '上下文窗口'), el('strong', formatPercent(share), share == null ? 'stat-text' : 'stat-text ' + tone));
    context.append(header);
    if (share != null) context.append(stackedBar([{ tone, value:Math.min(share, 1) }], 1));
    context.append(el('p', note, 'stat-note'));
    root.append(context);
  }
  return root;
}

export function usageFields(usage = {}, contextTokens) {
  const fields = tokenFields.filter(([, key]) => usage[key] != null).map(([label, key]) => [label, formatCount(usage[key])]);
  const occupancy = contextOccupancy(usage.modelContextWindow, contextTokens);
  if (occupancy) fields.push(['上下文窗口占比', `${formatPercent(occupancy.share)}（${occupancy.note}）`]);
  return fields;
}

export function usageModels(modelUsage = {}) {
  return Object.entries(modelUsage).map(([id, data]) => [id, modelLabel(id), [
    ['执行轮次', formatCount(data.turns)], ['执行耗时', formatDuration(data.durationMs)], ...usageFields(data.usage, data.contextTokens),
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

function difficultyCounts(data, keys = []) {
  const counts = { ...data };
  if ('complex' in counts) {
    counts.standard = (counts.standard ?? 0) + counts.complex;
    delete counts.complex;
  }
  return keysWithExtras(keys, counts).map(key => [key, counts[key] ?? 0]);
}

export function graphStats(stats) {
  const root = el('div');
  root.append(statsTotals(stats));
  const { models:byModel = {}, difficulties:byDifficulty = {} } = stats;
  if (Object.keys(byModel).length) root.append(distribution('模型',
    keysWithExtras(models, byModel).filter(id => byModel[id]).map(id => `${modelLabel(id)} ${formatCount(byModel[id].tasks)}`)));
  if (Object.keys(byDifficulty).length) root.append(distribution('难度', difficultyCounts(byDifficulty)
    .map(([key, count]) => `${key === 'unknown' ? difficultyLabels.unknown : key} ${formatCount(count)}`)));
  return root;
}

const modelTokens = model => model.usage?.totalTokens ?? 0;

function boardKpis(stats) {
  const byStatus = Object.entries(stats.statuses ?? {});
  const count = match => byStatus.reduce((total, [status, value]) => total + (match(status) ? value : 0), 0);
  const done = stats.statuses?.done ?? 0;
  const attention = count(status => status === 'review' || interrupted.has(status));
  const active = count(status => running.has(status));
  const queued = stats.statuses?.queued ?? 0;
  const taskDetail = [`已完成 ${formatCount(done)}`, `待关注 ${formatCount(attention)}`, `进行中 ${formatCount(active)}`];
  if (queued) taskDetail.push(`排队 ${formatCount(queued)}`);
  const usage = stats.usage ?? {};
  const models = Object.entries(stats.models ?? {});
  const [primary, model] = models.sort((a, b) => modelTokens(b[1]) - modelTokens(a[1]) || b[1].tasks - a[1].tasks)[0] ?? [];
  const turns = models.reduce((sum, [, value]) => sum + (value.turns ?? 0), 0);
  return cards([{
    label:'任务总数', value:formatCount(stats.total), detail:taskDetail.join(' · '),
  }, ...tokenCards(usage), {
    label:'主用模型', value:primary ? modelLabel(primary) : '—', tone:modelClass(primary),
    detail:[model && (modelTokens(model) && usage.totalTokens
      ? 'Token 占比 ' + formatPercent(modelTokens(model) / usage.totalTokens)
      : '覆盖 ' + formatCount(model.tasks) + ' 个任务'),
    '总耗时 ' + (formatDuration(stats.durationMs) || '—'), formatCount(turns) + ' 轮'].filter(Boolean).join(' · '),
    title:stats.durationMs == null ? '' : '总耗时 ' + formatCount(stats.durationMs) + ' 毫秒 · ' + formatCount(turns) + ' 轮',
  }]);
}

const panel = (title, ...children) => {
  const section = el('section', null, 'stat-panel');
  section.append(el('h3', title), ...children);
  return section;
};

function niceStep(peak) {
  const target = Math.max(1, peak / 4);
  const scale = 10 ** Math.floor(Math.log10(target));
  const factor = [1, 2, 2.5, 5, 10].find(value => value * scale >= target);
  return Math.ceil(factor * scale);
}

function trendChart(timeline, metric) {
  if (!timeline.length) return el('p', '当前范围暂无按日统计。', 'stat-note');
  const tasks = metric === 'tasks';
  const root = el('div', null, 'stat-trend');
  const scroll = el('div', null, 'trend-scroll');
  const summary = el('p', null, 'trend-detail');
  const bottom = 119, height = 100;
  const columns = timeline.map(day => tasks ? [{ tone:'accent', value:day.total }] : tokenParts(day.usage));
  const peak = Math.max(...columns.map(sumValues), 1);
  const step = niceStep(peak);
  const ticks = Math.ceil(peak / step);
  const maximum = ticks * step;
  const format = tasks ? formatCount : formatTokens;
  const tickLabels = Array.from({ length:ticks + 1 }, (_, index) => format(step * index));
  // Allow up to 8 SVG units per character at the axis's 10px monospace font size.
  const left = Math.max(64, Math.max(...tickLabels.map(label => label.length)) * 8 + 14);
  const width = left + Math.max(262, timeline.length * 40 + 4);
  const plot = svg('svg', { class:'trend-chart', width, viewBox:`0 0 ${width} 148`,
    role:'group', 'aria-label':tasks ? '每日任务数' : '每日 Token 用量' });
  const axes = svg('g', { 'aria-hidden':'true' });
  for (const [i, label] of tickLabels.entries()) {
    const y = bottom - height * i / ticks;
    axes.append(svg('line', { x1:left - 2, x2:width - 4, y1:y, y2:y, class:'trend-grid' }),
      svg('text', { x:left - 7, y:y + 3, 'text-anchor':'end', class:'trend-axis' }, label));
  }
  plot.append(axes);
  const slot = (width - left - 4) / timeline.length;
  const barWidth = Math.min(30, slot * 0.7);
  for (const [index, day] of timeline.entries()) {
    const center = left + slot * (index + 0.5);
    const x = center - barWidth / 2;
    const detail = `${day.date} · ${formatCount(day.total)} 个任务 · ${formatCount(day.usage.totalTokens)} Token · 缓存命中率 ${formatPercent(cacheHitRate(day.usage))}`;
    const group = svg('g', { class:'trend-day', tabindex:0, role:'img', 'aria-label':detail });
    group.append(svg('title', {}, detail));
    let y = bottom;
    for (const { tone, value } of columns[index]) {
      if (!(value > 0)) continue;
      const size = value / maximum * height;
      y -= size;
      group.append(svg('rect', { x, y, width:barWidth, height:size, class:'stat-fill ' + tone }));
    }
    group.append(svg('rect', { x:center - slot / 2 + 2, y:14, width:slot - 4, height:bottom - 14,
      rx:3, class:'trend-hit' }));
    plot.append(group, svg('text', { x:center, y:134, 'text-anchor':'middle', class:'trend-axis', 'aria-hidden':'true' },
      day.date.slice(5)));
    const inspect = () => setText(summary, detail);
    group.addEventListener('focus', inspect);
    group.addEventListener('mouseenter', inspect);
    if (index === timeline.length - 1) inspect();
  }
  scroll.append(plot);
  root.append(scroll, summary);
  if (!tasks) {
    const parts = new Map(tokenParts({}).map(part => [part.tone, part]));
    for (const column of columns) {
      for (const part of column) {
        if (!parts.has(part.tone)) parts.set(part.tone, { ...part, value:0 });
        parts.get(part.tone).value += part.value;
      }
    }
    root.append(legend(parts.values(), formatTokens));
  }
  return root;
}

function tokenDonut(usage) {
  const parts = tokenParts(usage);
  const total = sumValues(parts);
  if (!total) return panel('Token 构成', el('p', '暂无 Token 用量。', 'stat-note'));
  const ring = svg('svg', { class:'stat-donut', viewBox:'0 0 100 100', 'aria-hidden':'true' });
  const circle = { cx:50, cy:50, r:38, pathLength:100 };
  ring.append(svg('circle', { ...circle, class:'donut-track' }));
  let offset = 0;
  for (const { tone, value } of parts) {
    if (!(value > 0)) continue;
    const percent = value / total * 100;
    ring.append(svg('circle', { ...circle, class:'donut-segment ' + tone, transform:'rotate(-90 50 50)',
      'stroke-dasharray':`${percent} ${100 - percent}`, 'stroke-dashoffset':-offset }));
    offset += percent;
  }
  ring.append(svg('text', { x:50, y:50, 'text-anchor':'middle', 'dominant-baseline':'central', class:'donut-total' }, formatTokens(total)));
  ring.append(svg('title', {}, formatCount(total) + ' Token'));
  const body = el('div', null, 'donut-body');
  body.append(ring, legend(parts, formatTokens));
  return panel('Token 构成', body);
}

const statusTones = { done:'done', review:'review', blocked:'negative', waiting_user:'warning', host:'host',
  running:'positive', starting:'starting', stopping:'stopping', queued:'queued', cancelled:'cancelled' };
function statusChart(statuses) {
  const parts = keysWithExtras(Object.keys(labels), statuses).filter(key => statuses[key] > 0).map(key => ({
    label:Object.hasOwn(labels, key) ? labels[key] : key,
    tone:Object.hasOwn(statusTones, key) ? statusTones[key] : 'neutral',
    value:statuses[key],
  }));
  return panel('状态分布', ...(parts.length ? [stackedBar(parts), legend(parts)] : [el('p', '暂无任务。', 'stat-note')]));
}

function metricBar(label, tone, value, maximum, text, title) {
  const line = el('div', null, 'metric-bar');
  const header = el('div', null, 'stat-heading');
  const number = el('strong', text);
  if (title) number.title = title;
  header.append(el('span', label), number);
  line.append(header, stackedBar([{ tone, value }], maximum));
  return line;
}

function difficultyChart(difficulty) {
  const counts = difficultyCounts(difficulty, difficulties);
  const max = Math.max(...counts.map(([, value]) => value), 0);
  const bars = el('div', null, 'difficulty-bars');
  for (const [key, value] of counts) {
    const label = Object.hasOwn(difficultyLabels, key) ? difficultyLabels[key] : key;
    bars.append(metricBar(label, 'accent', value, max, formatCount(value)));
  }
  return panel('难度分布', bars);
}

function modelComparison(stats, byModel, ids) {
  if (!ids.length) return el('p', '暂无模型用量。', 'stat-note');
  const list = el('ul', null, 'model-comparison');
  const maxTasks = Math.max(...ids.map(id => byModel[id].tasks ?? 0));
  const maxDuration = Math.max(...ids.map(id => byModel[id].durationMs ?? 0));
  for (const id of ids) {
    const { tasks = 0, durationMs = 0, usage = {} } = byModel[id];
    const total = stats.usage?.totalTokens ?? 0;
    const share = total > 0 ? modelTokens(byModel[id]) / total : null;
    const cache = cacheHitRate(usage);
    const tone = modelClass(id);
    const item = el('li');
    const meters = el('div', null, 'model-meters');
    meters.append(metricBar('Token 占比', tone, share, 1, formatPercent(share), formatCount(usage.totalTokens) + ' Token'),
      metricBar('缓存命中率', 'cache-hit', cache, 1, formatPercent(cache)),
      metricBar('任务数', tone, tasks, maxTasks, formatCount(tasks)),
      metricBar('耗时', tone, durationMs, maxDuration, formatDuration(durationMs), formatCount(durationMs) + ' 毫秒'));
    item.append(el('h4', modelLabel(id), 'stat-text ' + tone), meters);
    list.append(item);
  }
  return list;
}

function modelTable(byModel, ids) {
  const table = el('table', null, 'stats-models');
  table.append(el('caption', '按模型统计'));
  const head = el('thead'), labels = el('tr');
  for (const text of ['模型', '任务数', '总 Token', '缓存命中率', '耗时']) {
    const label = el('th', text);
    label.scope = 'col';
    labels.append(label);
  }
  head.append(labels);
  const body = el('tbody');
  for (const id of ids) {
    const { tasks, usage = {}, durationMs = 0 } = byModel[id] ?? {};
    const row = el('tr'), label = el('th', modelLabel(id), 'stat-text ' + modelClass(id));
    label.scope = 'row';
    row.append(label, el('td', formatCount(tasks)), exactCount(el('td', formatTokens(usage.totalTokens)), usage.totalTokens),
      el('td', formatPercent(cacheHitRate(usage))), el('td', formatDuration(durationMs)));
    body.append(row);
  }
  table.append(head, body);
  const scroll = el('div', null, 'table-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', '各模型用量与耗时');
  scroll.append(table);
  return scroll;
}

function boardDistributions(stats) {
  const root = el('div', null, 'stat-breakdowns');
  const distribution = el('div', null, 'stat-distribution-grid');
  const activity = el('div', null, 'stat-breakdowns');
  const byModel = stats.models ?? {};
  const ids = keysWithExtras(models, byModel);
  activity.append(statusChart(stats.statuses ?? {}), difficultyChart(stats.difficulties ?? {}));
  distribution.append(tokenDonut(stats.usage ?? {}), activity);
  root.append(distribution, panel('模型对比', modelComparison(stats, byModel, ids.filter(id => byModel[id])),
    modelTable(byModel, ids), el('p', '耗时按轮次累加。使用多个模型的任务会计入各模型。', 'stat-note')));
  return root;
}

export function createStatsDialog() {
  const dialog = $('stats'), toggle = $('stats-toggle'), scope = $('stats-scope'), metric = $('stats-metric');
  const summary = $('stats-summary'), trend = $('stats-trend'), content = $('stats-content');
  let stats, filtered = false;
  const selectedScope = () => filtered ? scope.value : 'global';
  function paintTrend() {
    patch(trend, [['trend', [stats?.timeline?.[selectedScope()] ?? [], metric.value], ([days, view]) => trendChart(days, view)]]);
  }
  function paint() {
    const data = stats?.[selectedScope()];
    patch(summary, data ? [['summary', data, boardKpis]] : []);
    paintTrend();
    patch(content, data ? [['stats', data, boardDistributions]] : []);
  }
  toggle.onclick = () => { paint(); dialog.showModal(); };
  $('stats-close').onclick = () => dialog.close();
  scope.onchange = paint;
  metric.onchange = paintTrend;
  return (data, hasFilters) => {
    if (stats && data === stats && filtered === hasFilters) return;
    stats = data;
    if (filtered !== hasFilters) scope.value = hasFilters ? 'filtered' : 'global';
    filtered = hasFilters;
    toggle.hidden = !stats;
    $('stats-scope-label').hidden = !filtered;
    setText($('stats-title'), filtered ? '任务统计' : '全部任务统计');
    if (dialog.open) paint();
  };
}
