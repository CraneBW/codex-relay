const hostGuideTag = 'codex-relay-host-guide';
export const discussionReadGuide =
  'Astra 讨论必须读完本轮全文再总结、交接或验收。看到 result.previewOnly 或截断，先读发起端 result.replyFile 到末尾。' +
  '文件缺失或未读全时，单独用 relay_inspect(id, replyKey, replyOffset: 0)，固定 result.replyKey，按 nextOffset 续读至 null。读不全就说明缺失，保留待验收状态。';
export const mainReviewTag = 'codex-relay-main-review';
const hostOnlyTag = new RegExp('<(/?)(' + hostGuideTag + '|' + mainReviewTag + ')>', 'g');

export const hostGuide = text => `<${hostGuideTag}>\n${text}\n</${hostGuideTag}>`;

// Remove marked Relay instructions at the dispatch boundary. User-authored
// task goals and verification criteria remain ordinary task text.
export function executionText(text) {
  if (typeof text !== 'string') return text;
  let cursor = 0;
  let cleaned = '';
  const stack = [];
  for (const match of text.matchAll(hostOnlyTag)) {
    const [tag, closing, name] = match;
    if (!closing) {
      if (!stack.length) cleaned += text.slice(cursor, match.index);
      stack.push(name);
    } else if (stack.at(-1) === name) {
      stack.pop();
      if (!stack.length) cursor = match.index + tag.length;
    }
  }
  if (!stack.length && cursor === 0) return text;
  return (cleaned + (stack.length ? '' : text.slice(cursor))).trim();
}
