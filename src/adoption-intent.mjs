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

const normalized = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';

export function conversationAdoptionRequested(input, sourceTitle) {
  input = normalized(input);
  if (!sourceTitle) return conversationRequest.test(input) || englishConversationRequest.test(input);
  const title = (titledRequest.exec(input) ?? englishTitledRequest.exec(input))?.slice(1).find(value => value !== undefined);
  return normalized(title) === normalized(sourceTitle);
}
