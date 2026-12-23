import { localEndpoint } from '../src/local-endpoint.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { readStdin } from './stdin.mjs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { reviewPacket } from '../src/terminal-guide.mjs';
import { executionNoteLimit, pendingStates, terminalLimits } from '../src/task-contract.mjs';
import { deliveryReceipt } from '../src/receipts.mjs';
import { replyText } from '../src/discussion.mjs';
import { WorkerClient } from '../src/worker-client.mjs';

// Keep the terminal's inbox, identity and transport independent of GUI hosts.
const data = join(homedir(), '.local', 'state', 'codex-relay-cli');
const digest = text => createHash('sha256').update(text).digest('hex');
Object.assign(process.env, { CODEX_RELAY_TERMINAL:'1', CODEX_RELAY_DATA:data,
  CODEX_RELAY_SOCKET_DIR:localEndpoint('cli', data) });
const help = [
  'relay 在本机当前文件夹工作。换目录时给每条命令传同一个 -C 目录。',
  '  relay gemini [--write] "任务"                    等交付或阻塞，返回本轮审核材料和操作',
  '  relay gemini --watch ID                         接回未完任务，勿重复派单',
  '  relay gemini --follow-up ID --notice 事件ID "补充要求"  继续原会话并接收下一轮',
  '  relay inbox | templates | read ID --key 全文键 --offset 0',
  '  relay files ID --key 清单键 --offset 0            逐页读取改动文件，--all 连续输出 JSONL',
  '  relay discuss --position "初步判断" "问题"         只读讨论，默认 Astra 6.3 max',
  '  relay dispatch [--write] [--wait] "任务内容"     默认只读，返回任务 ID',
  '  relay wait ID [--timeout 秒]                     等本轮完整回复，默认 120 秒',
  '  relay reply ID                                  读取本轮完整回复',
  '  relay reply ID [--wait] "补充要求或答复"         延续同一任务',
  '  relay review ID [--diff]                         读取并开始审核本轮',
  '  relay accept ID --notice 事件ID "验收依据"       仅验收已审核的这一轮',
  '  relay list [--offset N] | status ID | cancel ID | health',
  '  relay steer ID "进度指引" | recover ID | takeover ID | ask-user ID "问题"',
  '  --worktree 另建 Git 副本，--depends-on ID 可重复，--template 模板，--goal 原生持续目标。',
  '  --cwd 目录 或 -C 目录，--json 供程序读取。正文可用 - 从标准输入读。',
  '  派单可指定 --mode read|write、--title、--key 重试键、--model、--effort。',
  '  --effort persistent 使用 Astra 6.3 持续模式。等待超时后任务继续，稍后用 wait 或 reply。',
  '  正文按 UTF-16 单元计。执行派单 ' + terminalLimits.dispatch + '，普通控制 ' + executionNoteLimit +
    '，讨论单笔追问或验收 ' + terminalLimits.accept + '。',
  '  按 readPages 逐页读到 nextOffset=null。遇 reconciliation 先核对原轮次和已有写入，再补剩余步骤。',
].join('\n');
const active = new Set(pendingStates);
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const str = { type:'string' }, flag = { type:'boolean' };
function natural(value, max) {
  if (!/^\d+$/.test(value) || Number(value) > max) throw Error('请输入 0 到 ' + max + ' 的整数。');
  return Number(value);
}
function secure(path, type) {
  const stat = lstatSync(path);
  if (stat.uid !== process.getuid() || stat.mode & 0o077 || !stat[type]()) throw Error('Relay 终端后台目录或权限不匹配。');
}
function projectId(path) {
  const key = digest('codex-relay/terminal\0' + path);
  return [key.slice(0,8), key.slice(8,12), '8'+key.slice(13,16), '8'+key.slice(17,20), key.slice(20,32)].join('-');
}
function print(task, json) {
  if (json) return console.log(JSON.stringify(task));
  if (task.tasks) {
    console.log('本目录共 ' + task.total + ' 项任务');
    for (const item of task.tasks) console.log(item.id, item.status, item.title);
    return;
  }
  if (task.capabilities) return console.log('Relay', task.version, task.buildId, '· 终端后台已连接');
  console.log(task.id, task.status, task.executionCwd || task.cwd || '');
  if (task.waitInfo) console.log(JSON.stringify(task.waitInfo));
  if (task.worktreePath) console.log('工作树',task.worktreePath,task.mergeStatus || '',task.mergeError || '');
  if (task.noticeId) console.log('事件', task.noticeId);
  if (task.filesKey) console.log('改动文件',task.changedFilesTotal,'项。用 relay files',task.id,'--key',task.filesKey,'--all 读取。');
  if (task.waitTimedOut) console.log('等待时间已到，任务继续执行。用 relay wait ' + task.id + ' 获取回复。');
  console.log(replyText(task.result) || task.current || '');
  if (task.diff) console.log(task.diff);
}

