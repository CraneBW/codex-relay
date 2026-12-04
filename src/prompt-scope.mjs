const hostGuideTag = 'codex-relay-host-guide';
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
