#!/usr/bin/env python3
import json, os, signal, sys, threading, time, uuid
from pathlib import Path

root=Path(os.environ["RELAY_FIXTURE"])
def save_thread(thread, turns):
    # Per-thread files allow simultaneous read-only and write tasks.
    (root/(thread+".history")).write_text(json.dumps(turns))
def turns(thread):
    path=root/(thread+".history")
    return json.loads(path.read_text()) if path.exists() else []
def send(x): print(json.dumps(x),flush=True)
def reply(x, data): send({"id":x["id"],"result":data})
def event(name,data): send({"method":name,"params":data})
def permissions(params):
    return {key: params[key] for key in ("sandbox", "approvalPolicy", "sandboxPolicy") if key in params}

def keep_turn_active(thread_id, turn_id, command_id):
    for _ in range(20):
        time.sleep(.1)
        event("item/commandExecution/outputDelta", dict(threadId=thread_id, turnId=turn_id, itemId=command_id, delta="heartbeat\n"))
    (root / (thread_id + '.heartbeat')).touch()


def keep_rpc_active(thread_id, turn_id, command):
    for step in range(20):
        time.sleep(.1)
        params = dict(threadId=thread_id, turnId=turn_id)
        if step < 3:
            event('item/updated', dict(params, item=dict(command, aggregatedOutput='last command log\n')))
        else:
            event('item/agentMessage/delta', dict(params, itemId='message', delta='unrelated RPC activity'))


def report_usage(prior):
    def counts(n):
        return dict(totalTokens=9*n, inputTokens=6*n, outputTokens=3*n, cachedInputTokens=2*n,
                    cacheWriteInputTokens=n, reasoningOutputTokens=n)
    previous_units = prior.get('fixtureUsageUnits', 0)
    units = previous_units + (2 if previous_units else 3)
    window = 32000 if previous_units else 100000
    first = dict(total=counts(previous_units + 1), last=counts(1), modelContextWindow=window)
    final = dict(total=counts(units), last=counts(units - previous_units - 1), modelContextWindow=window)
    event('thread/tokenUsage/updated', dict(threadId=thread, turnId=turn['id'], tokenUsage=first))
    if previous_units:
        # A delayed historical notification must not replace the current turn's usage.
        event('thread/tokenUsage/updated', dict(threadId=thread, turnId=prior['id'], tokenUsage=prior['fixtureUsage']))
    for _ in range(2):
        event('thread/tokenUsage/updated', dict(threadId=thread, turnId=turn['id'], tokenUsage=final))
    turn.update(fixtureUsage=final, fixtureUsageUnits=units)


def report_changes(large=False):
    change = dict(path='draft.txt', kind={'type': 'add'}, diff='draft\n')
    item = dict(id='patch', type='fileChange', status='completed', changes=[change])
    event('item/completed', dict(threadId=thread, turnId=turn['id'], item=item))
    diff = ('diff --git a/telemetry.txt b/telemetry.txt\n--- /dev/null\n+++ b/telemetry.txt\n'
            '@@ -0,0 +1 @@\n+latest\n')
    if large:
        diff += ('diff --git a/large.txt b/large.txt\n--- /dev/null\n+++ b/large.txt\n'
                 '@@ -0,0 +1 @@\n+' + 'x' * 131072 + '\n'
                 'diff --git a/deleted.txt b/deleted.txt\n--- a/deleted.txt\n+++ /dev/null\n'
                 '@@ -1 +0,0 @@\n-old\n')
    event('turn/diff/updated', dict(threadId=thread, turnId=turn['id'], diff=diff))


