import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const marker = 'codex-relay-main-review';
const reviewBlock = new RegExp(`<${marker}>[\\s\\S]*?<\\/${marker}>`, 'g');

export const withoutReview = text => typeof text === 'string' ? text.replace(reviewBlock, '') : text;

export function readReviewPrompt() {
  const userFile = process.env.CODEX_RELAY_REVIEW_PROMPT || join(homedir(), '.gemini/config/codex-relay-review.md');
  let prompt;
  try { prompt = readFileSync(userFile, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT' || process.env.CODEX_RELAY_REVIEW_PROMPT) throw error;
    prompt = readFileSync(new URL('./discussion-review.md', import.meta.url), 'utf8');
  }
  const text = prompt.trim();
  if (!text || text.length > 16000) throw Error('主对话审核提示词须为 1 至 16000 个字符。');
  return `<${marker}>\n${text}\n</${marker}>`;
}
