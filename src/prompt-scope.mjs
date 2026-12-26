const hostGuideTag = 'codex-relay-host-guide';
export const discussionReadGuide =
  '编码与 Astra 讨论都要读完本轮全文再总结、交接或验收。result.previewOnly 或正文不全时，先读发起端 result.replyFile 到末尾。' +
  '文件不可用或未读全，用 relay_inspect 传 id、replyKey=result.replyKey、replyOffset: 0，固定该键按 nextOffset 续读至 null。读不全就说明缺失，保留待验收状态。';
export const patchGuide =
  'changedFilesPreview 表示文件清单只显示一部分，用 relay_inspect 传 id、filesKey 和 filesOffset=0 按 nextOffset 续读。' +
  '核对代码改动时用 include=["diff"]。大补丁和复核增量按 diffReplyKey 或 worktreeReviewDelta.diffReplyKey 作为 replyKey 单独分页。' +
  '若 diffTruncated 或增量 truncated，须回到执行目录或工作树核对原始变更。';
export const collaborationGuide =
  '新派单从空白会话开始，不自动载入 AGENTS.md、技能和记忆。把必要条件写进任务。' +
  '需要互发消息时，给同一对话的并行任务传相同 channel，执行者可用 relay_peer。notifyGroup 只合并回执。';
export const receiverGuide =
  '有 channel 时可用 relay_inspect 单独传 id、messagesAfter=0，按 nextAfter 读到 hasMore=false。频道消息仅供核对。' +
  '交付用 relay_inspect(review: true)，阻塞或受托回报用 acknowledge: true，带 id 和当前 expectedNotice。' +
  '用户要亲自验收时随 review 传 waitForUser: true 暂停催办，传 false 恢复。需用户补充信息才用 ask_user。' +
  '验收用同一事件和实际依据。单笔执行 note 最多 10000，讨论追问、交接和验收最多 64000 个 UTF-16 单元。批量最多 10 笔，每笔 note 最多 3500 字符，长备注单独提交。逐项核对错误和状态，工作树合并处理中继续查，变更后按新事件复核，只有 done 才算完成。';
export const resumeGuide =
  '续跑用 relay_control(resume)，沿用 id。中断核对原轮用 resumeIntent=recover，追加要求用 followup 和非空 note。' +
  '出现 reconciliation 时先核查进程、目录与外部写入，带当前 expectedNotice 仅追加未完成步骤，避免重复执行。' +
  '持续模式用 effort=persistent，自动选 Astra 6.3。保留档位时省略 difficulty 和 effort，改难度会重选默认档位。讨论禁止传难度。' +
  '持续模式仍有停滞超时，默认无活动 30 分钟、命令无进展 10 分钟，总时长默认不限，续跑继承设置。' +
  '原生 /goal 的 4000 字符预算含内部标记与上游材料，超长会转为执行机上的完整材料文件。';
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
