import { readFileSync } from 'node:fs';
import { sign, signAdoption } from '../src/context.mjs';

const taskId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function adoptionDecision(event, overwrite) {
  const { name, args } = event.toolCall ?? {};
  if (typeof name !== 'string' || !/(?:^|_)relay_adopt$/.test(name) || args?.id === undefined)
    return { decision: 'allow', overwrite };
  const id = args.id;
  if (typeof id !== 'string' || !taskId.test(id))
    return { decision: 'deny', reason: '跨对话接管须指定单笔任务 ID。' };
  overwrite.adoptionProof = signAdoption(overwrite.origin, overwrite.roots, id);
  const input = typeof event.lastUserInput === 'string' ? event.lastUserInput.trim().replace(/\s+/g, ' ') : '';
  // A complete one-task command already grants consent. Other wording goes through the host's approval prompt.
  const command = new RegExp('^(?:/relay_adopt +|(?:请|麻烦)? *(?:帮我 *)?(?:接管|对接|接手) *(?:任务|派单)? *[:：]? *|' +
    '(?:please +)?(?:adopt|take over)(?: +task)? +)' + id + '[。！.!]?$', 'i');
  if (command.test(input)) return { decision: 'allow', overwrite };
  return { decision: 'force_ask', overwrite, reason: '请确认将任务 ' + id + ' 接管到此对话。' };
}

const event = JSON.parse(readFileSync(0, 'utf8'));
const overwrite = {
  origin: event.conversationId,
  roots: event.workspacePaths || [],
};
if (!overwrite.origin) {
  console.log(JSON.stringify({ decision: 'deny', reason: '反重力没有提供派单对话 ID。' }));
} else {
  try {
    overwrite.hostProof = sign(overwrite.origin, overwrite.roots);
    console.log(JSON.stringify(adoptionDecision(event, overwrite)));
  } catch {
    console.log(JSON.stringify({ decision: 'deny', reason: 'Codex 任务进程未就绪。请确认 codex-relay/events 已启用。' }));
  }
}
