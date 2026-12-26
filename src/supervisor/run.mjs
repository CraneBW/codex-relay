import { dispatcherLabel } from '../reply-route.mjs';
import { checkDesktopLink } from './dispatch.mjs';
import { randomUUID } from 'node:crypto';
import { Codex, discussionInstructions, discussionSchema, instructions, outcome, resultSchema } from '../codex.mjs';
import { discussionProfile, sol, supportsUltra } from '../models.mjs';
import { clip, tail } from '../store.mjs';
import { recordDiff, recordFileChanges } from '../diffs.mjs';
import { runWorktreeJob } from '../worktree-job.mjs';
import { legacyWorktreePlan, planWorktree, worktreeCwd } from '../worktrees.mjs';
import { executionText } from '../prompt-scope.mjs';
import { cleanContext } from '../execution.mjs';
import { configurePeer, peerCall } from '../peers.mjs';
import { inputSnapshots } from '../task-inputs.mjs';
import { canonicalPath, stoppedResult, taskPermission } from './task.mjs';
import { birth, findOriginalTurn, hasRunMarker, holdWrite, recoveryAction } from './recovery.mjs';
import { clearWatchdogs, delay, watchdog } from './timeouts.mjs';
import { worktreeBlocked } from './worktree.mjs';

const maxRecentCommands = 5;