async function main() {
  const { values:v, positionals:[verb, ...args] } = parseArgs({allowPositionals:true, options:{
    cwd:{ ...str, short:'C' }, json:flag, help:{ ...flag, short:'h' }, write:flag, mode:str,
    watch:str, 'follow-up':str, 'depends-on':{...str,multiple:true}, 'skip-merge':flag,
    template:str, worktree:flag, difficulty:str, position:str, materials:str, goal:flag, graph:str,
    wait:flag, timeout:str, key:str, title:str, model:str, effort:str, notice:str, diff:flag, offset:str, all:flag,
  }});
  if (!verb || verb === 'help' || v.help) return console.log(help);
  const gemini = verb === 'gemini';
  if (v.watch !== undefined || v['follow-up'] !== undefined) {
    if (!gemini || v.watch !== undefined && v['follow-up'] !== undefined) throw Error('请选择一种 Gemini 操作。');
    args.unshift(v.watch ?? v['follow-up']);
  }
  const cmd = !gemini ? verb : v.watch !== undefined ? 'wait' : v['follow-up'] !== undefined
    ? 'reply' : v.position !== undefined ? 'discuss' : 'dispatch';
  if (gemini) { delete v.watch; delete v['follow-up']; }
  const shared = ['title','key','model','effort','wait','timeout','depends-on','graph'];
  const supported = { dispatch:[...shared,'write','mode','difficulty','template','goal','worktree'],
    discuss:[...shared,'position','materials'], list:['offset'], inbox:[], templates:[], read:['key','offset'],
    files:['key','offset','all'],
    steer:[], 'ask-user':['notice'], recover:['notice','wait','timeout'], takeover:[],
    status:[], wait:['timeout','diff'], reply:['wait','timeout','diff','notice'], review:['diff','notice'], accept:['notice','skip-merge'], cancel:[], health:[] };
  if (!Object.hasOwn(supported,cmd)) throw Error(help);
  for (const name of Object.keys(v)) if (!['json','cwd',...supported[cmd]].includes(name))
    throw Error(cmd + ' 不支持 --' + name);
  const cwd = realpathSync.native(resolve(v.cwd || '.'));
  if (!statSync(cwd).isDirectory()) throw Error('请指定本地文件夹。');
  if (v.graph !== undefined && (!v.graph.trim() || v.graph.length>140)) throw Error('任务组 ID 须为 1 至 140 字符。');
  const id = ['dispatch','discuss','list','inbox','templates','health'].includes(cmd) ? null : args.shift();
  if (id !== null && !uuid.test(id || '')) throw Error('请提供完整任务 ID。');
  if (args.length && !['dispatch','discuss','reply','accept','steer','ask-user'].includes(cmd)) throw Error('参数过多。');
  const body = (args.length === 1 && args[0] === '-' ? await readStdin() : args.join(' ')).trim();
  if ((cmd === 'dispatch' && !v.template || ['discuss','accept','steer','ask-user'].includes(cmd) || cmd === 'reply' && (args.length || gemini)) && !body)
    throw Error('请填写任务内容、回复或验收依据。');
  if (['实际核对的证据和结论','具体问题和新证据','必须由用户决定的事项'].includes(body)) throw Error('请将示例文字换成实际依据。');
  if (body.length > (terminalLimits[cmd] ?? 10000)) throw Error('正文超出长度限制，请用本地文件提供材料。');
  if (v.notice !== undefined && !uuid.test(v.notice) || (cmd === 'accept' || gemini && cmd === 'reply') && !v.notice)
    throw Error('请用 --notice 指定 review 返回的本轮事件 ID。');
  const timeout = natural(v.timeout ?? (gemini ? '300' : '120'), 86400);
  if (cmd === 'read' && !v.key) throw Error('请指定 --key 全文键。');
  const { socketDir, socketPath } = await import('../src/paths.mjs');
  const { sign, contextKey } = await import('../src/context.mjs');
  secure(socketDir,'isDirectory'); secure(socketPath,'isSocket'); secure(contextKey,'isFile');
  const client = new WorkerClient(socketPath);
  const origin = projectId(cwd), roots = [cwd];
  const call = (method,fields) => client.request(method,{ ...fields, origin, roots, hostProof:sign(origin,roots) });
  const read = (target,fields={}) => call('inspect',{ id:target, include:['full'], ...fields });
  try {
    if (cmd === 'health') return print(await client.request('health',{}),v.json);
    if (cmd === 'files') {
      if (!uuid.test(v.key || '')) throw Error('请用 --key 指定当前 filesKey。');
      let filesOffset = natural(v.offset ?? '0',Number.MAX_SAFE_INTEGER);
      do {
        const page = await call('inspect',{id,filesKey:v.key,filesOffset});
        if (!v.all) return console.log(JSON.stringify(page));
        for (const file of page.changedFiles) {
          if (!process.stdout.write(JSON.stringify(file) + '\n')) await new Promise(resolve => process.stdout.once('drain',resolve));
        }
        filesOffset = page.nextOffset;
      } while (filesOffset !== null);
      return;
    }
    if (cmd === 'templates') return console.log(JSON.stringify(await call('templates',{})));
    if (cmd === 'read') return console.log(JSON.stringify(await call('inspect',{id,replyKey:v.key,replyOffset:natural(v.offset ?? '0',Number.MAX_SAFE_INTEGER)})));
    if (cmd === 'inbox') {
      const tasks = [];
      for (let offset=0; ; offset+=40) {
        const page = await call('inspect',{offset});
        tasks.push(...page.tasks.filter(t=>['review','blocked','waiting_user'].includes(t.status)));
        if (offset+40>=page.total) break;
      }
      return print({total:tasks.length,tasks},v.json);
    }
    if (cmd === 'list') return print(await call('inspect',{offset:natural(v.offset ?? '0',10000000)}),v.json);
    let task;
    if (cmd === 'dispatch' || cmd === 'discuss') {
      const mode = v.mode ?? (v.write ? 'write' : 'read');
      if (!['read','write'].includes(mode) || v.write && mode !== 'write') throw Error('请选择 read 或 write。');
      const requestKey = v.key ?? randomUUID(), title = (v.title ?? (body || v.template).split('\n')[0].slice(0,80)).trim();
      if (!requestKey.trim() || requestKey.length > 140 || !title || title.length > 160) throw Error('任务标题或重试键无效。');
      const dependsOn = v['depends-on'];
      if (dependsOn && (dependsOn.length > 24 || dependsOn.some(k=>!k.trim() || k.length>140))) throw Error('依赖最多 24 项，每项传任务 ID 或重试键。');
      const common = { cwd, requestKey, title, model:v.model, effort:v.effort, dependsOn, graphId:v.graph };
      if (cmd === 'discuss') {
        if (!v.position?.trim() || v.position.length>7000 || v.materials?.length>10000) throw Error('讨论需用 --position 给出初步判断，最多 7000 字，材料最多 10000 字。');
        task = await call('discuss',{...common,question:body,position:v.position,materials:v.materials});
      } else {
        task = await call('dispatch',{...common,goal:body,mode,difficulty:v.difficulty,
          worktree:v.worktree ?? false, goalMode:v.goal, template:v.template });
      }
    } else if (cmd === 'reply' && body) {
      const latest = await call('inspect',{id, include:[], expectedNotice:v.notice});
      if (active.has(latest.status)) throw Error('本轮仍在执行，请先等待回复。');
      if (latest.status === 'review' && latest.kind === 'discussion')
        await call('inspect',{id,review:true,expectedNotice:latest.noticeId,include:[]});
      task = await call('control',{id, action:'resume', note:body, resumeIntent:'followup', expectedNotice:latest.noticeId});
    } else if (['recover','steer','ask-user','takeover'].includes(cmd)) {
      await call('control',{id, action:cmd === 'recover' ? 'resume' : cmd.replace('-','_'),
        resumeIntent:cmd === 'recover' ? 'recover' : undefined, note:body || undefined, expectedNotice:v.notice});
      task = await read(id);
    } else if (cmd === 'accept' || cmd === 'cancel') {
      await call('control',{ id, action:cmd, note:body || undefined, expectedNotice:v.notice, mergeStrategy:v['skip-merge'] ? 'skip' : undefined });
      task = await read(id);
    } else if (cmd === 'review') {
      const current = await call('inspect',{ id, include:[], expectedNotice:v.notice });
      if (!['review','blocked'].includes(current.status)) throw Error('当前任务没有待审核或待处理的事件。');
      task = await read(id, { expectedNotice:current.noticeId, [current.status === 'review' ? 'review' : 'acknowledge']:true });
    } else task = await read(id, { expectedNotice:v.notice });
    if (gemini || v.wait || cmd === 'wait' || v.timeout !== undefined) {
      const end = Date.now() + timeout*1000;
      if (!v.json && active.has(task.status)) console.error('等待', task.id);
      while (active.has(task.status) && Date.now() < end) {
        const signal = AbortSignal.timeout(Math.max(1,end-Date.now()));
        try { task = await client.request('desktopWait',{id:task.id,origin,roots,hostProof:sign(origin,roots)},signal); }
        catch (error) { if (!signal.aborted) throw error; break; }
      }
      task = await read(task.id);
      if (active.has(task.status)) task.waitTimedOut = true;
    }
    if (gemini) {
      if (['review','blocked'].includes(task.status))
        task = await read(task.id,{expectedNotice:task.noticeId,[task.status === 'review' ? 'review' : 'acknowledge']:true});
      const preview = deliveryReceipt('inspect',{include:['diff']},task);
      const packet = reviewPacket(preview);
      const { result, diff } = preview;
      if (result?.previewOnly) delete result.readFull;
      return console.log(JSON.stringify({id:task.id,status:task.status,noticeId:task.noticeId,threadId:task.threadId,cwd,executionCwd:task.executionCwd,
        mode:task.mode,model:task.model,effort:task.effort,goalMode:task.goalMode, ...packet,current:task.current,result,diff:packet.diffReplyKey ? undefined : diff}));
    }
    const { id:taskId, status, title, mode, model, effort, current, noticeId, threadId, result, waitTimedOut, executionCwd, requestKey } = task;
    print({ id:taskId, status, title, cwd,waitInfo:task.waitInfo, worktreePath:task.worktreePath, mergeStatus:task.mergeStatus,
      mergeError:task.mergeError, conflicts:task.conflicts, executionCwd, mode, model, effort, current, noticeId, threadId, requestKey,
      filesKey:task.filesKey, changedFilesTotal:task.changedFilesTotal, reconciliation:task.reconciliation, goalMode:task.goalMode,
      result, waitTimedOut, ...(v.diff ? {diff:task.diff, diffTruncated:task.diffTruncated} : {}) }, v.json);
  } finally { client.close(); }
}

if (process.argv.length === 3 && process.argv[2] === '--worker') {
  await import('../sidecars/events/worker.mjs');
} else main().catch(error => {
  const message = ['ENOENT','ECONNREFUSED'].includes(error.code) && error.message.includes(process.env.CODEX_RELAY_SOCKET_DIR)
    ? 'Relay 终端后台未连接，请检查 codex-relay-cli 服务。' : error.message;
  console.error(process.argv.includes('--json') ? JSON.stringify({error:message}) : message);
  process.exitCode = 1;
});
