import { button, el, hostLabel, interrupted, patch, plainPreview, queueText, stateBadge, statusLabel, time, withKeys } from './ui.mjs';
import { field, handoffEntry, hasText, interruption, section, taskOverviewEntry } from './content.mjs';
import { prose } from './markdown.mjs';
import { acceptedDiscussionConclusion, astraSpeaker, discussionActor } from '../discussion.mjs';

const speakers = { main:`${hostLabel} · 主对话`, subagent:`${hostLabel} · 子代理`, astra:'Astra' };
function actorOf(message) {
  const actor = discussionActor(message);
  return Object.hasOwn(speakers, actor) ? actor : 'main';
}
const speakerName = (actor, speaker) => actor === 'astra' && speaker ? speaker : speakers[actor];
const speakerBadge = (actor, speaker) => el('span', speakerName(actor, speaker), `model-badge model-${actor}`);
const letters = new Intl.NumberFormat('zh-CN');
const characters = text => [...text.replace(/\s/g, '')].length;

export function getRounds(task) {
  const messages = task.discussion || [];
  const final = Object.hasOwn(task, 'discussionConclusion') ? task.discussionConclusion : acceptedDiscussionConclusion(task);
  const replies = final ? messages.filter((message, index) => {
    if (final.messageKey) return message.messageKey !== final.messageKey;
    // Old workers expose the acceptance event and transcript separately, without message keys.
    const closing = !message.messageKey && !task.discussionOffset && index === messages.length - 1 &&
      actorOf(message) === actorOf(final) && message.body === final.body;
    return !closing;
  }) : messages;
  const rounds = [];
  const keys = withKeys(replies, message => message.messageKey ?? [message.at, actorOf(message), message.body.slice(0, 80)]);
  for (const [key, message] of keys) {
    if (!rounds.length || actorOf(message) !== 'astra') rounds.push({ key, messages:[] });
    rounds.at(-1).messages.push([key, message]);
  }
  return { rounds, final, capped:task.discussionTruncated ?? messages.length >= 8, count:replies.length };
}

function speakerCard(actor, speaker, at) {
  const article = el('article', null, `message speaker-${actor}`);
  article.dataset.scrollAnchor = '';
  const head = el('header', null, 'message-head');
  head.append(speakerBadge(actor, speaker));
  if (at) head.append(time(at));
  article.append(head);
  return article;
}

function messageBody(message, repeated = false) {
  const article = speakerCard(actorOf(message), message.speaker, message.at);
  if (repeated) {
    const source = el('details', null, 'message-source');
    source.append(el('summary', '查看原始发言'), prose(message.body));
    article.append(source);
  } else article.append(prose(message.body));
  return article;
}

function consensusEntry(task, final, showEmpty) {
  const entries = [];
  if (final) entries.push(['consensus', final, closing => {
    const actor = actorOf(closing);
    const root = section(actor === 'main' ? '主对话最终定论' : speakerName(actor, closing.speaker) + ' 的结论', 'consensus');
    root.append(messageBody(closing));
    return root;
  }]);
  const result = task.result;
  if ([result?.summary, result?.disagreement, result?.evidence, result?.next].some(hasText)) {
    entries.push([final ? 'discussion-outcome' : 'consensus', [result, astraSpeaker(task)], ([outcome, speaker]) => {
      // Relay also records operational interruptions in result. Astra replies use the discussion schema.
      const interruptedRun = outcome.outcome === 'blocked' && outcome.disagreement === undefined;
      const root = section(interruptedRun ? '讨论中断记录' : speaker + ' 的本轮意见', 'consensus');
      const body = interruptedRun ? root : speakerCard('astra', speaker);
      if (hasText(outcome.summary)) body.append(prose(outcome.summary));
      field(body, '核心分歧', outcome.disagreement);
      field(body, '关键依据', outcome.evidence);
      field(body, '后续检验与行动', outcome.next);
      if (body !== root) root.append(body);
      return root;
    }]);
  }
  return entries.length || !showEmpty ? entries :
    [['no-consensus', task.status, () => el('p', '暂无讨论结论。', 'empty-note')]];
}

function progressEntry(task, count, capped) {
  if (task.status === 'done' || task.status === 'cancelled') return [];
  const focus = task.status === 'review' ? task.result?.next : queueText(task) || task.current;
  return [['discussion-progress', [task.status, statusLabel(task), count, capped, focus], () => {
    const root = section(null, 'discussion-progress');
    const heading = el('div', null, 'section-line');
    const round = count ? `${capped ? '本段' : ''}第 ${count} 轮` : '讨论进度';
    heading.append(el('h3', round), stateBadge(task));
    root.append(heading);
    if (hasText(focus)) {
      const label = task.status === 'review' ? '待回应焦点' : '';
      const snippet = plainPreview(focus, 220);
      root.append(el('p', label ? `${label} · ${snippet}` : snippet, 'step-text'));
    }
    return root;
  }]];
}

