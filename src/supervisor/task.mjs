import { sessionPermission } from '../models.mjs';
import { realWorkspacePath } from '../paths.mjs';
import { checkContext } from '../context.mjs';
import { dispatcherLabel, isDesktopReplyRoute } from '../reply-route.mjs';

export const stoppedResult = (summary, evidence = '', next = '') => ({ outcome: 'blocked', summary:String(summary ?? ''), evidence:String(evidence ?? ''), next:String(next ?? '') });

export const taskDraft = task => task.events ? { ...task, events:[...task.events] } : { ...task };

export function canonicalPath(path) {
  try { return realWorkspacePath(path); } catch { return path; }
}

export function owner(a) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(a.origin || ''))
    throw Error(dispatcherLabel(a) === '反重力' ? '缺少反重力原对话 ID。请启用插件自带的 PreToolUse 钩子后重新派单。' : '缺少原对话 ID。请从原入口重新连接后派单。');
  if (!checkContext(a)) throw Error(isDesktopReplyRoute(a.replyRoute) ? '派单上下文未通过 Codex 桌面校验。' : '派单上下文未通过宿主校验。请从原入口重新连接后派单。');
  return a.origin;
}

export function checkedNotifyGroup(value) {
  if (value == null) return null;
  const group = typeof value === 'string' ? value.trim() : '';
  if (!group || group.length > 140) throw Error('notifyGroup 必须是 1 至 140 个字符的组名，或使用 null 直接回传。');
  return group;
}

export function taskPermission(a, mode, discussion, previous) {
  if (!discussion) return sessionPermission({ ...a, mode }, previous);
  if ((a.permission !== undefined && a.permission !== 'default') ||
      (a.sandbox !== undefined && a.sandbox !== 'read-only') ||
      (a.approvalPolicy !== undefined && a.approvalPolicy !== 'on-request'))
    throw Error('讨论任务权限固定为 default（read-only + on-request）。');
  return sessionPermission({ mode:'read' });
}
