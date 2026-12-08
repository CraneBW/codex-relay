import { outcome } from '../codex.mjs';
import { executionText } from '../prompt-scope.mjs';
import { clip } from '../store.mjs';
import { stoppedResult } from './task.mjs';
import { clearWatchdogs } from './timeouts.mjs';

const maxGoalObjective = 4000;
const nativeGoalMarker = runKey => '[codex-relay:' + runKey + ']\n';
export const maxGoalText = maxGoalObjective - nativeGoalMarker('0'.repeat(36)).length;

export const nativeGoal = {
  async executeGoal(t, run, ended, initialPrompt) {
    const { rpc } = run;
    const args = { threadId:t.threadId };
    run.goalMarker = nativeGoalMarker(t.runKey);
    const { goal } = await rpc.request('thread/goal/get', args);
    if (t.intent || run.fallbackStop) return;
    const sameGoal = goal?.objective?.startsWith(run.goalMarker);
    if (sameGoal) {
      run.goalActive = goal.status === 'active';
      run.goalStatus = run.goalActive ? 'active' : undefined;
      const { data } = await rpc.request('thread/turns/list', { ...args, limit:1, itemsView:'full', sortDirection:'desc' });
      if (data[0]?.status === 'inProgress') this.recordTurn(t, run, data[0].id);
      else run.goalTurn = data[0];
      if (!['active','paused'].includes(goal.status) || run.goalTurn?.status === 'failed') {
        this.finishGoal(t, run, goal.status);
        return;
      }
    } else if (t.turnPending && t.recovering) {
      throw Error('无法核对原生 /goal 的执行记录，请先在目标机检查原 Codex 会话。');
    }
    const objective = sameGoal ? goal.objective
      : run.goalMarker + executionText(t.prompt) + (initialPrompt ? this.dependencyContext(t) : '');
    if (objective.length > maxGoalObjective) throw Error('原生 /goal 目标含上游材料超过 4000 字符。请将材料整理到工作区文件并派发简明目标。');
    const queued = run.goalEvents;
    delete run.goalEvents;
    run.watchingTurn = true;
    this.watchTurn(t, run);
    t.status = 'running'; t.current = 'Codex 正在执行 /goal'; t.turnPending = true;
    this.store.persist(t);
    for (const packet of queued) this.message(t, run, packet);
    if (run.finished || t.intent || run.fallbackStop) return;
    if (!run.goalActive) {
      run.goalActive = true;
      await rpc.request('thread/goal/set', { ...args, ...(!sameGoal ? { objective } : {}), status:'active', origin:'user' });
    }
    const finish = await ended;
    if (!t.intent && !run.fallbackStop && !t.savedOutcome) throw Error(finish?.error || 'Codex /goal 连接已中断。');
  },

  finishGoal(t, run, status) {
    if (run.finished || t.intent || run.fallbackStop) return;
    const turn = run.goalTurn;
    if (!turn && status === 'complete') return;
    const text = turn?.items?.filter(item => item.type === 'agentMessage').at(-1)?.text || run.final;
    run.finished = true;
    run.goalActive = status === 'active';
    clearWatchdogs(run);
    t.turnPending = false; t.recovering = false;
    t.savedOutcome = status === 'complete' ? (outcome(text) || {
      outcome:'done', summary:'Codex /goal 已完成，等待负责对话验收。', evidence:clip(text, 4000), next:'',
    }) : stoppedResult('Codex /goal 需要处理。', turn?.error?.message || text || status, '检查目标状态后继续原会话。');
    this.saveObservation(t, run);
    run.end();
  },

  goalMessage(t, run, method, params) {
    if (method === 'thread/goal/cleared') {
      this.finishGoal(t, run, 'cleared');
    } else if (method === 'thread/goal/updated') {
      if (!params.goal.objective?.startsWith(run.goalMarker)) return;
      const status = params.goal.status;
      run.goalStatus = status;
      run.goalActive = status === 'active';
      if (status !== 'active' && run.goalTurn && (!params.turnId || params.turnId === run.goalTurn.id))
        this.finishGoal(t, run, status);
    } else if (method === 'turn/started') {
      if (run.turnId === params.turn.id) return;
      run.goalTurn = null;
      run.final = '';
      this.recordTurn(t, run, params.turn.id);
      this.saveObservation(t, run);
      if (t.intent || run.fallbackStop) void this.interrupt(t, run);
    } else if (!run.turnId || params.turn.id === run.turnId) {
      this.recordTurn(t, run, params.turn.id);
      run.goalTurn = params.turn;
      if (params.turn.status !== 'completed' || run.goalStatus && run.goalStatus !== 'active')
        this.finishGoal(t, run, run.goalStatus ?? 'active');
    }
  },
};