function roundEntry(round, preferences) {
  const update = (root, value) => {
    const { number, windowed, messages, repeated } = value;
    const actors = new Map(messages.map(([, message]) => [actorOf(message), message.speaker]));
    const first = messages[0][1];
    const last = messages.at(-1)[1];
    const count = letters.format(messages.reduce((sum, [, message]) => sum + characters(message.body), 0));
    const heading = el('span', null, 'round-heading');
    heading.append(el('strong', `${windowed ? '本段' : ''}第 ${number} 轮`), ...Array.from(actors, ([actor, speaker]) => speakerBadge(actor, speaker)),
      el('span', `${count} 字`, 'count'), time(last.at));
    const preview = el('span', plainPreview(first.body, 135), 'round-preview');
    root.querySelector('summary').replaceChildren(heading, preview);
    patch(root.querySelector('.round-messages'), messages.map(([key, message]) => {
      const repeat = repeated && actorOf(message) === 'astra' && message.body === repeated;
      return [key, [message, repeat], ([item, duplicate]) => messageBody(item, duplicate)];
    }));
  };
  const { key, ...data } = round;
  return [key, data, value => {
    const root = el('details', null, 'round');
    root.dataset.scrollAnchor = '';
    root.dataset.roundKey = key;
    const summary = el('summary');
    summary.onclick = event => {
      event.preventDefault();
      root.open = !root.open;
      preferences.rounds.set(key, root.open);
    };
    root.append(summary, el('div', null, 'round-messages'));
    update(root, value);
    return root;
  }, update];
}

function historyEntry(data, preferences, changeWindow) {
  if (!data.rounds.length && !data.offset && !data.capped) return [];
  const update = (root, value) => {
    const list = root.querySelector('.round-list');
    const actions = root.querySelector('.round-actions');
    const window = root.querySelector('.history-window');
    const earlier = window.querySelector('.earlier-messages');
    const latest = window.querySelector('.latest-messages');
    actions.hidden = value.count <= 2;
    window.hidden = !value.capped && !value.offset;
    earlier.hidden = !value.capped;
    latest.hidden = !value.offset;
    earlier.onclick = () => changeWindow(false);
    latest.onclick = () => changeWindow(true);

    function paintRounds() {
      patch(list, value.rounds.map((round, i) => roundEntry({
        ...round, number:i + 1, windowed:value.capped, repeated:i === value.rounds.length - 1 ? value.repeated : '',
      }, preferences)));
      value.rounds.forEach(({ key }, i) => {
        const defaultOpen = preferences.discussionMode === 'all' || value.count <= 2 || i === value.rounds.length - 1;
        list.children[i].open = preferences.rounds.get(key) ?? defaultOpen;
      });
    }
    for (const option of actions.children) {
      option.setAttribute('aria-pressed', String(preferences.discussionMode === option.dataset.mode));
      option.onclick = () => {
        preferences.discussionMode = option.dataset.mode;
        preferences.rounds.clear();
        for (const control of actions.children) control.setAttribute('aria-pressed', String(control === option));
        paintRounds();
      };
    }
    paintRounds();
  };

  return [['rounds', data, value => {
    const root = section(null, 'discussion-history');
    const header = el('div', null, 'section-line');
    const actions = el('div', null, 'round-actions');
    for (const [mode, label] of [['all', '展开全部轮次'], ['recent', '仅看最近']]) {
      const control = button(label, 'text-control');
      control.dataset.mode = mode;
      actions.append(control);
    }
    header.append(el('h3', '讨论记录'), actions);
    const window = el('div', null, 'history-window');
    window.append(button('加载更早发言', 'text-control earlier-messages'), button('返回最新发言', 'text-control latest-messages'));
    root.append(header, window, el('div', null, 'round-list'));
    update(root, value);
    return root;
  }, update]];
}

export function discussionEntries(task, tab, { state, onDiscussionWindow }) {
  const { rounds, final, capped, count } = getRounds(task);
  const consensus = consensusEntry(task, final, tab === 'consensus');
  const handoff = hasText(task.handoff?.note) ? [['handoff', task.handoff.note, note => {
    const root = section('子代理交接纪要', 'discussion-handoff');
    root.append(prose(note));
    return root;
  }]] : [];
  if (tab === 'consensus') return [...consensus, ...handoff];
  const latest = [];
  if (!task.discussionOffset) {
    if (interrupted.has(task.status)) latest.push(...interruption(task));
    latest.push(taskOverviewEntry(task));
    if (!interrupted.has(task.status)) latest.push(...progressEntry(task, rounds.length, capped));
    latest.push(...handoffEntry(task));
  }
  const result = task.result;
  const last = rounds.at(-1)?.messages.at(-1)?.[1];
  const concatenated = [result?.summary, result?.evidence, result?.disagreement, result?.next].filter(Boolean).join('\n\n');
  const repeated = task.status === 'done' && last && actorOf(last) === 'astra' && last.body === concatenated.slice(0, 16000)
    ? last.body : '';
  return [
    ...latest,
    ...(task.status === 'done' ? consensus : []),
    ...handoff,
    ...historyEntry({ rounds, capped, count, repeated, offset:task.discussionOffset }, state, latest => onDiscussionWindow(task, latest)),
  ];
}