def finish(kind, deliver=True):
    data={"outcome":kind,"summary":"验证交付" if kind=="done" else "缺输入","evidence":"测试证据","next":"由反重力补输入" if kind=="blocked" else ""}
    if 'GEMINI_ARCHIVE' in turn['items'][0]['content'][0]['text']:
        data.update(summary='证据🧭'*4200+'原文尾',evidence='核对完成')
    if '仅核对新增材料' in turn['items'][0]['content'][0]['text']:
        data['summary'] = '新增材料已核对'
    if discussion:
        data["disagreement"] = ""
        if "WIDE_CONTEXT" in turn["items"][0]["content"][0]["text"]:
            data.update(summary="摘要" * 700, evidence="证据" * 900, disagreement="替代解释仍需源数据")
        if "LONG_ASTRA" in turn["items"][0]["content"][0]["text"]:
            data.update(summary="甲" * 2999 + "🌱" + "结" * 5000 + "结论尾",
                        evidence="证据" * 12000 + "证据尾",
                        disagreement="反例" * 3200 + "分歧尾", next="建议" * 2400 + "建议尾")
    i={"type":"agentMessage","text":json.dumps(data),"id":"message","phase":"final_answer"}
    if deliver: event("item/completed", dict(threadId=thread,turnId=turn["id"],item=i))
    turn["items"].append(i); turn["status"]="completed"; save_thread(thread,records)
    if deliver: event("turn/completed",dict(threadId=thread,turn=turn))

def finish_after_release():
    while not (root / (thread + '.release')).exists():
        time.sleep(.02)
    finish('done')

