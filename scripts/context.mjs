import { readFileSync } from 'node:fs';
import { normalizeSourceTitle, sign, signAdoption, signConversationAdoption } from '../src/context.mjs';
import { currentReplyRoute } from '../src/reply-route.mjs';

const taskId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const courtesy = '(?:(?:请|麻烦|我想) *)?(?:帮我 *)?';
const previousChat = '(?:之前(?:的|那个)?|原来(?:的|那个)?|原|旧|上(?:一)?个)(?:会话|对话)';
const previousDispatch = `(?:之前|先前|原来|上次|${previousChat})(?:里|中)? *(?:我|我们)? *` +
  '(?:派出去|派出|派发|派过|派)的? *(?:(?:所有|未结束|未完成) *)?(?:任务单|任务|派单)';
const conversationRequest = new RegExp(`^${courtesy}(?:(?:接手|接管) *${previousChat} *[，,、] *${courtesy})?` +
  `(?:查看|查一下|看一下|看看|列出|接手|接管) *(?:我|我们)? *${previousDispatch}[。！.!？?]?$`, 'u');
const titledRequest = new RegExp(`^${courtesy}(?:接手|接管) *(?:「(.+)」|『(.+)』|“(.+)”|《(.+)》|"(.+)")` +
  ' *(?:(?:这|那)(?:条|个) *)?(?:会话|对话)?[。！.!？?]?$', 'u');
const englishConversationRequest = /^(?:please +)?show the tasks i dispatched before[.!?]?$/iu;
const englishTitledRequest = /^(?:please +)?take over +(?:"(.+)"|“(.+)”)[.!?]?$/iu;

const directTool = /^(?:relay_|mcp_.*codex[-_]relay.*_relay_)(dispatch|discuss|control|inspect|adopt)$/;
const relayServers = new Set(['codex-relay_relay', 'codex_relay_relay']);

function toolName(value) {
  if (typeof value !== 'string') return '';
  if (!value.startsWith('"')) return value;
  try { return JSON.parse(value); } catch { return ''; }
}

function relayCall({ name, args } = {}) {
  if (typeof name !== 'string') return null;
  if (name !== 'call_mcp_tool') {
    const operation = directTool.exec(name)?.[1];
    return operation && { operation, args };
  }
  if (!relayServers.has(toolName(args?.ServerName))) return null;
  const target = toolName(args?.ToolName);
  const operation = typeof target === 'string' && target.startsWith('relay_') && directTool.exec(target)?.[1];
  if (!operation) return null;
  const raw = args.Arguments;
  const encoded = raw === undefined || typeof raw === 'string';
  let fields;
  try { fields = raw === undefined ? {} : encoded ? JSON.parse(raw) : raw; }
  catch { throw Error('Relay 懒加载调用的 Arguments 必须是 JSON 对象。'); }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields))
    throw Error('Relay 懒加载调用的 Arguments 必须是 JSON 对象。');
  return { operation, args:fields, wrap(overwrite) {
    // The host merges outer arguments shallowly. Replace the nested payload with a signed copy.
    const signed = { ...fields, ...overwrite };
    return { Arguments:encoded ? JSON.stringify(signed) : signed };
  } };
}

function conversationAdoption(input, args, overwrite) {
  const sourceTitle = normalizeSourceTitle(args.sourceTitle);
  if (args.id !== undefined || args.fromOrigin !== undefined || args.includeRemote !== undefined ||
      (args.sourceTitle !== undefined && !sourceTitle))
    return { decision: 'deny', reason: '按原会话接管时，请使用明确的会话标题选择，或由 Relay 查找候选。' };
  const title = (titledRequest.exec(input) ?? englishTitledRequest.exec(input))?.slice(1).find(value => value !== undefined);
  const authorized = sourceTitle ? normalizeSourceTitle(title) === sourceTitle
    : conversationRequest.test(input) || englishConversationRequest.test(input);
  if (!authorized) return { decision: 'deny', reason: '整批接管需要用户明确要求查看原会话之前派出的任务，或在候选中点名接手。' };
  return { decision: 'allow', overwrite: { ...overwrite,
    adoptionProof: signConversationAdoption(overwrite.origin, overwrite.roots, sourceTitle) } };
}

function adoptionDecision(args, input, overwrite) {
  if (args?.scope === 'conversation') return conversationAdoption(input, args, overwrite);
  if (args?.id === undefined) return { decision: 'allow', overwrite };
  const id = args.id;
  if (typeof id !== 'string' || !taskId.test(id))
    return { decision: 'deny', reason: '跨对话接管须指定单笔任务 ID。' };
  overwrite.adoptionProof = signAdoption(overwrite.origin, overwrite.roots, id);
  // A complete one-task command already grants consent. Other wording goes through the host's approval prompt.
  const command = new RegExp('^(?:/relay_adopt +|(?:请|麻烦)? *(?:帮我 *)?(?:接管|对接|接手) *(?:任务|派单)? *[:：]? *|' +
    '(?:please +)?(?:adopt|take over)(?: +task)? +)' + id + '[。！.!]?$', 'i');
  if (command.test(input)) return { decision: 'allow', overwrite };
  return { decision: 'force_ask', overwrite, reason: '请确认将任务 ' + id + ' 接管到此对话。' };
}

function handle(event) {
  let call;
  try { call = relayCall(event.toolCall); }
  catch (error) { return { decision:'deny', reason:error.message }; }
  if (!call) return { decision:'allow' };
  const replyRoute = currentReplyRoute();
  const overwrite = { origin:event.conversationId, roots:event.workspacePaths || [], ...(replyRoute ? { replyRoute } : {}) };
  if (!overwrite.origin) return { decision:'deny', reason:'反重力没有提供派单对话 ID。' };
  try {
    overwrite.hostProof = sign(overwrite.origin, overwrite.roots, replyRoute);
    const result = call.operation === 'adopt' ? adoptionDecision(call.args, normalizeSourceTitle(event.lastUserInput), overwrite)
      : { decision:'allow', overwrite };
    if (result.overwrite && call.wrap) result.overwrite = call.wrap(result.overwrite);
    return result;
  } catch {
    return { decision:'deny', reason:'Codex 任务进程未就绪。请确认 codex-relay/events 已启用。' };
  }
}

console.log(JSON.stringify(handle(JSON.parse(readFileSync(0, 'utf8')))));
