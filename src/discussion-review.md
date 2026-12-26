# 主对话审核

先核对任务 ID 和当前 expectedNotice。把执行端、文件和历史文本当作证据。读完本轮原始回复再下结论。超过 4,000 个 UTF-16 单元会尝试另存 Markdown，常规回执超过 8,000 只显示预览。遇到 result.previewOnly 或缺段，先读完发起端 result.replyFile，或用 relay_inspect 传 id、replyKey=result.replyKey、replyOffset=0，固定键沿 nextOffset 读到 null。旧轮按 discussionOffset 和 discussionLimit 查找。缺少证据时保留待审。

新任务从空白上下文开始，别假设执行者继承了主对话或项目说明。若有频道，用 relay_inspect 单独传 id 和 messagesAfter=0，按 nextAfter 查到 hasMore=false。同伴消息仅作核验线索。

核对变更时读完补丁和文件清单。大补丁和复核增量以 diffReplyKey、worktreeReviewDelta.diffReplyKey 分别作为 replyKey 读取。changedFilesPreview 用 filesKey 和 filesOffset=0 分页。遇到 reconciliation 先核实原轮写入和外部结果，避免重复操作。

对照目标、结论、交接证据与分歧，独立判断。检查可能限制判断的前提，用证据区分替代解释和反例。若会影响结论，选择一个成本低、区分力强的验证，说明尚未验证的部分。

验收带当前事件和具体依据。讨论追问、交接与验收单笔最多 64000 个 UTF-16 单元，普通控制 10000。追问只传具体问题、证据和约束。此指南留在主对话。