for raw in sys.stdin:
    x=json.loads(raw); m=x.get("method"); p=x.get("params",{})
    if m=="initialize": reply(x,{"userAgent":"fixture","platformOs":"linux"})
    elif m in ["thread/start","thread/resume"]:
        thread=p.get("threadId") or str(uuid.uuid4()); records=turns(thread)
        metadata=root/(thread+".thread.json")
        if m=="thread/start":
            metadata.write_text(json.dumps({"developerInstructions":p["developerInstructions"], "names":[]}))
            event("thread/started", {"thread":{"id":thread}})
        elif not metadata.exists() and not records:
            send({"id":x["id"],"error":{"message":"fixture session missing"}})
            continue
        selected_model=p.get("model")
        if selected_model not in ("gpt-6-luna","gpt-6.1-terra","gpt-6.2-sol","gpt-6.2-astra","gpt-6.3-astra"): sys.exit(3)
        selected_effort=p["config"]["model_reasoning_effort"]
        thread_method=m
        thread_instructions=p.get("developerInstructions")
        thread_config=p["config"]
        thread_permissions=permissions(p)
        thread_cwd=p["cwd"]
        attached = next((r for r in records if r.get('fixtureActive') and r['status'] == 'inProgress'), None)
        envelope={"instructionSources":[],"thread":{"id":thread,"turns":[],"cwd":str(Path(thread_cwd).resolve()),"status":{"type":"active" if attached else "idle"}}}
        if (root/"injected-source").exists():
            envelope["instructionSources"]=["AGENTS.md"]
        if (root/"unknown-sources").exists():
            envelope.pop("instructionSources")
        if (root/"unknown-history").exists():
            envelope["thread"].pop("turns")
        if (root/"unexpected-history").exists():
            envelope["thread"]["turns"]=[{"id":"old"}]
        reply(x,envelope)
        if records and 'fixtureUsage' in records[-1]:
            event('thread/tokenUsage/updated', dict(threadId=thread, turnId=records[-1]['id'], tokenUsage=records[-1]['fixtureUsage']))
        if records and records[-1].get('fixtureReplayCompletion') and records[-1]['status'] == 'completed':
            event('turn/completed', dict(threadId=thread, turn=records[-1]))
    elif m=="thread/name/set":
        assert p['threadId']==thread
        info=json.loads(metadata.read_text()); info["names"].append(p["name"])
        metadata.write_text(json.dumps(info)); reply(x,{})
    elif m=="thread/goal/get":
        reply(x, {"goal":json.loads(metadata.read_text()).get("goal")})
    elif m=="thread/goal/set":
        info = json.loads(metadata.read_text())
        goal = {**info.get("goal", {}), **p}
        if "codex-relay-evidence-" in goal.get("objective",""):
            file = next(v for v in goal["objective"].split() if v.startswith("/tmp/codex-relay-evidence-"))
            assert len(goal["objective"]) <= 4000 and Path(file).read_text().endswith("GOAL_END")
        info["goal"] = goal
        metadata.write_text(json.dumps(info))
        reply(x, {"goal":goal})
        event("thread/goal/updated", dict(threadId=thread, turnId=None, goal=goal))
        if goal["status"] == "active":
            for i in range(2):
                ident = str(uuid.uuid4())
                started = dict(id=ident, status="inProgress", items=[])
                event("turn/started", dict(threadId=thread, turn=started))
                completed = dict(id=ident, status="completed", items=[
                    dict(type="agentMessage", text="Goal evidence" if i else "Intermediate progress")])
                records.append(completed)
                save_thread(thread, records)
                event("turn/completed", dict(threadId=thread, turn=completed))
            goal["status"] = "complete"
            metadata.write_text(json.dumps(info))
            event("thread/goal/updated", dict(threadId=thread, turnId=ident, goal=goal))
    elif m=="thread/turns/list":
        offset = int(p.get('cursor', 0))
        page = list(reversed(records))[offset:offset + p['limit']]
        end = offset + len(page)
        items_view = p.get('itemsView', 'summary')
        with (root / (thread + '.history-rpc')).open('a') as stream:
            stream.write(json.dumps(dict(method=m, itemsView=items_view, limit=p['limit'])) + '\n')
        if items_view == 'summary':
            summaries = [dict(t, itemsView='summary', items=[item for item in t['items']
                if item['type'] in ('userMessage', 'agentMessage')]) for t in page]
        else:
            summaries = [dict(t, itemsView='full') for t in page]
        reply(x, {"data":summaries, "nextCursor":str(end) if end < len(records) else None})
        if attached and attached in page:
            turn = attached
            discussion = turn['fixtureDiscussion']
            threading.Thread(target=finish_after_release, daemon=True).start()
    elif m=="thread/items/list":
        assert p['threadId']==thread and p['sortDirection']=='asc'
        assert p['deferOutput']=={'commandExecution':True, 'mcpToolCall':True}
        target = next(t for t in records if t['id']==p['turnId'])
        offset = int(p.get('cursor', 0))
        end = offset + p['limit']
        with (root / (thread + '.history-rpc')).open('a') as stream:
            stream.write(json.dumps(dict(method=m, turnId=p['turnId'])) + '\n')
        reply(x, {"data":[dict(turnId=target['id'], item=item) for item in target['items'][offset:end]],
                  "nextCursor":str(end) if end < len(target['items']) else None})
    elif m=="turn/start":
        assert (p["model"],p["effort"])==(selected_model,selected_effort)
        assert (p["effort"] in ("low","medium","high","xhigh","max") or
                (selected_model=="gpt-6.1-terra" and p["effort"]=="ultra") or
                (selected_model=="gpt-6.3-astra" and p["effort"] in ("ultra","persistent")))
        assert p["outputSchema"]["additionalProperties"] is False
        discussion = "disagreement" in p["outputSchema"]["properties"]
        if discussion:
            assert selected_model in ("gpt-6.2-astra", "gpt-6.3-astra")
            assert (thread_permissions["sandbox"], thread_permissions["approvalPolicy"]) == ("read-only", "on-request")
            assert "Astra Max" not in thread_instructions
            assert permissions(p) == {"approvalPolicy": "on-request", "sandboxPolicy": {"type": "readOnly", "networkAccess": True}}
        text=p["input"][0]["text"]; turn={"id":str(uuid.uuid4()),"status":"inProgress","items":[{"type":"userMessage","content":p["input"]}]}
        recovered = "上轮中断" in text
        survives_worker = "HOLD crash" in text and not recovered
        if survives_worker:
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        turn["rpcProfiles"]={thread_method:[selected_model,selected_effort],m:[p["model"],p["effort"]]}
        turn["rpcPermissions"]={thread_method:thread_permissions,m:permissions(p)}
        turn["rpcThread"]={"args":sys.argv[1:], "developerInstructions":thread_instructions, "config":thread_config}
        turn["cwd"]={"rpc":thread_cwd,"process":str(Path.cwd())}
        records.append(turn); save_thread(thread,records)
        if os.environ.get('RELAY_BENCH_WORK_MS'):
            time.sleep(int(os.environ['RELAY_BENCH_WORK_MS']) / 1000)
        if 'DROP_START_ACK' in text and '继续指令：' not in text:
            finish('done', deliver=False)
            sys.exit(255)
        reply(x,{"turn":turn}); event("turn/started",dict(threadId=thread,turn=turn))
        c={"id":str(uuid.uuid4()),"type":"commandExecution","command":"python -m pytest","status":"inProgress","exitCode":None}
        event("item/started",dict(threadId=thread,turnId=turn["id"],item=c))
        event("item/commandExecution/outputDelta",dict(threadId=thread,turnId=turn["id"],itemId=c["id"],delta="fixture log\n"))
        heartbeat = "HOLD HEARTBEAT" in text
        command_stall = 'HOLD COMMAND_STALL' in text
        if not heartbeat and not command_stall:
            c.update(status="failed",exitCode=1); event("item/completed",dict(threadId=thread,turnId=turn["id"],item=c))
        if 'GEMINI_ARCHIVE' in text:
            changes=[dict(path='scope/数据%04d.txt'%i,kind={'type':'add'},diff='test\n') for i in range(537)]
            event('item/completed',dict(threadId=thread,turnId=turn['id'],
                  item=dict(id='wide-patch',type='fileChange',status='completed',changes=changes)))
        if 'TELEMETRY' in text:
            report_usage(records[-2] if len(records) > 1 else {})
            if 'KEEP_DIFF' not in text and not ('STREAM_RECOVERY' in text and recovered):
                report_changes(large='TELEMETRY_LARGE' in text)
        if "MULTI_COMMAND" in text:
            pending = []
            for step in range(1, 6):
                item = dict(id=str(uuid.uuid4()), type="commandExecution", command=f"fixture-step-{step}", status="inProgress")
                event("item/started", dict(threadId=thread, turnId=turn["id"], item=item))
                pending.append(item)
            streaming = "BENCH_STREAM_STATE" in text
            if streaming:
                for frame in range(1, 21):
                    for step in (4, 5):
                        output = f"verification for command {step}\n" * 14 + f"stream-{frame}-command-{step}\n"
                        event("item/commandExecution/outputDelta", dict(threadId=thread, turnId=turn["id"],
                              itemId=pending[step-1]["id"], delta=output))
                    time.sleep(.045)
            for step, item in reversed(list(enumerate(pending, 1))):
                output = f"output-{step}\n"
                if "BENCH_LONG_STATE" in text and not streaming:
                    output = f"fixture command {step} verified a section of retained output.\n" * 180 + output
                event("item/commandExecution/outputDelta", dict(threadId=thread, turnId=turn["id"], itemId=item["id"], delta=output))
                item.update(status="failed" if step == 1 else "completed", exitCode=7 if step == 1 else 0)
                event("item/completed", dict(threadId=thread, turnId=turn["id"], item=item))
        if 'DROP_ACTIVE' in text and '继续指令：' not in text:
            turn['fixtureActive'] = True
            turn['fixtureDiscussion'] = discussion
            save_thread(thread, records)
            sys.exit(255)
        if ('DROP_COMPLETION' in text and '继续指令：' not in text) or 'DROP_FOLLOWUP_RESULT' in text:
            turn['fixtureReplayCompletion'] = True
            finish('done', deliver=False)
            print('fixture SSH connection lost after remote completion', file=sys.stderr, flush=True)
            sys.exit(255)
        elif survives_worker: time.sleep(60)
        elif recovered or "QUICK" in text: finish("done")
        elif "NATIVE" in text:
            send({"id":890,"method":"item/commandExecution/requestApproval","params":{"threadId":thread,"turnId":turn["id"],"command":"example","reason":"needs host"}})
        elif "BLOCK" in text: finish("blocked")
        elif command_stall:
            threading.Thread(target=keep_rpc_active, args=(thread, turn["id"], c), daemon=True).start()
        elif heartbeat:
            threading.Thread(target=keep_turn_active, args=(thread, turn["id"], c["id"]), daemon=True).start()
        elif "HOLD" not in text: finish("done")
    elif m=="turn/steer":
        (root/(thread+".steer.json")).write_text(json.dumps(p["input"]))
        reply(x,{"turnId":turn["id"]})
        if "finish" in p["input"][0]["text"]: finish("done")
    elif m=="turn/interrupt":
        if 'IGNORE_INTERRUPT' in text:
            continue
        reply(x,{})
        if turn["status"]=="inProgress":
            turn["status"]="interrupted";save_thread(thread,records);event("turn/completed",dict(threadId=thread,turn=turn))