export const execution = {
  async execute(t) {
    let end;
    const ended = new Promise(resolve => { end = resolve; });
    let closed;
    const run = { end, ended, closed: new Promise(resolve => { closed = resolve; }), final: '', rpc: null,
      peers:new AbortController(), commandIds: new Set(), activeCommands: new Map(), fileChangeIds: new Set() };
    // A completion can arrive during thread/resume or a paginated history read.
    if (t.recovering) run.completions = new Map();
    this.runs.set(t.id, run);
    try {
      let cwd = t.host ? t.executionCwd || t.cwd : t.cwd;
      if (t.desktopLinkRoot && !checkDesktopLink(t.desktopLinkRoot, t.cwd))
        throw Error('Codex 工作树已移动或登记已变更，请核对后重新派单。');
      if (t.worktree) {
        try {
          if (!t.worktreePath) {
            planWorktree(t, this.store.worktreesDir);
            this.store.persist(t);
          }
          if (t.worktreePhase === 'planned' || legacyWorktreePlan(t)) {
            const { result:phase } = await runWorktreeJob('create', t);
            t.worktreePhase = phase;
            this.store.persist(t);
            // Stop requests wait for the checkout to finish before they can release it.
            if (t.intent || run.fallbackStop) return;
          }
          cwd = worktreeCwd(t);
          if (t.worktreePhase !== 'used') {
            t.worktreePhase = 'used';
            this.store.persist(t);
          }
        } catch (error) {
          t.savedOutcome = worktreeBlocked(error); return;
        }
      }
      const sharedWrite = t.mode === 'write' && !t.worktree;
      if (sharedWrite) {
        if ((t.targetActive || t.targetStopPending || t.host && !t.targetEpoch && t.turnPending) && !await this.confirmStop(t)) return;
        t.targetEpoch = (t.targetEpoch || 0) + 1; t.targetAttempt = randomUUID();
        t.targetActive = true;
        delete t.targetReleasePending; delete t.targetRetryAt; delete t.targetBlocker;
        this.store.persist(t); // fence a delayed SSH launch, even if the worker dies before spawn()
      }
      const rpc = new Codex(cwd, packet => this.message(t, run, packet), reason => end({ error: reason }),
        () => { if (!t.intent && !run.fallbackStop) run.idleTimer?.refresh(); }, t.host, sharedWrite ? t : null);
      run.rpc = rpc;
      t.pid = rpc.child.pid || null; t.birth = await birth(t.pid);
      this.store.persist(t);
      if (t.intent || run.fallbackStop) return;
      await rpc.init();
      if (sharedWrite && !t.targetId) { t.targetId = rpc.targetId; this.store.persist(t); }
      if (t.intent || run.fallbackStop) return;
      if (t.host) cwd = t.executionCwd = rpc.cwd;
      const discussion = t.kind === 'discussion';
      // Only legacy checkpoints may contain ultra on a model capped at max.
      if (t.effort === 'ultra' && !supportsUltra(t.model)) t.effort = 'max';
      if (discussion) Object.assign(t, discussionProfile({}, t));
      const model = t.model ??= sol;
      const { permission, sandbox, approvalPolicy } = taskPermission({}, t.mode, discussion, t);
      const opts = { cwd, model, approvalPolicy, sandbox,
        config: { ...cleanContext, model_reasoning_effort: t.effort,
          // A dotted override preserves the target's writable roots and temporary-directory policy.
          ...(sandbox === 'workspace-write' ? { 'sandbox_workspace_write.network_access': true } : {}) },
        developerInstructions: discussion ? discussionInstructions : instructions };
      configurePeer(t,opts);
      if (!discussion && sandbox === 'read-only')
        opts.developerInstructions += '\nRead-only permits reading authorized project files. Relay manages session naming. ' +
          'For file checks, use the supplied input snapshot or read the requested file with a local tool. ' +
          'Respect missing inputs and approval gates. Report an access failure only after a real denial.';
      if (t.goalMode && sandbox === 'read-only') {
        delete opts.sandbox;
        opts.permissions = 'relay-goal-read';
        Object.assign(opts.config, {
          'permissions.relay-goal-read.extends': ':read-only',
          'permissions.relay-goal-read.network.enabled': true,
        });
      }
      if (t.goalMode) {
        opts.developerInstructions += '\nFor native /goal, use its own lifecycle. When complete, summarize the result, checks and absolute deliverable paths in Chinese.';
        run.goalEvents = [];
      }
      // A crash can persist the thread before the initial turn is sent.
      const initialPrompt = !t.threadId || (t.recovering && (t.prompt === t.goal || t.runKey === t.initialRunKey));
      const method = t.threadId ? 'thread/resume' : 'thread/start';
      run.resuming = !!t.threadId;
      run.startingThread = !t.threadId;
      const data = await rpc.request(method, t.threadId ? { ...opts, threadId: t.threadId, excludeTurns: true } : { ...opts, ephemeral: false });
      run.startingThread = false;
      // thread/started can precede the result. Never make an unverified thread
      // resumable, and never send a first turn (or set /goal) on that thread.
      if (!Array.isArray(data.instructionSources) || data.instructionSources.length)
        throw Error('Codex 未能确认空指令来源。已停止发送任务，请核对 CLI 版本和隔离配置后重试。');
      if (!run.resuming && (!data.thread?.id || !Array.isArray(data.thread.turns) || data.thread.turns.length ||
          run.createdThread && data.thread.id !== run.createdThread))
        throw Error('Codex 未返回空白的新会话，已停止发送任务。');
      if (t.threadId && t.threadId !== data.thread.id) throw Error('Codex 返回了不同的会话。原任务已保留。');
      t.threadId = data.thread.id;
      if (t.recoveryWorktree && canonicalPath(data.thread.cwd) !== cwd)
        throw Error('Codex 返回的会话目录与恢复副本不符。预期 ' + cwd + '，实际 ' + (data.thread.cwd || '未知'));
      t.executionCwd = data.thread.cwd || cwd;
      this.store.log(t, 'permission', `${permission} · ${sandbox} · ${approvalPolicy}`);
      this.store.persist(t);
      if (t.intent || run.fallbackStop) return;
      if (t.sessionName && !t.namedSession) {
        await rpc.request('thread/name/set', { threadId: t.threadId, name: t.sessionName });
        t.namedSession = true;
      }
      if (t.intent || run.fallbackStop) return;
      if (t.goalMode) {
        await this.executeGoal(t, run, ended, initialPrompt, data.thread.status?.type);
        return;
      }
      const marker = '[codex-relay:' + t.runKey + ']';
      let live;
      if (t.recovering) {
        // A legacy SSH retryNote supplemented recovery. It never identified a new turn.
        if (t.retryNote && !t.resumePlan) t.resumePlan = { kind:'recover' };
        delete t.retryNote;
        let prior = await findOriginalTurn(rpc, t, marker);
        if (t.intent || run.fallbackStop) return;
        prior = run.completions.get(prior?.id ?? t.turnId) ?? prior ??
          [...run.completions.values()].find(turn => hasRunMarker(turn, marker));
        delete run.completions;
        if (prior) this.recordTurn(t, run, prior.id);
        const action = recoveryAction(t, prior, data.thread.status?.type);
        if (action === 'hold') {
          holdWrite(t, prior, data.thread.status?.type);
          this.store.persist(t);
          return;
        }
        if (action === 'result') {
          delete t.reconciliation;
          const text = prior.items?.filter(i => i.type === 'agentMessage').at(-1)?.text ?? run.final;
          t.savedOutcome = prior.status === 'completed' ? outcome(text, t.kind) || stoppedResult('已找到结束的执行轮次，需要发起方核对结果。', text)
            : stoppedResult('Codex 轮次' + (prior.status === 'failed' ? '失败' : '中断'), prior.error?.message || text);
          t.turnPending = false; t.recovering = false;
          this.store.persist(t); return;
        }
        if (action === 'attach') {
          delete t.reconciliation;
          live = prior;
        } else if (action === 'unknown') {
          // An uncertain submission may have produced effects even if history is incomplete.
          t.turnPending = true;
          throw Error('原会话中尚未确认本轮结束。请核对原轮次后用 recover 重连。');
        }
      }
      if (t.intent || run.fallbackStop) return;
      run.watchingTurn = true;
      this.watchTurn(t, run);
      if (!live) {
        const recovery = t.recovering ? '\n上轮中断。请先核对现场再继续。' : '';
        const context = initialPrompt ? await this.dependencyInput(t, run) : '';
        const snapshot = initialPrompt && t.turnIntent === 'original' && t.inputFiles?.length
          ? await inputSnapshots(rpc, cwd, t.inputFiles) : '';
        if (t.intent || run.fallbackStop) return;
        this.store.log(t, 'model', model + ' · ' + t.effort);
        // Workspace-write uses the thread configuration. Read-only enables networking on the turn.
        const sandboxOverride = sandbox === 'read-only' ? { sandboxPolicy:{ type:'readOnly', networkAccess:true } }
          : sandbox === 'danger-full-access' ? { sandboxPolicy:{ type:'dangerFullAccess' } } : {};
        t.turnPending = true;
        this.store.persist(t);
        // thread/resume may replay an old completion after turn/start was sent but before its reply.
        run.completions = new Map();
        const start = await rpc.request('turn/start', { threadId: t.threadId, model, effort: t.effort,
          approvalPolicy, ...sandboxOverride,
          input: [{ type: 'text', text: marker + '\n' + executionText(t.prompt) + context + recovery + snapshot }],
          outputSchema: discussion ? discussionSchema : resultSchema });
        this.recordTurn(t, run, start.turn.id);
        const completed = run.completions.get(start.turn.id);
        delete run.completions;
        if (completed) this.message(t, run, { method:'turn/completed', params:{ turn:completed } });
      } else {
        for (const item of live.items || []) {
          if (item.type === 'commandExecution' && item.status === 'inProgress' && !run.activeCommands.has(item.id))
            this.message(t, run, { method: 'item/started', params: { turnId: live.id, item } });
        }
      }
      t.recovering = false;
      if (!t.intent && !run.fallbackStop) { t.status = 'running'; if (t.current === '正在连接 Codex' || t.current === '核对退出前的执行记录') t.current = 'Codex 正在执行'; }
      this.store.persist(t);
      if (t.intent || run.fallbackStop) await this.interrupt(t, run);
      const finish = await ended;
      if (!t.intent && !run.fallbackStop && !t.savedOutcome) {
        t.savedOutcome = stoppedResult('Codex 执行中断。', finish?.error || '', '检查运行环境后继续原会话。');
        this.store.persist(t);
      }
    } catch (e) {
      if (!t.intent && !run.fallbackStop && !t.savedOutcome) {
        if (t.host && !t.turnPending) t.lease = false;
        t.savedOutcome = stoppedResult(t.host ? t.host + ' 上的执行需要处理。' : 'Codex 需要发起方处理。', e.message,
          '检查错误后继续原任务。');
      }
    } finally {
      run.peers.abort();
      clearWatchdogs(run);
      if (run.goalActive && !run.rpc.dead) {
        await Promise.race([
          run.rpc.request('thread/goal/set', { threadId:t.threadId, status:'paused', origin:'automatic' }),
          delay(1000),
        ]).catch(() => {});
      }
      if (run.rpc) await run.rpc.close();
      if (run.evidenceFile) await run.evidenceFile.remove().catch(error => console.error(error.message));
      try {
        if (run.rpc?.targetId && !t.targetId) t.targetId = run.rpc.targetId;
        if (run.rpc?.targetStatus === 'busy' && !t.intent && !run.fallbackStop) {
          t.targetActive = false; t.lease = false; t.status = 'queued';
          t.targetRetryAt = Date.now() + 1400; t.targetBlocker = run.rpc.targetOwner;
          t.current = '等待目标机上其他任务释放目录写锁'; t.savedOutcome = null;
          t.pid = null; t.birth = null; delete t.runStartedAt;
          await this.persistRunEnd(t, run, () => this.store.persist(t));
          this.wakeTargetQueue();
        } else {
          if (run.rpc && t.targetActive) {
            if (!t.intent && !run.fallbackStop && !t.turnPending && !t.threadId && run.rpc.targetStatus !== 'ready') {
              // No turn was sent. Retry a possibly unacknowledged reservation release independently.
              t.targetActive = false; t.lease = false; t.targetReleasePending = true;
            } else await this.confirmStop(t);
          }
          await this.captureDelivery(t);
          await this.persistRunEnd(t, run, () => {
            const state = { ...t };
            if (run.finished) state.turnPending = false;
            if (!state.intent && !state.targetStopPending && run.fallbackStop) state.intent = run.fallbackStop;
            this.settle(state, false);
          });
        }
      } catch (error) {
        console.error('[codex-relay] 执行结束状态写入失败', t.id, error.message);
        closed(error);
        return;
      } finally {
        this.runs.delete(t.id);
        this.store.hub?.release(t.id);
      }
      closed();
      this.schedule();
    }
  },

  async persistRunEnd(t, run, commit) {
    let retryMs = 250;
    for (;;) {
      try { commit(); return; }
      catch (error) {
        // Explicit stop callers can retry their durable intent immediately. A natural
        // completion has no caller to retry it, so keep its slot and saved result.
        if (this.closing || !Number.isInteger(error.errcode) || ['cancel','takeover'].includes(t.intent?.kind)) throw error;
        if (!run.retryingSettlement) console.error('[codex-relay] 任务结束状态尚未提交，将重试', t.id, error.message);
        run.retryingSettlement = true;
        await delay(retryMs);
        retryMs = Math.min(4000, retryMs * 2);
      }
    }
  },

  watchTurn(t, run) {
    const idle = t.timeouts?.idleTimeoutMs ?? this.idleMs;
    const total = t.timeouts?.timeoutMs;
    run.idleTimer = watchdog(idle, () => this.timeout(t, run, 'rpc_idle', idle,
      'Codex 轮次 RPC 无活动超时，已中断。', `连续 ${idle} 毫秒未收到 Codex RPC 活动。`));
    run.totalTimer = watchdog(total, () => this.timeout(t, run, 'turn_timeout', total,
      'Codex 单轮总耗时超时，已中断。', `本轮已达到 ${total} 毫秒执行时长上限。`));
  },

  timeout(t, run, reason, ms, summary, evidence) {
    if (this.closing || run.finished || t.intent || run.fallbackStop || t.savedOutcome) return;
    const details = stoppedResult(summary, evidence, '检查最后的命令、输出和工作区进度，确认现场后用 resume 继续原任务。');
    this.store.log(t, reason, summary + '\n' + evidence);
    this.markStop(t, 'stall', { ...details, timeoutReason: reason, timeoutMs: ms });
    void this.interrupt(t, run);
  },

  recordTurn(t, run, id) {
    if (id && t.turnId !== id) {
      t.turnId = id;
      this.store.modelBucket(t).turns++;
      t.turns = (t.turns ?? 0) + 1;
    }
    if (!id || id === run.turnId) return;
    run.turnId = id;
    const pending = run.pendingUsage;
    run.pendingUsage = undefined;
    if (pending?.turnId === id) this.recordUsage(t, run, pending);
    else if (pending) run.replayedUsage = this.store.recordUsage(t, pending, { replay: true });
  },

  recordUsage(t, run, payload) {
    if (this.store.recordUsage(t, payload, { first: !run.hasUsage && !run.replayedUsage, resumed: run.resuming })) {
      run.hasUsage = true;
      this.store.preview(t);
    }
  },

  message(t, run, packet) {
    const { method, id, params:p = {} } = packet;
    if (id != null && method === 'item/tool/call' && p.tool === 'relay_peer') {
      void peerCall(this.store,t,run,packet);
      return;
    }
    if (p.threadId && t.threadId && p.threadId !== t.threadId) return;
    if (method === 'thread/started' && run.startingThread && !t.threadId && p.thread?.id) {
      run.createdThread = p.thread.id;
      return;
    }
    if (id != null) {
      // Native input/approval requests transfer ownership without granting new privileges.
      const detail = [p.reason, p.command, p.message, p.questions?.map(q =>
        [q.question, ...(q.options || []).map(o => typeof o === 'string' ? o : o.label)].join(' / ')).join('\n')].filter(Boolean).join('\n');
      if (!t.intent && !run.fallbackStop) this.markStop(t, 'native', stoppedResult('Codex 正在等待处理 ' + method, detail || method,
        '请由' + dispatcherLabel(t) + '检查请求、解决阻塞，再向原会话交还处理结果。'));
      void this.interrupt(t, run);
      const result = method.endsWith('requestApproval') && method.includes('/permissions/') ? { permissions: {} }
        : method.endsWith('requestApproval') ? { decision: 'cancel' }
        : method.endsWith('requestUserInput') ? { answers: {} }
        : method === 'mcpServer/elicitation/request' ? { action: 'cancel', content: null } : null;
      run.rpc.send(result ? { id, result } : { id, error: { code: -32601, message: 'Transferred to Antigravity supervisor' } });
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      if (!p.turnId || !p.tokenUsage?.total) return;
      if (run.turnId === p.turnId) this.recordUsage(t, run, p);
      else if (!run.turnId) run.pendingUsage = p;
      return;
    }
    if (t.goalMode && ['turn/started','turn/completed','thread/goal/updated','thread/goal/cleared'].includes(method)) {
      if (run.goalEvents) run.goalEvents.push(packet);
      else if (run.watchingTurn && !run.finished) this.goalMessage(t, run, method, p);
      return;
    }
    if (p.turnId && t.turnId && p.turnId !== t.turnId) return;
    if (run.completions && method === 'turn/completed') {
      run.completions.set(p.turn.id, p.turn);
      return;
    }
    if (!run.watchingTurn && (method === 'turn/completed' || method === 'turn/started')) return;
    if (method === 'turn/started') {
      if (run.completions && !hasRunMarker(p.turn, '[codex-relay:' + t.runKey + ']')) return;
      if (!run.completions && run.turnId !== p.turn.id) return;
      this.recordTurn(t, run, p.turn.id); this.saveObservation(t, run);
      if (t.intent || run.fallbackStop) void this.interrupt(t, run);
      return;
    }
    if (method === 'turn/completed') {
      if (t.turnId && p.turn.id !== t.turnId) return;
      this.recordTurn(t, run, p.turn.id);
      run.finished = true;
      clearWatchdogs(run);
      if (!t.intent && !run.fallbackStop) {
        t.turnPending = false;
        const text = p.turn.items?.filter(i => i.type === 'agentMessage').at(-1)?.text || run.final;
        t.savedOutcome = p.turn.status === 'completed' ? outcome(text, t.kind) ||
          stoppedResult('Codex 已结束，交付结果需要核对。', text || '缺少结构化结果。')
          : stoppedResult('Codex 轮次' + (p.turn.status === 'failed' ? '失败' : '中断'), p.turn.error?.message || run.final);
        this.saveObservation(t, run);
      }
      run.end(); return;
    }
    if (method === 'turn/diff/updated') {
      if (p.turnId && typeof p.diff === 'string') {
        if (run.rawDiff?.turnId === p.turnId && run.rawDiff.value === p.diff) return;
        recordDiff(t, p.turnId, p.diff);
        run.rawDiff = { turnId:p.turnId, value:p.diff };
        this.store.preview(t);
      }
      return;
    }
    const item = p.item || {}, finished = method === 'item/completed';
    if (finished && item.type === 'fileChange' && (!item.status || item.status === 'completed') &&
        item.changes?.length && !run.fileChangeIds.has(item.id)) {
      run.fileChangeIds.add(item.id);
      const turn = p.turnId ?? t.turnId;
      const sameTurn = t.diffTurnId === turn;
      recordFileChanges(t, turn, item.changes, sameTurn ? this.store.readDiff(t) : '',
        sameTurn && t.filesKey ? this.store.fileLists.full(t) : t.changedFiles);
      this.store.preview(t);
    }
    if (t.intent || run.fallbackStop) return;
    if (method === 'error' && p.willRetry) {
      t.current = 'Codex 正在重试 · ' + clip(p.error?.message || p.message, 350);
      this.store.log(t,'retry',t.current); this.saveObservation(t, run); return;
    }
    if (method === 'item/commandExecution/outputDelta') {
      const ongoing = run.activeCommands.get(p.itemId);
      ongoing?.timer?.refresh();
      const command = ongoing?.command || t.commands.find(command => command.id === p.itemId);
      if (command) this.store.appendCommandOutput(t, command, p.delta);
      return;
    }
    if (!['item/started', 'item/completed'].includes(method) &&
        !(method === 'item/updated' && p.item?.type === 'commandExecution')) return;
    if (item.type === 'agentMessage' && finished) {
      run.final = item.text || '';
      if (item.phase !== 'final_answer' && !outcome(item.text)) {
        t.current = clip(item.text, 400); this.store.log(t, 'message', t.current);
      }
    } else if (item.type === 'commandExecution') {
      const index = t.commands.findIndex(command => command.id === item.id);
      const ongoing = run.activeCommands.get(item.id);
      const previous = ongoing?.command || t.commands[index];
      const command = { id: item.id, text: clip(item.command ?? previous?.text, 1200), status: item.status ?? previous?.status,
        code: item.exitCode ?? previous?.code ?? null, output: tail(item.aggregatedOutput || previous?.output) };
      ongoing?.timer?.clear();
      run.activeCommands.delete(item.id);
      if (!finished && !run.finished && command.status === 'inProgress') {
        const ms = t.timeouts?.commandTimeoutMs ?? this.commandIdleMs;
        const timer = watchdog(ms, () => this.timeout(t, run, 'command_idle', ms, 'Codex 命令长时间无输出卡死，已中断。',
          `连续 ${ms} 毫秒未收到命令输出或状态更新。\n命令：${clip(command.text, 900)}\n最后输出：${tail(command.output, 1200) || '（无）'}`));
        run.activeCommands.set(item.id, { command, timer });
      }
      if (index < 0 && run.commandIds.has(item.id)) return;
      run.commandIds.add(item.id);
      if (index >= 0) t.commands[index] = command;
      else {
        t.commands.push(command);
        if (t.commands.length > maxRecentCommands) t.commands.shift();
      }
      t.command = t.commands.at(-1);
      t.current = finished ? '命令结束，Codex 正在分析结果' : clip(command.text, 400);
      if (method !== 'item/updated') this.store.log(t, 'command', (finished ? '结束 ' + (item.exitCode ?? command.status) : '执行') + ' · ' + command.text);
    } else if (item.type === 'fileChange') {
      t.current = (finished ? '已处理文件 ' : '正在修改 ') + (item.changes || []).map(c => c.path).join('、');
      this.store.log(t, 'file', t.current);
    } else if (item.type === 'mcpToolCall' || item.type === 'webSearch') {
      t.current = (finished ? '已完成 ' : '正在执行 ') + (item.tool || item.query || item.type);
      this.store.log(t, 'tool', t.current);
    } else return;
    this.saveObservation(t, run);
  },

  saveObservation(t, run) {
    // These events describe work that already happened. Retry the latest snapshot,
    // never the RPC or event handler that produced its commands and counters.
    if (run.nextObservationWrite > Date.now()) { this.store.preview(t); return; }
    try { this.store.persist(t); run.nextObservationWrite = 0; }
    catch (error) {
      if (!Number.isInteger(error.errcode)) throw error;
      if (!run.nextObservationWrite) console.error('[codex-relay] 执行事件等待存储恢复', t.id, error.message);
      run.nextObservationWrite = Date.now() + 1000;
      this.store.preview(t);
    }
  },

  markStop(t, kind, details) {
    const run = this.runs.get(t.id), intent = {kind,details};
    try { this.store.persist({ ...t, intent, status:'stopping', current:'等待 Codex 停止写入' }); }
    catch (error) {
      if (!run || !Number.isInteger(error.errcode)) throw error;
      // Deny native requests and interrupt overdue commands even while SQLite is
      // unavailable. The terminal transaction can commit this same local intent.
      run.fallbackStop = intent;
      console.error('[codex-relay] 停止意图等待存储恢复', t.id, error.message);
    }
    if (run) clearWatchdogs(run);
  },

  async interrupt(t, run) {
    if (!run.rpc) return;
    if (!run.interruptSent && t.threadId && t.turnId) {
      run.interruptSent = true;
      run.rpc.request('turn/interrupt', { threadId: t.threadId, turnId: t.turnId }).catch(() => {});
    }
    if (run.interrupting) return;
    run.interrupting = true;
    // A disconnected or wedged CLI must relinquish the workspace before takeover returns.
    const timer = setTimeout(() => { run.rpc.close().catch(() => {}); run.end(); }, 2500);
    try { await run.ended; } finally { clearTimeout(timer); }
  },
};
