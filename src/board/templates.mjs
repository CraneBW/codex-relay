import { $, copyButton, el, patch, setText } from './ui.mjs';

export function templateRow(template) {
  const { id, name, description, mode, difficulty, worktree, promptHint } = template;
  const row = el('li', null, 'template');
  const heading = el('div', null, 'section-line');
  heading.append(el('strong', name), copyButton(promptHint, name + '派单短句'));
  const meta = el('p', null, 'template-meta');
  meta.append(el('code', id), el('span', mode === 'read' ? '只读' : '可写'), el('span', '推荐难度 ' + difficulty),
    el('span', worktree ? '独立 Worktree' : 'Worktree 关闭'));
  row.append(heading, meta);
  if (description) row.append(el('p', description));
  row.append(el('p', promptHint, 'template-hint'));
  return row;
}

export function createTemplatesDialog() {
  const dialog = $('templates'), toggle = $('templates-toggle'), error = $('templates-error');
  toggle.onclick = () => dialog.showModal();
  $('templates-close').onclick = () => dialog.close();
  return ({ templates = [], templateError }) => {
    toggle.hidden = !templates.length && !templateError;
    setText(error, templateError || '');
    error.hidden = !templateError;
    patch($('templates-list'), templates.map(template => [template.id, template, templateRow]));
  };
}
