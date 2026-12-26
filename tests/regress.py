import hashlib, json, shutil, socket, sqlite3, subprocess, sys, threading, uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from probe import ENV, MCP as ProbeMCP, NOTICES, ORIGIN, PROJECT, ROOT, TEMP, messages, notice, start_worker, until


class MCP(ProbeMCP):
    def call(self, name, args):
        if name in {"relay_inspect", "relay_control"} and args.get("id") and "include" not in args:
            args = {**args, "include": ["full"]}
        return super().call(name, args)

ENV["CODEX_HOME"]=str(TEMP/"fake-home")
ENV["CODEX_RELAY_CODEX"]=str(Path(__file__).parent.resolve()/"fake_codex.py")
REVIEW_FILE = TEMP / 'review-instructions.md'
REVIEW_READS = TEMP / 'review-reads.log'
REVIEW_MARKER = 'PRIVATE_REVIEW_FIXTURE'
REVIEW_FILE.write_text(REVIEW_MARKER)
audit = TEMP / 'review-audit.mjs'
audit.write_text('''import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (file === process.env.CODEX_RELAY_REVIEW_PROMPT) fs.appendFileSync(process.env.RELAY_REVIEW_READS, 'read\\n');
  return read(file, ...args);
};
syncBuiltinESMExports();
''')
ENV.update(CODEX_RELAY_REVIEW_PROMPT=str(REVIEW_FILE), RELAY_REVIEW_READS=str(REVIEW_READS),
           NODE_OPTIONS=(ENV.get('NODE_OPTIONS', '') + ' --import=' + audit.as_uri()).strip())
ssh_fixture = TEMP / 'fixture-ssh'
ssh_fixture.write_text('''#!/usr/bin/env python3
import os, sys
host, command = sys.argv[-2:]
if host == 'fixture-offline' or (host == 'fixture-partition' and os.path.exists(os.path.join(os.environ['RELAY_FIXTURE'], 'partition-active'))):
    print('test host unavailable', file=sys.stderr)
    sys.exit(255)
if host == 'fixture-no-codex':
    os.environ['CODEX_RELAY_CODEX'] = '/fixture/codex-missing'
os.execv('/bin/sh', ['/bin/sh', '-c', command])
''')
ssh_fixture.chmod(0o700)
ENV['CODEX_RELAY_SSH'] = str(ssh_fixture)
ENV.update(CODEX_RELAY_MAX_CONCURRENT="4", CODEX_RELAY_TURN_IDLE_MS="1800000", CODEX_RELAY_COMMAND_IDLE_MS="600000",
           CODEX_RELAY_NOTICE_MAX_ATTEMPTS="12")
ENV["CODEX_RELAY_TEMPLATES"] = json.dumps({
    "isolated-fix": {"name": "隔离修复", "goal": "QUICK 修复", "worktree": True,
                     "description": "在独立 Worktree 中修复", "promptHint": "用 isolated-fix 模板修复当前项目。"},
})

luna, terra, sol = "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"
astra, astra62 = "gpt-6.3-astra", "gpt-6.2-astra"
default_read = ("default", "read-only", "on-request")
default_write = ("default", "workspace-write", "on-request")
auto_write = ("auto", "workspace-write", "never")
full_access = ("full", "danger-full-access", "never")
access_fields = ("permission", "sandbox", "approvalPolicy")


def process_exited(pid):
    result = subprocess.run(["ps", "-p", str(pid), "-o", "stat="], capture_output=True, text=True)
    state = result.stdout.strip()
    return not state or state.startswith("Z")


def assert_profile(view, model, effort, difficulty):
    assert (view["model"], view["effort"], view["difficulty"]) == (model, effort, difficulty), view


def check_profile(m, task, model, effort, difficulty, thread_method):
    view = m.inspect(task)
    assert view["status"] == "review", view
    board = m.call("relay_board_changes", {})
    selected = m.call("relay_board_changes", {"selected": task})["selected"]
    displays = [selected, next(t for t in board["tasks"] if t["id"] == task)]
    if view["graphId"]:
        graph = next(g for g in board["graphs"] if g["graphId"] == view["graphId"] and g["origin"] == ORIGIN)
        displays.append(next(t for t in graph["nodes"] if t["id"] == task))
    for display in [view, *displays]:
        assert_profile(display, model, effort, difficulty)
        assert (display["kind"], display["status"]) == (view["kind"], "review"), display
    turns = json.loads((TEMP / (view["threadId"] + ".history")).read_text())
    turn = turns[-1]
    assert turn["rpcProfiles"] == {thread_method: [model, effort], "turn/start": [model, effort]}, turn
    fields = {"outcome", "summary", "evidence", "next"}
    if view["kind"] == "discussion":
        fields.add("disagreement")
    assert set(json.loads(turn["items"][-1]["text"])) == fields, turn
    return view["threadId"], board["revision"]


def rejected(call, message):
    try:
        call()
    except RuntimeError as e:
        assert message in str(e), e
    else:
        raise AssertionError("请求应被拒绝")


def assert_access(view, expected):
    assert tuple(view[key] for key in access_fields) == expected, view


def check_templates(m):
    templates = m.call("relay_templates", {})["templates"]
    by_id = {template["id"]: template for template in templates}
    assert set(by_id) == {"fix-tests", "add-tests", "code-review", "bugfix", "isolated-fix"}
    assert m.call("relay_board_changes", {})["templates"] == templates
    assert by_id['isolated-fix'] == {'id': 'isolated-fix', 'name': '隔离修复', 'mode': 'write', 'difficulty': 'standard',
        'description': '在独立 Worktree 中修复', 'promptHint': '用 isolated-fix 模板修复当前项目。', 'worktree': True}
    args = dict(requestKey="template-review", template="代码审查", target="src/", goal="QUICK 核对本次变更")
    item = m.scoped("relay_dispatch", args)
    task = item["id"]
    assert item["template"] == "code-review" and item["title"] == "代码审查"
    assert_profile(item, sol, "xhigh", "hard")
    assert_access(item, default_read)
    notice(task)
    view = m.inspect(task)
    turn = json.loads((TEMP / (view["threadId"] + ".history")).read_text())[-1]
    prompt = turn["items"][0]["content"][0]["text"]
    assert all(fragment in prompt for fragment in ("src/", "QUICK 核对本次变更", "验收标准", "文件行号"))
    assert m.scoped("relay_dispatch", {**args, "template": "code-review"})["id"] == task
    rejected(lambda: m.scoped("relay_dispatch", {**args, "target": "tests/"}), "新的 requestKey")
    rejected(lambda: m.scoped("relay_dispatch", {"requestKey": "missing-title-and-goal"}), "派单需要标题、任务")
    m.control(task, "accept")

    _, subdir = worktree_fixture("template-worktree")
    isolated = dict(requestKey="template-isolated", template="isolated-fix", cwd=str(subdir))
    item = m.scoped("relay_dispatch", isolated)
    assert item["template"] == "isolated-fix" and item["title"] == "隔离修复" and item["worktree"]
    notice(item["id"])
    board = m.call('relay_board_changes', {'selected': item['id'], 'query': 'isolated-fix', 'includeGraphs': False})
    assert board['filteredTotal'] == 1 and board['tasks'][0]['template'] == 'isolated-fix'
    assert board['selected']['worktree'] and Path(board['selected']['worktreePath']).is_dir()
    m.control(item["id"], "cancel")
    overridden = m.scoped("relay_dispatch", {**isolated, "requestKey": "template-shared", "cwd": str(PROJECT), "worktree": False})
    assert not overridden["worktree"]
    notice(overridden["id"])
    m.control(overridden["id"], "accept")
    print("PASS template discovery, rendered dispatch, idempotency and worktree defaults through MCP")


def assert_network(turn, sandbox):
    config = turn["rpcThread"]["config"]
    key = "sandbox_workspace_write.network_access"
    policy = turn["rpcPermissions"]["turn/start"].get("sandboxPolicy")
    if sandbox == "workspace-write":
        assert config.get(key) is True and policy is None, turn
    else:
        assert key not in config, turn
        if sandbox == "read-only":
            assert policy == {"type": "readOnly", "networkAccess": True}, turn


def check_access(m, task, expected, thread_method, status="review"):
    view = m.inspect(task)
    assert view["status"] == status, view
    board = m.call("relay_board_changes", {})
    changes = m.call("relay_board_changes", {"selected": task})
    displays = [view, changes["selected"], next(t for t in board["tasks"] if t["id"] == task)]
    if view["graphId"]:
        for panel in (board, changes):
            graph = next(g for g in panel["graphs"] if g["graphId"] == view["graphId"] and g["origin"] == ORIGIN)
            displays.append(next(t for t in graph["nodes"] if t["id"] == task))
    for display in displays:
        assert_access(display, expected)
    _, sandbox, approval = expected
    turn_params = {"approvalPolicy": approval}
    if sandbox == "read-only":
        turn_params["sandboxPolicy"] = {"type": "readOnly", "networkAccess": True}
    if sandbox == "danger-full-access":
        turn_params["sandboxPolicy"] = {"type": "dangerFullAccess"}
    turns = json.loads((TEMP / (view["threadId"] + ".history")).read_text())
    assert turns[-1]["rpcPermissions"] == {
        thread_method: {"sandbox": sandbox, "approvalPolicy": approval}, "turn/start": turn_params,
    }, turns[-1]
    assert_network(turns[-1], sandbox)
    recorded = [event["text"] for event in view["events"] if event["kind"] == "permission"]
    assert recorded[-1] == " · ".join(expected), recorded
    return view["threadId"]


def check_permissions(m):
    tools = {tool["name"]: tool for tool in m.req("tools/list", {})["tools"]}
    for name in ("relay_dispatch", "relay_control"):
        schema = tools[name]["inputSchema"]
        assert all(field in schema["properties"] and field not in schema["required"] for field in access_fields)
    assert all(field not in tools["relay_discuss"]["inputSchema"]["properties"] for field in access_fields)

    cases = [
        ({"mode": "read"}, default_read),
        ({"mode": "write"}, default_write),
        ({"mode": "read", "permission": "auto"}, ("auto", "read-only", "never")),
        ({"permission": "auto"}, auto_write),
        ({"permission": "full"}, full_access),
        ({"approvalPolicy": "untrusted"}, ("custom", "workspace-write", "untrusted")),
        ({"sandbox": "danger-full-access"}, ("custom", "danger-full-access", "on-request")),
        ({"permission": "full", "sandbox": "read-only"}, ("custom", "read-only", "never")),
        ({"permission": "full", "approvalPolicy": "on-request"}, ("custom", "danger-full-access", "on-request")),
    ]
    for i, (changes, expected) in enumerate(cases):
        args = dict(requestKey=f"permission-{i}", title=f"permission-{i}", goal="QUICK", graphId="permissions", **changes)
        item = m.scoped("relay_dispatch", args)
        assert_access(item, expected)
        task = item["id"]
        notice(task, timeout=12)
        check_access(m, task, expected, "thread/start")
        assert m.inspect(task)["holdsWriteLock"] == (args.get("mode", "write") == "write")
        m.control(task, "accept")

    read = dict(requestKey="invalid-read", title="invalid-read", goal="QUICK", mode="read")
    for changes in ({"permission": "full"}, {"permission": "full", "sandbox": "read-only"},
                    {"sandbox": "workspace-write"}, {"sandbox": "danger-full-access"}):
        rejected(lambda: m.scoped("relay_dispatch", {**read, **changes}), "只读任务")
    for field, invalid in zip(access_fields, ("custom", "unknown", "always")):
        rejected(lambda: m.scoped("relay_dispatch", {**read, field: invalid}), field)

    args = dict(requestKey="permission-resume", title="审批阻塞后续跑", goal="NATIVE", graphId="permissions")
    task = m.scoped("relay_dispatch", args)["id"]
    notice(task, timeout=12)
    thread = check_access(m, task, default_write, "thread/start", "blocked")
    assert "requestApproval" in m.inspect(task)["result"]["summary"]
    rejected(lambda: m.control(task, "ask_user", "确认权限", permission="full"), "仅用于 resume")
    m.control(task, "ask_user", "确认所需权限")
    for changes, expected in [
        ({"permission": "auto"}, auto_write),
        ({"permission": "full"}, full_access),
        ({}, full_access),
        ({"approvalPolicy": "untrusted"}, ("custom", "danger-full-access", "untrusted")),
        ({"sandbox": "workspace-write"}, ("custom", "workspace-write", "untrusted")),
        ({"permission": "default"}, default_write),
    ]:
        n = len(messages())
        assert_access(m.control(task, "resume", "已取得测试用例所需授权，继续原任务", **changes), expected)
        notice(task, n, timeout=12)
        assert check_access(m, task, expected, "thread/resume") == thread
        assert_access(m.scoped("relay_dispatch", {**args, "permission": "default"}), expected)
        for override in ({"permission": "auto"}, {"sandbox": "danger-full-access"}, {"approvalPolicy": "untrusted"}):
            rejected(lambda: m.scoped("relay_dispatch", {**args, **override}), "新的 requestKey")
        with sqlite3.connect(TEMP / "state" / "tasks.sqlite") as db:
            saved = json.loads(db.execute("SELECT body FROM tasks WHERE id=?", (task,)).fetchone()[0])
        assert_access(saved, expected)
        assert (saved["initialSandbox"], saved["initialApprovalPolicy"]) == default_write[1:]
    m.control(task, "accept")

    reader = m.scoped("relay_dispatch", {**read, "requestKey": "read-resume"})["id"]
    notice(reader, timeout=12)
    prior = m.inspect(reader)
    for changes in ({"permission": "full"}, {"sandbox": "workspace-write"}, {"sandbox": "danger-full-access"}):
        rejected(lambda: m.control(reader, "resume", "继续核对结果", **changes), "只读任务")
    assert m.inspect(reader)["noticeId"] == prior["noticeId"]
    m.control(reader, "accept")
    print("PASS permission presets, overrides, read guards, idempotency, persistence, original-thread resume, board and RPC")
    return len(cases) + 2


def check_routing(m):
    tools = {tool["name"]: tool for tool in m.req("tools/list", {})["tools"]}
    for name in ("relay_dispatch", "relay_control"):
        properties = tools[name]["inputSchema"]["properties"]
        assert properties["model"]["enum"] == [luna, terra, sol, astra, astra62]
        assert "persistent 仅限 Astra 6.3" in properties["effort"]["description"]
    discussion = tools["relay_discuss"]["inputSchema"]["properties"]
    assert discussion["model"]["enum"] == [astra, astra62]
    assert discussion["effort"]["default"] == "max" and "effort" not in tools["relay_discuss"]["inputSchema"]["required"]
    assert discussion["effort"]["enum"] == ["max", "low", "medium", "high", "xhigh", "ultra", "persistent"]
    invalid = {"requestKey": "invalid-route", "title": "invalid-route", "goal": "QUICK"}
    for model in (luna, sol, astra62):
        rejected(lambda: m.scoped("relay_dispatch", {**invalid, "model": model, "effort": "ultra"}),
                 f"{model} 的思考等级最高为 max")
    rejected(lambda: m.scoped("relay_dispatch", {**invalid, "model": "unknown-model"}), "model")
    rejected(lambda: m.scoped("relay_dispatch", {**invalid, "model": terra, "effort": "persistent"}), "persistent")

    cases = [
        ({"difficulty": "simple"}, luna, "low", "simple"),
        ({"difficulty": "browser"}, terra, "medium", "browser"),
        ({}, sol, "high", "standard"),
        ({"difficulty": "standard"}, sol, "high", "standard"),
        ({"difficulty": "hard"}, sol, "xhigh", "hard"),
        ({"difficulty": "exceptional"}, sol, "max", "exceptional"),
        ({"model": luna}, luna, "high", "standard"),
        ({"effort": "low"}, sol, "low", "standard"),
        ({"model": terra, "effort": "ultra"}, terra, "ultra", "standard"),
        ({"model": astra, "effort": "max", "mode": "write", "permission": "full"}, astra, "max", "standard"),
        ({"model": astra, "difficulty": "hard"}, astra, "xhigh", "hard"),
        ({"model": astra, "effort": "persistent"}, astra, "persistent", "standard"),
        ({"effort": "persistent"}, astra, "persistent", "standard"),
        ({"model": astra, "effort": "ultra"}, astra, "ultra", "standard"),
        ({"model": astra62, "effort": "max"}, astra62, "max", "standard"),
    ]
    for i, (overrides, model, effort, difficulty) in enumerate(cases):
        args = {"requestKey": f"route-{i}", "title": f"route-{i}", "goal": "QUICK", "graphId": "routing", **overrides}
        item = m.scoped("relay_dispatch", args)
        task = item["id"]
        assert item["kind"] == "execution" and item["mode"] == "write", item
        assert_profile(item, model, effort, difficulty)
        notice(task, timeout=12)
        thread, revision = check_profile(m, task, model, effort, difficulty, "thread/start")
        expected = full_access if overrides.get("permission") == "full" else default_write
        assert check_access(m, task, expected, "thread/start") == thread
        if overrides == {"effort": "persistent"}:
            assert m.scoped("relay_dispatch", {**args, "model": astra})["id"] == task
            assert not item.get("goalMode")
        if not overrides:
            for invalid_model in (luna, sol, astra62):
                rejected(lambda: m.control(task, "resume", "继续核对结果", model=invalid_model, effort="ultra"),
                         f"{invalid_model} 的思考等级最高为 max")
            rejected(lambda: m.control(task, "resume", "继续核对结果", model="unknown-model"), "model")
            n = len(messages())
            resumed = m.control(task, "resume", "继续核对结果", model=astra, effort="max", permission="auto")
            assert_profile(resumed, astra, "max", "standard")
            assert_access(resumed, auto_write)
            notice(task, n, timeout=12)
            same_thread, new_revision = check_profile(m, task, astra, "max", "standard", "thread/resume")
            assert same_thread == thread and new_revision != revision
            assert check_access(m, task, auto_write, "thread/resume") == thread
        if effort == "ultra":
            rejected(lambda: m.control(task, "resume", "继续核对结果", model=astra62),
                     f"{astra62} 的思考等级最高为 max")
        if overrides == {"effort": "low"}:
            for changes, next_model, next_effort, level in [
                ({"model": terra}, terra, "low", "standard"),
                ({"effort": "medium"}, terra, "medium", "standard"),
                ({}, terra, "medium", "standard"),
                ({"effort": "persistent"}, astra, "persistent", "standard"),
                ({}, astra, "persistent", "standard"),
                ({"effort": "max"}, astra, "max", "standard"),
                ({"difficulty": "hard"}, sol, "xhigh", "hard"),
                ({"difficulty": "simple", "effort": "high"}, luna, "high", "simple"),
                ({"difficulty": "browser", "model": sol}, sol, "medium", "browser"),
            ]:
                n = len(messages())
                resumed = m.control(task, "resume", "继续核对结果", **changes)
                assert_profile(resumed, next_model, next_effort, level)
                notice(task, n, timeout=12)
                same_thread, new_revision = check_profile(m, task, next_model, next_effort, level, "thread/resume")
                assert same_thread == thread and new_revision != revision
                revision = new_revision
            retry = m.scoped("relay_dispatch", args)
            assert retry["id"] == task
            assert_profile(retry, sol, "medium", "browser")
            rejected(lambda: m.scoped("relay_dispatch", {**args, "effort": "medium"}), "requestKey")
            rejected(lambda: m.scoped("relay_dispatch", {**args, "model": terra}), "requestKey")
        m.control(task, "accept")
    print("PASS default routes, Astra dispatch/resume, effort caps, original-profile retries, board and Codex RPC profiles")

    args = {"requestKey": "discussion", "title": "discussion", "question": "QUICK", "position": "初步判断"}
    rejected(lambda: m.scoped("relay_discuss", {**args, "model": sol}), "model")
    rejected(lambda: m.scoped("relay_discuss", {**args, "effort": "unknown"}), "effort")
    item = m.scoped("relay_discuss", args)
    assert item["kind"] == "discussion" and item["mode"] == "read", item
    task = item["id"]
    notice(task, timeout=12)
    thread, _ = check_profile(m, task, astra, "max", None, "thread/start")
    check_access(m, task, default_read, "thread/start")
    original_notice = m.inspect(task)["noticeId"]
    assert m.review(task)['reviewPrompt']
    rejected(lambda: m.control(task, "resume", "核对新证据", model=sol), "仅支持 Astra")
    rejected(lambda: m.control(task, "resume", "核对新证据", difficulty="standard"), "编码难度")
    rejected(lambda: m.control(task, "resume", "核对新证据", model=astra62, effort="ultra"), "最高为 max")
    for changes in ({"permission": "auto"}, {"permission": "full"}, {"sandbox": "workspace-write"},
                    {"sandbox": "danger-full-access"}, {"approvalPolicy": "never"}, {"approvalPolicy": "untrusted"}):
        rejected(lambda: m.control(task, "resume", "核对新证据", **changes), "讨论任务权限固定")
    assert m.inspect(task)["noticeId"] == original_notice
    n = len(messages())
    m.control(task, "resume", "核对新证据", model=astra, effort="high", permission="default",
              sandbox="read-only", approvalPolicy="on-request")
    assert "Astra 6.3 · high" in notice(task, n, timeout=12)[2]
    same_thread, _ = check_profile(m, task, astra, "high", None, "thread/resume")
    assert same_thread == thread
    check_access(m, task, default_read, "thread/resume")
    assert [msg["speaker"] for msg in m.inspect(task)["discussion"]] == ["反重力", "Astra 6.3 · max", "反重力", "Astra 6.3 · high"]
    assert m.scoped("relay_discuss", args)["id"] == task
    rejected(lambda: m.scoped("relay_discuss", {**args, "effort": "high"}), "requestKey")
    m.review(task)
    m.control(task, "accept", "已综合双方判断")

    custom = {**args, "requestKey": "custom-discussion", "effort": "medium"}
    task = m.scoped("relay_discuss", custom)["id"]
    notice(task, timeout=12)
    thread, _ = check_profile(m, task, astra, "medium", None, "thread/start")
    for overrides, effort in [({}, "medium"), ({"effort": "ultra"}, "ultra"),
                              ({"effort": "persistent"}, "persistent"), ({}, "persistent"), ({"effort": "max"}, "max")]:
        m.review(task)
        n = len(messages())
        m.control(task, "resume", "核对新证据", **overrides)
        notice(task, n, timeout=12)
        assert check_profile(m, task, astra, effort, None, "thread/resume")[0] == thread
        check_access(m, task, default_read, "thread/resume")
    m.review(task)
    m.control(task, "accept", "已核对各轮证据")
    print("PASS Astra 6.3 discussion defaults to max, selects and retains effort in one read-only thread")
    return len(cases) + 2


def check_parallel_writes(m):
    left, right = PROJECT / 'left', PROJECT / 'left-peer'
    nested = left / 'nested'
    nested.mkdir(parents=True)
    right.mkdir()

    def write(key, cwd, goal='QUICK', origin=ORIGIN, **fields):
        return m.scoped('relay_dispatch', dict(requestKey=key, title=key, goal=goal, cwd=str(cwd), **fields), origin)['id']

    a = write('left-owner', left, 'HOLD')
    foreign = str(uuid.uuid4())
    b = write('right-owner', right, 'HOLD', origin=foreign)
    def right_owner():
        return m.scoped('relay_inspect', {'id': b}, foreign)
    until(lambda: m.inspect(a)['status'] == right_owner()['status'] == 'running')
    same = write('same-directory', left, graphId='lock-graph')
    child = write('nested-directory', nested, graphId='lock-graph')
    parent = write('parent-directory', PROJECT, graphId='lock-graph')

    def waiting(task, *owners):
        info = m.inspect(task)
        assert info['status'] == 'queued' and info['threadId'] is None, info
        assert info['waitInfo'] == {'kind': 'write_lock', 'blockers': [
            {**{key: owner[key] for key in ('id', 'status', 'cwd')}, 'label': owner['title']} for owner in owners
        ]}, info
        assert all(owner['holdsWriteLock'] for owner in owners)

    for task in (same, child):
        waiting(task, m.inspect(a))
    waiting(parent, m.inspect(a), right_owner())
    panel = m.call('relay_board_changes', {'limit': 1, 'workspace': str(left)})
    graph = next(g for g in panel['graphs'] if g['graphId'] == 'lock-graph')
    assert graph['origin'] == ORIGIN and [node['id'] for node in graph['nodes']] == [same, child, parent]
    assert [node['id'] for node in graph['externalNodes']] == [a, b]
    assert all(node['holdsWriteLock'] for node in graph['externalNodes'])
    print('PASS same- and cross-conversation visible write-lock owners appear once as external graph nodes')
    m.control(a, 'steer', 'finish')
    notice(a, timeout=12)
    assert m.inspect(a)['status'] == 'review'
    waiting(child, m.inspect(a))
    m.control(a, 'accept')
    notice(same, timeout=12)
    waiting(child, m.inspect(same))
    m.control(same, 'accept')
    notice(child, timeout=12)
    m.control(child, 'accept')
    waiting(parent, right_owner())
    m.scoped('relay_control', {'id': b, 'action': 'cancel'}, foreign)
    notice(parent, timeout=12)
    m.control(parent, 'accept')
    print('PASS simultaneous non-nested writes, same/nested queues, multiple blockers and lock handoff')


def check_dag(m):
    graph = dict(graphId='research', graphTitle='  科研结果复核  ')
    a_args = dict(**graph, requestKey='research-evidence', title='核对原始证据', nodeLabel='  原始证据  ', goal='HOLD', mode='read')
    b_args = dict(**graph, requestKey='research-counterexample', title='复核解释', nodeLabel='反例分析', question='HOLD', position='初步判断')
    a = m.scoped('relay_dispatch', a_args)['id']
    b = m.scoped('relay_discuss', b_args)['id']
    until(lambda: all(m.inspect(task)['status'] == 'running' for task in (a, b)))
    a_view, b_view = m.inspect(a), m.inspect(b)
    assert a_view['cwd'] == b_view['cwd'] and a_view['mode'] == b_view['mode'] == 'read'
    assert_profile(b_view, astra, 'max', None)
    assert not a_view['holdsWriteLock'] and not b_view['holdsWriteLock']

    merge_args = dict(**graph, requestKey='research-merge', title='汇总科研结论', goal='QUICK 汇总两条证据',
                      dependsOn=[' research-evidence ', a, b_args['requestKey']])
    item = m.scoped('relay_dispatch', merge_args)
    merge = item['id']
    assert item['dependsOn'] == [a, b] and item['graphTitle'] == '科研结果复核'
    assert m.scoped('relay_dispatch', {**merge_args, 'dependsOn': [b, a]})['id'] == merge
    assert m.scoped('relay_discuss', b_args)['id'] == b
    for changes in (dict(graphId='另一个图'), dict(nodeLabel='另一个节点名'), dict(graphTitle='另一个标题'), dict(dependsOn=[a])):
        rejected(lambda: m.scoped('relay_dispatch', {**merge_args, **changes}), '新的 requestKey')
    rejected(lambda: m.scoped('relay_discuss', {**b_args, 'nodeLabel': '替换标签'}), '新的 requestKey')

    follow = m.scoped('relay_discuss', dict(graphId='research-followup', requestKey='research-followup', title='复核汇总',
        question='QUICK 复核综合判断', position='等待综合证据', dependsOn=[merge]))['id']
    rejected(lambda: m.scoped('relay_dispatch', {**a_args, 'dependsOn': [follow]}), '不能成环')
    rejected(lambda: m.scoped('relay_dispatch', {**a_args, 'dependsOn': [a]}), '任务自身')
    rejected(lambda: m.scoped('relay_dispatch', {**a_args, 'requestKey': 'self', 'dependsOn': ['self']}), '任务自身')
    rejected(lambda: m.scoped('relay_dispatch', {**a_args, 'requestKey': 'missing', 'dependsOn': ['absent']}), '当前对话内已存在')

    def waiting(expected):
        view = m.inspect(merge)
        assert view['status'] == 'queued' and view['threadId'] is None and view['turnId'] is None, view
        assert view['waitInfo'] == {'kind': 'upstream', 'blockers': expected}, view

    for task in (a, b):
        m.control(task, 'steer', 'finish')
        notice(task, timeout=12)
    a_ref = {'id': a, 'label': '原始证据', 'status': 'review'}
    b_ref = {'id': b, 'label': '反例分析', 'status': 'review'}
    waiting([a_ref, b_ref])
    a_view = m.control(a, 'accept', '反重力核对了原始分母')
    waiting([b_ref])
    m.review(b)
    b_view = m.control(b, 'accept', '反重力保留替代解释')
    notice(merge, timeout=12)
    merged = m.inspect(merge)
    assert merged['status'] == 'review' and merged['goal'] == merge_args['goal'] and merged['waitInfo'] is None
    assert merged['upstreams'] == [{**ref, 'status': 'done'} for ref in (a_ref, b_ref)]
    assert merged['downstreams'] == [{'id': follow, 'label': '复核汇总', 'status': 'queued'}]
    assert m.inspect(follow)['threadId'] is None
    turns = json.loads((TEMP / (merged['threadId'] + '.history')).read_text())
    prompt = turns[0]['items'][0]['content'][0]['text']
    assert merge_args['goal'] in prompt
    sources = json.loads(prompt.split('已验收的上游产出。以下内容供本任务引用。\n', 1)[1])
    assert sources == [{'节点': view['nodeLabel'], '任务': view['id'], '结论': view['result']['summary'],
                        '证据': view['result']['evidence'], '验收结论': view['current']} for view in (a_view, b_view)]
    m.control(merge, 'accept')
    notice(follow, timeout=12)
    assert_profile(m.inspect(follow), astra, 'max', None)
    m.review(follow)
    m.control(follow, 'accept', '复核通过')

    foreign = str(uuid.uuid4())
    foreign_args = dict(**graph, requestKey='other-conversation', title='另一对话', goal='HOLD', mode='read')
    foreign_task = m.scoped('relay_dispatch', foreign_args, foreign)['id']
    for key in (foreign_task, foreign_args['requestKey']):
        rejected(lambda: m.scoped('relay_dispatch', {**a_args, 'requestKey': 'foreign', 'dependsOn': [key]}), '当前对话内已存在')
    rejected(lambda: m.scoped('relay_discuss', {**b_args, 'requestKey': 'foreign-discuss', 'dependsOn': [a]}, foreign), '当前对话内已存在')
    m.scoped('relay_control', dict(id=foreign_task, action='cancel'), foreign)

    board = m.call('relay_board_changes', {})
    first = m.call('relay_board_changes', {'offset': 0, 'limit': 1, 'selected': merge})
    second = m.call('relay_board_changes', {'offset': 1, 'limit': 1, 'selected': merge})
    assert first['total'] == second['total'] == board['total'] and first['tasks'] != second['tasks']
    assert first['selected']['id'] == second['selected']['id'] == merge
    assert first['graphs'] == second['graphs'] == board['graphs']
    assert [(g['origin'], [t['id'] for t in g['nodes']]) for g in first['graphs'] if g['graphId'] == graph['graphId']] == [
        (ORIGIN, [a, b, merge]), (foreign, [foreign_task])]
    follow_graph = next(g for g in board['graphs'] if g['graphId'] == 'research-followup')
    assert [t['id'] for t in follow_graph['nodes']] == [follow]
    assert [t['id'] for t in follow_graph['externalNodes']] == [merge]
    with sqlite3.connect(TEMP / 'state' / 'tasks.sqlite') as db:
        saved = json.loads(db.execute('SELECT body FROM tasks WHERE id=?', (merge,)).fetchone()[0])
    assert saved['graphId'] == graph['graphId'] and saved['graphTitle'] == '科研结果复核' and saved['dependsOn'] == [a,b]
    print('PASS same-directory read and Astra concurrency, research DAG, accept gate, upstream prompt, DAG validation and isolated full graphs')
    return merge


def check_unavailable_upstreams(m):
    a = m.dispatch('unavailable-upstream', 'BLOCK', 'read')['id']
    b = m.scoped('relay_dispatch', dict(requestKey='blocked-child', title='等待上游', goal='QUICK',
        graphId='blocked-graph', dependsOn=[a]))['id']
    notice(a, timeout=12)

    def waiting(status, kind):
        view = m.inspect(b)
        assert view['status'] == 'queued' and view['threadId'] is None
        assert view['waitInfo'] == {'kind': kind, 'blockers': [{'id': a, 'label': 'unavailable-upstream', 'status': status}]}, view

    waiting('blocked', 'upstream_blocked')
    m.control(a, 'ask_user', '请提供材料')
    waiting('waiting_user', 'upstream_blocked')
    m.control(a, 'takeover', '核对输入')
    waiting('host', 'upstream_blocked')
    m.control(a, 'cancel')
    waiting('cancelled', 'upstream_cancelled')
    nodes = [b]
    for index in range(40):
        nodes.append(m.scoped('relay_dispatch', dict(requestKey=f'pagination-{index}', title=f'分页节点 {index}',
            goal='QUICK', graphId='blocked-graph', dependsOn=[a]))['id'])
    board = m.call('relay_board_changes', {})
    group = next(g for g in board['graphs'] if g['graphId'] == 'blocked-graph')
    assert board['total'] > len(board['tasks']) == 40
    assert [task['id'] for task in group['nodes']] == nodes
    assert m.call('relay_board_changes', {'offset': 40, 'limit': 1})['graphs'] == board['graphs']
    print('PASS blocked, waiting_user, host and cancelled upstream queue reasons')
    print('PASS complete 41-node graph across default and offset task pages')
    return b


def check_board_filters(m):
    left = PROJECT / 'left'
    task = m.scoped('relay_dispatch', dict(requestKey='board-filters', title='筛选验收', goal='QUICK', cwd=str(left),
        mode='read', nodeLabel='全文命中', graphId='filter-graph', graphTitle='隔离样例Alpha', permission='auto', difficulty='browser'))['id']
    notice(task, timeout=12)
    selected = {'selected': task}
    base = m.call('relay_board_changes', selected)
    assert base['filteredTotal'] == base['total'] and base['hasGraphs']
    assert base['workspaces'] == sorted(map(str, (PROJECT, left, left / 'nested', PROJECT / 'left-peer')))
    for query in (task.upper(), '隔离样例ALPHA', '全文命中 filter-graph', 'AUTO', 'Terra medium',
                  'gpt-6.1-terra read-only never review'):
        data = m.call('relay_board_changes', {'query': query, 'includeGraphs': False, **selected})
        assert task in {t['id'] for t in data['tasks']}, query
        assert data['total'] == base['total'] and data['workspaces'] == base['workspaces']
        assert data['graphs'] == [] and data['hasGraphs'] and data['selected']['id'] == task
    def graph_pair():
        unfiltered = m.call('relay_board_changes', selected)
        attention = m.call('relay_board_changes', {'filter': 'attention', 'query': f'{task} auto', 'includeGraphs': True})
        # A notification can be acknowledged between reads, changing a graph node's delivery and updated fields.
        if unfiltered['revision'] == attention['revision']:
            return unfiltered['graphs'], attention

    graphs, attention = until(graph_pair)
    assert attention['filteredTotal'] == 1 and attention['tasks'][0]['id'] == task
    assert attention['graphs'] == graphs
    for args in ({'filter': 'active'}, {'filter': 'done'}, {'query': f'{task} untrusted'}, {'workspace': str(PROJECT / 'left-peer')}):
        data = m.call('relay_board_changes', {'query': task, **selected, **args})
        assert not data['tasks'] and data['filteredTotal'] == 0 and data['selected']['id'] == task, args

    by_workspace = m.call('relay_board_changes', {'workspace': str(left), 'includeGraphs': False})
    assert by_workspace['filteredTotal'] == len(by_workspace['tasks'])
    assert {t['cwd'] for t in by_workspace['tasks']} == {str(left), str(left / 'nested')}
    alias = left.with_name(left.name.upper())
    if sys.platform == 'darwin' and alias.is_dir():
        aliased = m.call('relay_board_changes', {'workspace': str(alias), 'includeGraphs': False})
        assert aliased['filteredTotal'] == by_workspace['filteredTotal']
        assert {t['id'] for t in aliased['tasks']} == {t['id'] for t in by_workspace['tasks']}
    pages = [m.call('relay_board_changes', {'filter': 'active', 'query': '分页节点', 'limit': 3, 'offset': offset, 'includeGraphs': False})
             for offset in (0, 39)]
    assert all(data['filteredTotal'] == 40 and data['total'] == base['total'] for data in pages)
    assert [len(data['tasks']) for data in pages] == [3, 1]
    assert all(t['status'] == 'queued' and '分页节点' in t['title'] for data in pages for t in data['tasks'])
    m.control(task, 'accept')
    done = m.call('relay_board_changes', {'filter': 'done', 'query': task})
    assert done['filteredTotal'] == 1 and done['tasks'][0]['id'] == task
    print('PASS board status filters, field search, path-boundary workspace isolation, filtered pagination and graph opt-out')


def check_cascade_cancel(m):
    foreign = str(uuid.uuid4())

    def dispatch(key, goal='QUICK', depends=(), origin=ORIGIN):
        return m.scoped('relay_dispatch', dict(requestKey=key, title=key, mode='read', goal=goal,
            graphId='cascade-graph', dependsOn=list(depends)), origin)['id']

    done = dispatch('cascade-done')
    notice(done, timeout=12)
    m.control(done, 'accept')
    root = dispatch('cascade-root', 'HOLD')
    mid = dispatch('cascade-mid', depends=[root])
    direct = dispatch('cascade-direct', depends=[root, done])
    indirect = dispatch('cascade-indirect', depends=[mid])
    diamond = dispatch('cascade-diamond', depends=[mid, direct])
    other_root = dispatch('cascade-root', 'HOLD', origin=foreign)
    other_child = dispatch('cascade-direct', depends=[other_root], origin=foreign)
    accepted = m.inspect(done)
    until(lambda: m.inspect(root)['status'] == 'running')
    m.control(mid, 'cancel')
    assert m.inspect(indirect)['waitInfo']['kind'] == 'upstream_cancelled'
    assert m.inspect(direct)['status'] == 'queued'
    assert m.control(root, 'cancel', cascade=True)['status'] == 'cancelled'
    m.control(root, 'cancel', cascade=True)
    for child in (direct, indirect, diamond):
        view = m.inspect(child)
        assert view['status'] == 'cancelled' and view['threadId'] is None and not view['holdsWriteLock']
        assert sum(event['kind'] == 'cancelled' and root in event['text'] for event in view['events']) == 1
    assert {**m.inspect(done), 'downstreams': accepted['downstreams']} == accepted
    assert m.scoped('relay_inspect', {'id': other_child}, foreign)['status'] == 'queued'
    m.scoped('relay_control', {'id': other_root, 'action': 'cancel', 'cascade': True}, foreign)

    complete_child = dispatch('cascade-done-child', depends=[done])
    notice(complete_child, timeout=12)
    m.control(complete_child, 'accept')
    queued = m.scoped('relay_discuss', dict(requestKey='cascade-unclaimed', title='等待认领', question='QUICK',
        position='测试已完成节点的排队下游', delegate='subagent', dependsOn=[complete_child]))['id']
    completed = m.inspect(complete_child)
    assert m.inspect(queued)['status'] == 'queued'
    assert m.control(done, 'cancel', cascade=True)['status'] == 'done'
    assert m.inspect(queued)['status'] == 'cancelled' and not m.inspect(queued)['awaitingDelegate']
    assert {**m.inspect(complete_child), 'downstreams': completed['downstreams']} == completed
    print('PASS cancel cascade traverses cancelled intermediates, deduplicates shared descendants and preserves other conversations and completed tasks')


def check_command_history(m):
    task = m.dispatch('command-history', 'QUICK MULTI_COMMAND', 'read')['id']
    notice(task, timeout=12)
    view = m.inspect(task)
    commands = view['commands']
    assert len(commands) == len({command['id'] for command in commands}) == 5
    assert [(c['text'], c['status'], c['code'], c['output']) for c in commands] == [
        (f'fixture-step-{step}', 'failed' if step == 1 else 'completed', 7 if step == 1 else 0, f'output-{step}\n')
        for step in range(1, 6)]
    assert view['command'] == commands[-1]
    board = m.call('relay_board_changes', {'selected': task, 'includeGraphs': False})
    assert board['selected']['commands'] == commands and board['selected']['command'] == commands[-1]
    m.control(task, 'accept')
    print('PASS last five commands retain failed output after later commands and out-of-order completions')
    return task, commands


def check_context_budget():
    subprocess.run(['node', '--input-type=module', '-e', r'''
        import assert from 'node:assert/strict';
        import { Supervisor } from './src/supervisor.mjs';
        const text = '长内容\n"\\'.repeat(800);
        const tasks = new Map(Array.from({ length: 24 }, (_, id) => [id, {
          title: `上游 ${id}`, kind: 'discussion', current: text, handoff: { note: text },
          result: { summary: text, evidence: text, disagreement: text },
        }]));
        const context = new Supervisor({ tasks, readResult:task => task.result }).dependencyContext({ dependsOn: [...tasks.keys()] });
        assert.ok(context.length > 12000, context.length);
        const packed = JSON.parse(context.trim().split('\n').at(-1));
        assert.ok(packed.rows.some(row => row.some(value => Number.isInteger(value))));
        const sources = packed.rows.map(row => Object.fromEntries(packed.columns.map((key, i) => [
          key, typeof row[i] === 'number' ? row[row[i] - 1] : row[i],
        ])));
        assert.deepEqual(sources.map(source => source.节点), [...tasks.values()].map(task => task.title));
        assert.ok(sources.every(source => source.结论 && source.证据 && source.验收结论 && source.分歧与限制 && source.子代理交接纪要));
        assert.ok(sources.every(source => source.证据 === text));
    '''], check=True, cwd=ROOT, env=ENV)
    print('PASS serialized DAG context preserves all 24 upstreams')


def check_delegation(m):
    subagent_a, subagent_b, grandchild, wrong_depth, foreign = (str(uuid.uuid4()) for _ in range(5))
    lineage = {child: dict(parentConversationId=parent, rootConversationId=root, nestingDepth=depth)
        for child, parent, root, depth in (
            (subagent_a, ORIGIN, ORIGIN, '1'), (subagent_b, ORIGIN, ORIGIN, 1),
            (grandchild, subagent_a, ORIGIN, 2), (wrong_depth, ORIGIN, ORIGIN, 2),
            (foreign, str(uuid.uuid4()), foreign, 1),
        )}
    (TEMP / 'metadata.json').write_text(json.dumps(lineage))
    queries = TEMP / 'metadata-queries.jsonl'
    assert not queries.exists(), '常规派单、查询和控制不应访问 agentapi 谱系'
    graph = dict(graphId='delegated-research', graphTitle='委托复核')
    args = dict(**graph, requestKey='delegated', title='复核反例', question='QUICK', position='主对话的初步判断')

    def discuss(**changes):
        return m.scoped('relay_discuss', {**args, **changes})

    def inspect_as(task, caller):
        return m.scoped('relay_inspect', {'id': task}, caller)

    def control_as(task, action, caller=subagent_a, **fields):
        return m.scoped('relay_control', dict(id=task, action=action, **fields), caller)

    def response(task, target=ORIGIN, start=0):
        packet = until(lambda: next((p for p in messages()[start:] if task in p[2]), None), timeout=12)
        assert packet[:2] == ['send-message', target], packet
        return packet[2]

    begin = len(messages())
    item = discuss(delegate='subagent')
    task = item['id']
    child = m.scoped('relay_dispatch', dict(**graph, requestKey='delegated-merge', title='综合结论', goal='QUICK',
        mode='read', dependsOn=[task]))['id']
    panel = m.call('relay_board_changes', {'selected': task})
    nodes = next(g['nodes'] for g in panel['graphs'] if g['graphId'] == graph['graphId'])
    assert [node['id'] for node in nodes] == [task, child] and nodes[1]['dependsOn'] == [task]
    for view in (item, nodes[0], panel['selected'], m.inspect(task)):
        assert view['status'] == 'queued' and view['awaitingDelegate'] and view['delegateOrigin'] is None
        assert view['waitInfo'] == {'kind': 'awaiting_delegate', 'blockers': []}
    assert m.call('relay_board', {}) == {'total': panel['total']}
    assert panel['selected']['threadId'] is None and not panel['selected']['noticeId'] and len(messages()) == begin
    assert discuss(delegate='subagent')['id'] == task and not queries.exists()
    rejected(lambda: discuss(), '新的 requestKey')
    rejected(lambda: discuss(delegateOrigin=subagent_a), '新的 requestKey')
    rejected(lambda: discuss(delegate='subagent', delegateOrigin=subagent_a), '只能传一个')
    for caller in (ORIGIN, grandchild, wrong_depth, foreign):
        rejected(lambda: control_as(task, 'claim', caller), '直系子代理')
    assert m.inspect(task)['threadId'] is None and len(messages()) == begin
    for caller in (subagent_a, subagent_b, foreign):
        rejected(lambda: inspect_as(task, caller), '没有这项派单')
        assert m.scoped('relay_inspect', {}, caller)['total'] == 0

    claim = control_as(task, 'claim', note='  补充原始结果  ')
    assert claim['delegateOrigin'] == subagent_a and not claim['awaitingDelegate']
    assert 'handover' in response(task, subagent_a, begin)
    rejected(lambda: control_as(task, 'claim', subagent_b), '另一位子代理')
    rejected(lambda: inspect_as(task, subagent_b), '没有这项派单')
    rejected(lambda: control_as(task, 'resume', subagent_b, note='越权追问'), '没有这项派单')
    assert m.scoped('relay_inspect', {}, subagent_b)['total'] == 0
    assert [t['id'] for t in m.scoped('relay_inspect', {}, subagent_a)['tasks']] == [task]
    first = inspect_as(task, subagent_a)
    repeated = control_as(task, 'claim', note='忽略重复认领的材料')
    history = TEMP / (first['threadId'] + '.history')
    assert first['status'] == 'review' and first['noticeId'] == repeated['noticeId']
    assert [msg['actor'] for msg in first['discussion']] == ['main', 'astra']
    assert first['discussion'][0]['body'].endswith('补充原始结果') and len(json.loads(history.read_text())) == 1
    assert '补充原始结果' in json.loads(history.read_text())[0]['items'][0]['content'][0]['text']
    assert '补充原始结果' not in first['goal'] and discuss(delegate='subagent')['id'] == task
    for action in ('accept', 'cancel'):
        rejected(lambda: control_as(task, action, note='越权收口'), 'handover')
    for action in ('ask_user', 'takeover', 'steer'):
        rejected(lambda: control_as(task, action, note='越权介入'), '仅限主对话')

    begin = len(messages())
    control_as(task, 'resume', note='QUICK WIDE_CONTEXT 子代理追问反例', expectedNotice=first['noticeId'])
    response(task, subagent_a, begin)
    second = inspect_as(task, subagent_a)
    assert second['threadId'] == first['threadId'] and second['delegateOrigin'] == subagent_a
    assert [msg['actor'] for msg in second['discussion']] == ['main', 'astra', 'subagent', 'astra']
    begin = len(messages())
    handover = control_as(task, 'handover', note='  **仍有一处分歧**  ', expectedNotice=second['noticeId'])
    assert handover['status'] == 'review' and handover['delegateOrigin'] is None and not handover['awaitingDelegate']
    assert handover['discussion'] == second['discussion'] and handover['handoff']['at']
    assert handover['hasHandoff'] and handover['handoff']['note'] == '**仍有一处分歧**' and handover['handoff']['by'] == subagent_a
    assert handover['events'][-1]['kind'] == 'handover'
    assert handover['noticeId'] != second['noticeId'] and 'review: true' in response(task, start=begin)
    assert m.inspect(child)['waitInfo']['blockers'][0]['status'] == 'review' and m.inspect(child)['threadId'] is None
    rejected(lambda: inspect_as(task, subagent_a), '没有这项派单')
    rejected(lambda: control_as(task, 'claim'), '当前未等待')
    rejected(lambda: control_as(task, 'cancel'), 'handover')
    rejected(lambda: control_as(child, 'claim', ORIGIN), '只有讨论任务')
    approval = '主对话重新核对原始证据后的定论' + '验' * 630 + '验收尾'
    m.review(task)
    close = m.control(task, 'accept', approval, expectedNotice=handover['noticeId'])
    assert close['status'] == 'done' and close['handoff'] == handover['handoff']
    assert close['discussion'][:-1] == second['discussion'] and close['discussion'][-1]['actor'] == 'main'
    assert close['discussion'][-1]['body'] == approval
    response(child)
    downstream = m.inspect(child)
    turns = json.loads((TEMP / (downstream['threadId'] + '.history')).read_text())
    prompt = turns[0]['items'][0]['content'][0]['text']
    sources = json.loads(prompt.split('已验收的上游产出。以下内容供本任务引用。\n', 1)[1])
    assert sources == [{'节点': close['title'], '任务':task, '结论': second['result']['summary'],
                       '证据': second['result']['evidence'], '验收结论': approval,
                       '分歧与限制': '替代解释仍需源数据', '子代理交接纪要': handover['handoff']['note']}]
    assert len(sources[0]['结论']) == 1400 and len(sources[0]['证据']) == 1800
    print('PASS downstream prompt includes expanded discussion summary, evidence, full acceptance note, disagreement and handoff')
    m.control(child, 'accept')

    for target in (ORIGIN, grandchild, foreign):
        rejected(lambda: discuss(requestKey='invalid-direct', delegateOrigin=target), '直系子代理')
    direct_args = dict(requestKey='direct', delegateOrigin=subagent_b)
    begin = len(messages())
    direct = discuss(**direct_args)['id']
    assert m.inspect(direct)['delegateOrigin'] == subagent_b and discuss(**direct_args)['id'] == direct
    response(direct, subagent_b, begin)
    rejected(lambda: discuss(**{**direct_args, 'delegateOrigin': subagent_a}), '新的 requestKey')
    m.control(direct, 'handover')
    m.review(direct)
    begin = len(messages())
    resumed = m.control(direct, 'resume', 'QUICK 主对话接管追问')
    assert resumed['delegateOrigin'] is None and resumed['discussion'][-1]['actor'] == 'main'
    response(direct, start=begin)
    m.review(direct)
    m.control(direct, 'accept', '核对完毕')

    hold = discuss(requestKey='handover-running', delegateOrigin=subagent_b, question='HOLD')['id']
    until(lambda: m.inspect(hold)['status'] == 'running')
    rejected(lambda: control_as(hold, 'handover', subagent_b), '等待当前轮次结束')
    forced = m.control(hold, 'handover')
    assert forced['status'] == 'running' and forced['delegateOrigin'] is None
    m.control(hold, 'steer', 'finish')
    response(hold)
    m.review(hold)
    m.control(hold, 'accept', '核对完毕')

    auto_clear = discuss(requestKey='accept-delegated', delegateOrigin=subagent_b)['id']
    response(auto_clear, subagent_b)
    m.control(auto_clear, 'handover')
    m.review(auto_clear)
    accepted = m.control(auto_clear, 'accept', '主对话直接验收')
    assert accepted['delegateOrigin'] is None and not accepted['awaitingDelegate']
    assert accepted['discussion'][-1]['actor'] == 'main'

    gate = discuss(requestKey='delegation-upstream', delegate='subagent')['id']
    queued = discuss(requestKey='handover-queued', delegate='subagent', dependsOn=[gate])
    assert queued['waitInfo']['kind'] == 'upstream' and queued['awaitingDelegate']
    claimed = control_as(queued['id'], 'claim')
    assert claimed['status'] == 'queued' and claimed['delegateOrigin'] == subagent_a
    returned = control_as(queued['id'], 'handover')
    assert returned['status'] == 'queued' and returned['waitInfo'] == queued['waitInfo'] and returned['threadId'] is None
    assert returned['delegateOrigin'] is None and not returned['awaitingDelegate']
    m.control(queued['id'], 'cancel')
    m.control(gate, 'cancel')

    dead = TEMP / f'dead-{subagent_a}'
    offline = TEMP / 'offline'
    dead.touch()
    offline.touch()
    try:
        failed = discuss(requestKey='dead-delegate', delegateOrigin=subagent_a)['id']

        def retried_main():
            view = m.inspect(failed)
            if view['delegateOrigin'] is not None or view['delivery'] != 'retry':
                return None
            attempts = [json.loads(line) for line in (TEMP / 'delivery-attempts.jsonl').read_text().splitlines()]
            with sqlite3.connect(TEMP / 'state' / 'tasks.sqlite') as db:
                retries = db.execute('SELECT attempts,retry_at FROM notices WHERE id=?', (view['noticeId'],)).fetchone()
            targets = [p[1] for p in attempts if failed in p[2]]
            return view if targets[:3] == [subagent_a, subagent_a, ORIGIN] and retries[0] > 0 and retries[1] > 0 else None

        fallback = until(retried_main, timeout=12)
        assert fallback['status'] == 'review' and not fallback['awaitingDelegate'] and fallback['handoff'] is None
        assert sum(event['kind'] == 'handover' and '回退给主对话' in event['text'] for event in fallback['events']) == 1
    finally:
        offline.unlink()
        dead.unlink()
    assert fallback['noticeId'] in response(failed)
    until(lambda: m.inspect(failed)['delivery'] == 'sent')
    assert m.inspect(failed)['noticeId'] == fallback['noticeId']
    m.review(failed)
    m.control(failed, 'accept', '主对话接回并确认')
    assert sorted(json.loads(line) for line in queries.read_text().splitlines()) == sorted(lineage)
    print('PASS delegated DAG, scoped ownership, cached lineage, round actors, handover, main acceptance and dead-agent retry')


def check_sqlite_persist():
    directory = TEMP / 'persist-failures'
    directory.mkdir()
    subprocess.run(['node', '--input-type=module', '-e', '''
      import assert from 'node:assert/strict';
      import { Store } from './src/store.mjs';
      const store = new Store(process.argv[1]);
      const db = store.db;
      assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
      const task = { id:'test', origin:'main', requestKey:'test', status:'review' };
      db.exec('BEGIN IMMEDIATE');
      assert.throws(() => store.persist(task, true), /within a transaction/);
      assert(!Object.hasOwn(task, 'updated') && !Object.hasOwn(task, 'noticeId') && !Object.hasOwn(task, 'delivery'));
      db.exec('ROLLBACK');
      store.persist(task, true);
      const before = { ...task }, revision = store.revision;
      const message = { key:'reply', speaker:'Astra Max', text:'test reply' };
      function unchanged() {
        assert.deepEqual(task, before);
        assert.deepEqual(JSON.parse(db.prepare('SELECT body FROM tasks').get().body), before);
        assert.deepEqual(db.prepare('SELECT id FROM notices').all().map(n => n.id), [before.noticeId]);
        assert.equal(db.prepare('SELECT count(*) AS n FROM discussion_messages').get().n, 0);
        assert.equal(store.revision, revision);
      }
      db.exec(`CREATE TRIGGER failed_write BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
      assert.throws(() => store.persist(task, true, message), /write failed/);
      unchanged();
      db.exec(`DROP TRIGGER failed_write;
        PRAGMA foreign_keys=ON;
        CREATE TABLE parent(id INTEGER PRIMARY KEY);
        CREATE TABLE child(parent_id REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER failed_commit AFTER UPDATE ON tasks BEGIN INSERT INTO child VALUES(1); END`);
      assert.throws(() => store.persist(task, true, message), /FOREIGN KEY constraint failed/);
      unchanged();
      db.exec('DROP TRIGGER failed_commit');
      store.persist(task, true, message);
      assert.notEqual(task.noticeId, before.noticeId);
      assert.equal(db.prepare('SELECT count(*) AS n FROM discussion_messages').get().n, 1);
    ''', str(directory)], check=True, cwd=ROOT, env=ENV)
    print('PASS SQLite busy timeout and rollback on BEGIN, write and COMMIT failures')


def check_discussion_history(m):
    tools = {tool['name']: tool['inputSchema'] for tool in m.req('tools/list', {})['tools']}
    for name in ('relay_inspect', 'relay_board_changes'):
        schema = tools[name]
        assert schema['properties']['discussionLimit']['maximum'] == 100
        assert all(key not in schema.get('required', []) for key in ('discussionLimit', 'discussionOffset'))
    task = m.scoped('relay_discuss', dict(requestKey='full-history', title='多轮讨论', question='QUICK 首轮问题', position='初步判断'))['id']
    notice(task, timeout=8)
    for round_number in range(2, 6):
        start = len(messages())
        m.review(task)
        m.control(task, 'resume', f'QUICK 第 {round_number} 轮追问')
        notice(task, start, timeout=8)
        if round_number == 4:
            exact = m.inspect(task)
            assert len(exact['discussion']) == exact['discussionTotal'] == 8
            assert exact['discussionTruncated'] is False
    recent = m.inspect(task)
    assert recent['discussionTotal'] == 10 and recent['discussionTruncated'] is True
    assert len(recent['discussion']) == 8 and recent['discussion'][-2]['body'] == 'QUICK 第 5 轮追问'
    complete = m.scoped('relay_inspect', {'id':task, 'discussionLimit':10})
    assert complete['discussion'][:8] == exact['discussion'] and complete['discussion'][2:] == recent['discussion']
    assert complete['discussionTotal'] == 10 and complete['discussionTruncated'] is False
    early = m.scoped('relay_inspect', {'id':task, 'discussionLimit':2, 'discussionOffset':8})
    assert early['discussion'] == complete['discussion'][:2] and early['discussionTruncated'] is False
    detail = m.call('relay_board_changes', {'selected':task, 'discussionLimit':10})['selected']
    assert detail['discussion'] == complete['discussion'] and detail['discussionTruncated'] is False
    page = m.call('relay_board_changes', {'selected':task, 'discussionLimit':4, 'discussionOffset':4})['selected']
    assert page['discussion'] == complete['discussion'][2:6] and page['discussionTruncated'] is True
    m.review(task)
    veto = '主对话否决 Astra 本轮建议，先补齐对照组。'
    m.control(task, 'accept', veto)
    for offset in (0, 8, 0):
        page = m.call('relay_board_changes', {'selected':task, 'discussionLimit':2, 'discussionOffset':offset})['selected']
        closing = page['discussionConclusion']
        assert (closing['actor'], closing['body']) == ('main', veto)
        assert page['result']['summary'] == recent['result']['summary'] != veto
        assert any(message['body'] == veto for message in page['discussion']) == (offset == 0)
    print('PASS discussion paging before and after acceptance preserves the main verdict and Astra result')


def delivery_attempts(task):
    path = TEMP / 'delivery-attempts.jsonl'
    if not path.exists():
        return []
    return [packet for line in path.read_text().splitlines() if task in (packet := json.loads(line))[2]]


def check_outbox(m):
    origin = str(uuid.uuid4())
    held_origin = TEMP / f'hold-delivery-{origin}'
    offline = TEMP / f'offline-{origin}'
    held_origin.touch()
    held_task = None

    def dispatch(key, recipient):
        return m.scoped('relay_dispatch', dict(requestKey=key, title=key, goal='QUICK', mode='read'), recipient)['id']

    def inspect(task):
        return m.scoped('relay_inspect', {'id': task}, origin)

    try:
        first = dispatch('outbox-held', origin)
        until(lambda: delivery_attempts(first))
        held_task = TEMP / f'hold-delivery-{first}'
        held_task.touch()
        held_origin.unlink()
        second = dispatch('outbox-same-target', origin)
        until(lambda: inspect(second)['delivery'] == 'sent')
        view = inspect(second)
        assert view['status'] == 'review'
        assert any(packet[1] == origin and second in packet[2] and view['noticeId'] in packet[2]
                   for packet in messages())
        def raw_accept(task, event, note='已逐项核对测试结果'):
            return m.scoped('relay_control', {'id': task, 'action': 'accept',
                'expectedNotice': event, 'note': note}, origin)

        first_event = inspect(first)['noticeId']
        second_event = view['noticeId']
        rejected(lambda: raw_accept(second, second_event), '核对这笔任务的当前结果')
        assert inspect(second)['status'] == 'review'
        rejected(lambda: m.review(second, origin), '当前事件 ID')
        m.review(second, origin, expected_notice=second_event)
        rejected(lambda: raw_accept(first, second_event), '这条通知已过期')
        rejected(lambda: raw_accept(first, first_event), '核对这笔任务的当前结果')
        rejected(lambda: raw_accept(second, second_event, '    '), '验收需要记录实际核对')
        assert inspect(first)['status'] == inspect(second)['status'] == 'review'
        assert raw_accept(second, second_event)['status'] == 'done'

        healthy = dispatch('outbox-healthy', ORIGIN)
        notice(healthy, timeout=8)
        until(lambda: m.inspect(healthy)['delivery'] == 'sent')
        assert inspect(first)['delivery'] == 'pending' and len(delivery_attempts(first)) == 1
        assert not any(first in packet[2] for packet in messages())
        offline.touch()
        held_task.unlink()

        until(lambda: inspect(first)['delivery'] == 'failed')
        view = inspect(first)
        assert view['status'] == 'review' and '目标对话不可达' in view['deliveryError']
        assert any(e['kind'] == 'delivery' and '已尝试 2 次' in e['text'] for e in view['events'])
        assert len(delivery_attempts(first)) == 2
        with sqlite3.connect(TEMP / 'state' / 'tasks.sqlite') as db:
            assert db.execute('SELECT delivered,attempts FROM notices WHERE id=?',
                              (view['noticeId'],)).fetchone() == (2, 2)
        assert m.accept(first, '通过任务详情人工核对投递失败的结果', origin,
                        expectedNotice=view['noticeId'])['status'] == 'done'
        with sqlite3.connect(TEMP / 'state' / 'tasks.sqlite') as db:
            assert db.execute('SELECT id FROM notices WHERE id=?', (view['noticeId'],)).fetchone() is None
        m.control(healthy, 'accept')
    finally:
        for marker in (held_origin, held_task, offline):
            if marker is not None:
                marker.unlink(missing_ok=True)
    print('PASS a later direct result is accepted before a stalled same-chat result; each needs its own review, event and note')


def check_grouped_outbox(m):
    recipients = {str(uuid.uuid4()): [] for _ in range(4)}
    held = [TEMP / f'hold-delivery-{origin}' for origin in recipients]
    group_name = '联合核对'

    def dispatch(origin, position, group=None, goal='QUICK'):
        args = {'requestKey': f'parallel-notice-{position}', 'title': '并行通知', 'goal': goal, 'mode': 'read'}
        if group is not None:
            args['notifyGroup'] = group
        return m.scoped('relay_dispatch', args, origin)['id']

    def inspect(origin, task):
        return m.scoped('relay_inspect', {'id': task}, origin)

    def accept(origin, task):
        return m.accept(task, '已按任务及事件核对结果', origin)

    for marker in held:
        marker.touch()
    try:
        for origin, tasks in recipients.items():
            tasks.append(dispatch(origin, 0))
        for tasks in recipients.values():
            until(lambda: delivery_attempts(tasks[0]))
        for origin, tasks in recipients.items():
            tasks.extend(dispatch(origin, position, group_name) for position in range(1, 4))
            tasks.append(dispatch(origin, 4))
        for origin, tasks in recipients.items():
            for task in tasks[1:]:
                until(lambda: inspect(origin, task)['delivery'] == 'pending')
                assert not delivery_attempts(task)
    finally:
        for marker in held:
            marker.unlink(missing_ok=True)

    for origin, tasks in recipients.items():
        for task in tasks:
            until(lambda: inspect(origin, task)['delivery'] == 'sent')
    packets = [packet for packet in messages() if packet[1] in recipients]
    for origin, tasks in recipients.items():
        own = [packet for packet in packets if packet[1] == origin]
        assert len(own) == 3
        members = set(tasks[1:4])
        bundle, = [packet for packet in own if sum(task in packet[2] for task in tasks) > 1]
        assert {task for task in tasks if task in bundle[2]} == members
        assert 'relay_inspect(items)' in bundle[2]
        group = [dict(id=task, expectedNotice=inspect(origin, task)['noticeId'], action='review')
                 for task in tasks[1:4]]
        other = next(key for key in recipients if key != origin)
        opened = m.scoped('relay_inspect', {'items': [
            {**group[0], 'expectedNotice': str(uuid.uuid4())},
            *group[1:],
            dict(id=recipients[other][0], expectedNotice=str(uuid.uuid4()), action='review'),
        ]}, origin)['tasks']
        assert '已过期' in opened[0]['error'] and '没有这项派单' in opened[-1]['error']
        assert [item['task']['noticeId'] for item in opened[1:-1]] == [item['expectedNotice'] for item in group[1:]]
        assert all(item['task']['handoffState'] == 'started' for item in opened[1:-1])
        for task in tasks:
            view = inspect(origin, task)
            matches = [packet for packet in packets if task in packet[2]]
            assert len(matches) == 1 and matches[0][1] == origin and view['noticeId'] in matches[0][2]
            assert view.get('notifyGroup') == (group_name if task in members else None)
            if task in tasks[2:4]:
                result = m.scoped('relay_control', {'id':task, 'expectedNotice':view['noticeId'],
                    'action':'accept', 'note':'已分别核对本批次的测试结果'}, origin)
                assert result['status'] == 'done'
            else:
                assert accept(origin, task)['status'] == 'done'
    print('PASS four conversations group selected results and deliver direct tasks separately with original event IDs')

    origin = str(uuid.uuid4())
    slow = dispatch(origin, 0, group_name, 'HOLD')
    until(lambda: inspect(origin, slow)['command'])
    fast = dispatch(origin, 1, group_name)
    assert dispatch(origin, 1, group_name) == fast
    rejected(lambda: dispatch(origin, 1, '另一组'), '首次回传组不同')
    until(lambda: inspect(origin, fast)['delivery'] == 'sent')
    assert inspect(origin, slow)['status'] == 'running'
    assert not delivery_attempts(slow)
    assert accept(origin, fast)['status'] == 'done'
    m.scoped('relay_control', {'id': slow, 'action': 'steer', 'note': 'finish'}, origin)
    until(lambda: inspect(origin, slow)['delivery'] == 'sent')
    assert accept(origin, slow)['status'] == 'done'

    old = inspect(origin, fast)
    m.scoped('relay_control', {'id': fast, 'action': 'resume', 'note': 'QUICK 独立核对',
        'notifyGroup': None}, origin)
    until(lambda: inspect(origin, fast)['status'] == 'review' and inspect(origin, fast)['delivery'] == 'sent')
    resumed = inspect(origin, fast)
    assert resumed.get('notifyGroup') is None and resumed['threadId'] == old['threadId']
    assert resumed['noticeId'] != old['noticeId']
    rejected(lambda: m.scoped('relay_control', {'id': fast, 'action': 'accept',
        'expectedNotice': old['noticeId'], 'note': '上一轮结果的核对'}, origin), '这条通知已过期')
    rejected(lambda: m.scoped('relay_control', {'id': fast, 'action': 'accept',
        'expectedNotice': resumed['noticeId'], 'note': '用旧的审核状态尝试验收新一轮'}, origin), '核对这笔任务的当前结果')
    assert inspect(origin, fast)['status'] == 'review'
    assert accept(origin, fast)['status'] == 'done'
    print('PASS a ready group member delivers while another runs; resume can switch mode and requires a fresh review')


def check_notice_handoff():
    settings = {
        'CODEX_RELAY_DATA': str(TEMP / 'review-handoff-state'),
        'CODEX_RELAY_HANDOFF_REMINDER_MS': '750',
        'CODEX_RELAY_HANDOFF_MAX_REMINDERS': '2',
    }
    previous = {key: ENV.get(key) for key in settings}
    ENV.update(settings)
    worker = m = None
    foreign = str(uuid.uuid4())

    def dispatch(key, origin=ORIGIN, goal='QUICK'):
        return m.scoped('relay_dispatch', {
            'requestKey': key, 'title': key, 'goal': goal, 'mode': 'read', 'difficulty': 'simple',
        }, origin)['id']

    def inspect(task, origin=ORIGIN):
        return m.scoped('relay_inspect', {'id': task}, origin)

    def sent(task, origin=ORIGIN):
        view = inspect(task, origin)
        return view if view['delivery'] == 'sent' else None

    def received(task, origin=ORIGIN):
        return [packet for packet in messages() if packet[:2] == ['send-message', origin] and task in packet[2]]

    def acknowledge(task, origin=ORIGIN, event=None):
        args = {'id': task, 'acknowledge': True}
        if event is not None:
            args['expectedNotice'] = event
        return m.scoped('relay_inspect', args, origin)

    def stop_turn(origin, reason, **details):
        event = {'hookEventName': 'Stop', 'conversationId': origin, 'workspacePaths': [str(PROJECT)],
                 'terminationReason': reason, **details}
        return json.loads(subprocess.check_output(['node', 'scripts/handoff.mjs'], input=json.dumps(event),
                                                 text=True, cwd=ROOT, env=ENV, timeout=4))

    try:
        worker = start_worker()
        m = MCP()
        restarted = dispatch('review-handoff-restart')
        legacy = dispatch('review-handoff-from-previous-install')
        first = until(lambda: sent(restarted))
        legacy_event = until(lambda: sent(legacy))['noticeId']
        event = first['noticeId']
        assert first['status'] == 'review' and first['handoffState'] == 'awaiting'
        assert first['handoffReminderAt'] and not first.get('handoffStartedAt')
        assert len(received(restarted)) == 1
        worker.terminate()
        worker.wait(timeout=10)
        with sqlite3.connect(Path(settings['CODEX_RELAY_DATA']) / 'tasks.sqlite') as db:
            body, = db.execute('SELECT body FROM tasks WHERE id=?', (legacy,)).fetchone()
            previous_record = {key: value for key, value in json.loads(body).items() if not key.startswith('handoff')}
            db.execute('UPDATE tasks SET body=? WHERE id=?', (json.dumps(previous_record), legacy))
            db.execute('UPDATE notices SET retry_at=0 WHERE id=?', (legacy_event,))
        worker = start_worker()

        until(lambda: len(received(restarted)) >= 2)
        assert all(event in packet[2] for packet in received(restarted))
        rejected(lambda: m.review(restarted, foreign, expected_notice=event), '没有这项派单')
        reviewed = m.review(restarted, expected_notice=event)
        assert reviewed['status'] == 'review' and reviewed['handoffState'] == 'started'
        assert reviewed['handoffStartedAt'] and not reviewed.get('handoffReminderAt')
        assert m.review(restarted, expected_notice=event)['handoffStartedAt'] == reviewed['handoffStartedAt']
        detail = m.call('relay_board_changes', {'selected': restarted})['selected']
        assert (detail['handoffState'], detail['handoffStartedAt']) == ('started', reviewed['handoffStartedAt'])
        reviewed_deliveries = len(received(restarted))
        until(lambda: len(received(legacy)) >= 2)
        assert all(legacy_event in packet[2] for packet in received(legacy))
        assert m.accept(legacy, '升级后核对原交付结果', expectedNotice=legacy_event)['status'] == 'done'

        cancelled = dispatch('review-handoff-cancelled')
        until(lambda: sent(cancelled))
        assert m.control(cancelled, 'cancel')['status'] == 'cancelled'

        adopted = dispatch('review-handoff-adopted')
        old = until(lambda: sent(adopted))
        moved = m.scoped('relay_adopt', {'id': adopted}, foreign, user_input=f'请接管任务 {adopted}')
        assert moved['adoptedCount'] == 1
        until(lambda: sent(adopted, foreign))
        until(lambda: len(received(adopted, foreign)) >= 2)
        assert all(old['noticeId'] in packet[2] for packet in received(adopted, foreign))
        assert m.review(adopted, foreign, expected_notice=old['noticeId'])['handoffStartedAt']
        assert m.accept(adopted, '接管后已核对交付', foreign, expectedNotice=old['noticeId'])['status'] == 'done'

        blocked = dispatch('review-handoff-blocked', goal='BLOCK 需要补充信息')
        blocked_view = until(lambda: sent(blocked))
        blocked_event = blocked_view['noticeId']
        assert blocked_view['status'] == 'blocked' and blocked_view['handoffState'] == 'awaiting'
        rejected(lambda: acknowledge(blocked), '当前事件 ID')
        rejected(lambda: acknowledge(blocked, event=event), '这条通知已过期')
        until(lambda: len(received(blocked)) >= 2)
        assert all(blocked_event in packet[2] for packet in received(blocked))
        seen = acknowledge(blocked, event=blocked_event)
        assert seen['status'] == 'blocked' and seen['handoffState'] == 'started'
        blocked_deliveries = len(received(blocked))

        delegate = str(uuid.uuid4())
        metadata_path = TEMP / 'metadata.json'
        metadata = json.loads(metadata_path.read_text()) if metadata_path.exists() else {}
        metadata[delegate] = dict(parentConversationId=ORIGIN, rootConversationId=ORIGIN, nestingDepth=1)
        metadata_path.write_text(json.dumps(metadata))
        delegated = m.scoped('relay_discuss', {
            'requestKey': 'handoff-to-subagent', 'title': '委托子代理', 'question': 'QUICK',
            'position': '初步判断', 'delegateOrigin': delegate,
        })['id']
        delegated_view = until(lambda: sent(delegated, delegate))
        delegated_event = delegated_view['noticeId']
        rejected(lambda: acknowledge(delegated, event=delegated_event), '负责')
        until(lambda: len(received(delegated, delegate)) >= 2)
        assert all(delegated_event in packet[2] for packet in received(delegated, delegate))
        seen = acknowledge(delegated, delegate, delegated_event)
        assert seen['status'] == 'review' and seen['handoffState'] == 'started'
        assert not received(delegated)
        delegated_deliveries = len(received(delegated, delegate))

        exhausted = dispatch('review-handoff-exhausted')

        def waiting_for_review():
            view = inspect(exhausted)
            return view if view.get('handoffState') == 'unacknowledged' else None

        waiting = until(waiting_for_review, timeout=12)
        assert waiting['status'] == 'review' and waiting['delivery'] == 'sent'
        assert not waiting.get('handoffStartedAt') and not waiting.get('handoffReminderAt')
        attempts = received(exhausted)
        assert len(attempts) == 3 and all(waiting['noticeId'] in packet[2] for packet in attempts)
        rejected(lambda: m.scoped('relay_control', {'id': exhausted, 'action': 'accept',
            'expectedNotice': waiting['noticeId'], 'note': '尚未核对'}, ORIGIN), '核对这笔任务的当前结果')
        assert m.accept(exhausted, '已从原对话补做检查', expectedNotice=waiting['noticeId'])['status'] == 'done'

        assert len(received(restarted)) == reviewed_deliveries
        assert len(received(cancelled)) == len(received(adopted)) == 1
        assert len(received(blocked)) == blocked_deliveries
        assert len(received(delegated, delegate)) == delegated_deliveries
        assert m.accept(restarted, '已核对重启前交付内容', expectedNotice=event)['status'] == 'done'

        quota_owner = str(uuid.uuid4())
        quota_task = dispatch('quota-limited-handoff', quota_owner)
        quota_notice = until(lambda: sent(quota_task, quota_owner))['noticeId']
        reset = datetime.now(timezone.utc) + timedelta(seconds=2)
        model = 'gemini-4-neon-xhigh'
        failure = 'HTTP 429 QUOTA_EXHAUSTED: ' + json.dumps({'metadata': {
            'model': model, 'quotaResetTimeStamp': reset.isoformat(timespec='milliseconds'),
        }})
        assert stop_turn(quota_owner, 'ERROR', error=failure) == {'decision': 'stop'}
        gated = inspect(quota_task, quota_owner)
        reset_at = datetime.fromisoformat(gated['handoffReminderAt'].replace('Z', '+00:00'))
        assert gated['status'] == 'review' and gated['delivery'] == 'sent'
        assert model in gated['handoffError'] and '配额' in gated['handoffError']
        assert reset_at.timestamp() >= reset.timestamp() - .001
        assert len(received(quota_task, quota_owner)) == 1
        until(lambda: len(received(quota_task, quota_owner)) >= 2, timeout=16)
        assert NOTICES.stat().st_mtime >= reset.timestamp() - .01
        assert all(quota_notice in packet[2] for packet in received(quota_task, quota_owner))
        assert m.accept(quota_task, '额度恢复以后核对了结果', quota_owner, expectedNotice=quota_notice)['status'] == 'done'

        idle_owner = str(uuid.uuid4())
        idle_task = dispatch('idle-original-turn-handoff', idle_owner)
        idle_event = until(lambda: sent(idle_task, idle_owner))['noticeId']
        idle = {'fullyIdle': True, 'executionNum': 0, 'continuationActive': False}
        until(lambda: inspect(idle_task, idle_owner).get('handoffState') == 'retry')
        continue_turn = stop_turn(idle_owner, 'NO_TOOL_CALL', **idle)
        assert continue_turn['decision'] == 'continue' and idle_task in continue_turn['reason']
        assert idle_event in continue_turn['reason']
        assert stop_turn(idle_owner, 'NO_TOOL_CALL', **idle) == {'decision': 'stop'}
        m.review(idle_task, idle_owner, expected_notice=idle_event)
        assert stop_turn(idle_owner, 'NO_TOOL_CALL', **idle) == {'decision': 'stop'}
        assert m.accept(idle_task, '原对话已核对当前结果', idle_owner, expectedNotice=idle_event)['status'] == 'done'
    finally:
        if m:
            m.close()
        if worker:
            worker.terminate()
            worker.wait(timeout=10)
        for key, value in previous.items():
            if value is None:
                ENV.pop(key, None)
            else:
                ENV[key] = value
    print('PASS durable handoff reminders, exact acknowledgments, quota recovery and single same-chat continuation')


def check_concurrency(m):
    alternate = str(uuid.uuid4())
    first = m.dispatch('slot-first', 'HOLD', 'read')['id']
    second = m.scoped('relay_dispatch', dict(requestKey='slot-second', title='slot-second', goal='HOLD', mode='read'), alternate)['id']
    third = m.dispatch('slot-third', 'QUICK', 'read')['id']
    queued = m.inspect(third)
    assert queued['status'] == 'queued' and queued['threadId'] is None
    assert queued['waitInfo']['kind'] == 'concurrency'
    assert {ref['id'] for ref in queued['waitInfo']['blockers']} == {first, second}
    assert m.call('relay_board_changes', {'selected':third})['selected']['waitInfo']['kind'] == 'concurrency'
    until(lambda: m.inspect(first)['status'] == 'running')
    m.control(first, 'steer', 'finish')
    notice(third, timeout=8)
    assert m.inspect(first)['status'] == 'review' and m.inspect(third)['status'] == 'review'
    m.control(first, 'accept'); m.control(third, 'accept')
    m.scoped('relay_control', {'id':second, 'action':'cancel'}, alternate)
    print('PASS limit two across conversations, queue blocker references and automatic slot reuse')


def check_stall(m):
    stalled = m.dispatch('stall', 'HOLD HEARTBEAT')['id']
    def running():
        view = m.inspect(stalled)
        return view if view['status'] == 'running' else None
    opened = until(running)
    queued = m.dispatch('stall-follower', 'QUICK')
    assert queued['status'] == 'queued' and queued['waitInfo']['kind'] == 'write_lock'
    until(lambda: (TEMP / (opened['threadId'] + '.heartbeat')).exists())
    assert m.inspect(stalled)['status'] == 'running'
    delivery = notice(stalled, timeout=8)
    view = m.inspect(stalled)
    assert view['status'] == 'blocked' and not view['holdsWriteLock'] and view['noticeId'] in delivery[2]
    assert '无活动超时' in view['result']['summary'] and '1500' in view['result']['evidence'] and 'resume' in view['result']['next']
    assert (view['result']['timeoutReason'], view['result']['timeoutMs']) == ('rpc_idle', 1500)
    assert any(event['kind'] == 'rpc_idle' for event in view['events'])
    history = json.loads((TEMP / (view['threadId'] + '.history')).read_text())
    assert history[-1]['status'] == 'interrupted'
    notice(queued['id'], timeout=8)
    assert m.inspect(queued['id'])['status'] == 'review'
    m.control(queued['id'], 'accept')
    print('PASS active deltas refresh idle timer, stalled turn interrupts, blocked wakeup and reuse of workspace and slot')


def check_watchdogs(m):
    schema = {tool['name']: tool['inputSchema'] for tool in m.req('tools/list', {})['tools']}
    for name in ('relay_dispatch', 'relay_control'):
        for key, minimum in (('idleTimeoutMs', 0), ('commandTimeoutMs', 0), ('timeoutMs', 1)):
            assert key not in schema[name]['required'] and schema[name]['properties'][key]['minimum'] == minimum
    cases = [
        ('command_idle', 'HOLD COMMAND_STALL MULTI_COMMAND', dict(idleTimeoutMs=400, commandTimeoutMs=750), 750),
        ('turn_timeout', 'HOLD HEARTBEAT IGNORE_INTERRUPT', dict(idleTimeoutMs=0, commandTimeoutMs=0, timeoutMs=800), 800),
    ]
    for reason, goal, options, limit in cases:
        task = m.scoped('relay_dispatch', dict(requestKey=reason, title=reason, goal=goal, **options))['id']
        follower = m.dispatch(reason + '-follower', 'QUICK')
        assert follower['status'] == 'queued' and follower['waitInfo']['kind'] == 'write_lock'
        until(lambda: m.inspect(task)['status'] == 'running')
        with sqlite3.connect(TEMP / 'state' / 'tasks.sqlite') as db:
            pid = json.loads(db.execute('SELECT body FROM tasks WHERE id=?', (task,)).fetchone()[0])['pid']
        delivery = notice(task, timeout=10)
        view = m.inspect(task)
        assert view['status'] == 'blocked' and not view['holdsWriteLock'] and view['noticeId'] in delivery[2]
        assert (view['result']['timeoutReason'], view['result']['timeoutMs']) == (reason, limit), view
        assert any(event['kind'] == reason for event in view['events'])
        if reason == 'command_idle':
            assert '命令长时间无输出卡死' in view['result']['summary']
            assert all(s in view['result']['evidence'] for s in ['python -m pytest', 'last command log'])
        panel = m.call('relay_board_changes', {'selected': task, 'limit': 1, 'includeGraphs': False})['selected']
        assert panel['result'] == view['result'] and panel['commands'] == view['commands']
        assert process_exited(pid)
        notice(follower['id'], timeout=8)
        assert m.control(follower['id'], 'accept')['status'] == 'done'
    print('PASS command stall despite RPC activity, total timeout despite command output, forced shutdown and lock reuse')


def check_telemetry(m):
    first_cwd, large_cwd = PROJECT / 'telemetry-summary', PROJECT / 'telemetry-large'
    first_cwd.mkdir()
    large_cwd.mkdir()
    args = dict(requestKey='telemetry-summary', title='telemetry-summary', goal='QUICK TELEMETRY',
                cwd=str(first_cwd), difficulty='simple', graphId='telemetry', commandTimeoutMs=0)
    task = m.scoped('relay_dispatch', args)['id']
    notice(task, timeout=8)
    first = m.inspect(task)
    assert first['usage'] == dict(totalTokens=27, inputTokens=18, outputTokens=9, cachedInputTokens=6,
                                  cacheWriteInputTokens=3, reasoningOutputTokens=3, modelContextWindow=100000)
    assert first['contextTokens'] == first['modelUsage'][luna]['contextTokens'] == 18
    assert first['changedFiles'] == [dict(path='telemetry.txt', kind='add', additions=1, deletions=0)]
    assert first['diff'].endswith('+latest\n') and not first['diffTruncated']
    signed = m.scoped_args('relay_inspect', {'id': task}, ORIGIN)
    default = m.req('tools/call', {'name':'relay_inspect', 'arguments':signed})['structuredContent']
    assert default['result'] == first['result'] and default['noticeId'] == first['noticeId']
    assert default['changedFiles'] == first['changedFiles'] and default['diffAvailable']
    assert {'diff', 'goal', 'commands', 'events', 'discussion'}.isdisjoint(default)
    assert default['command'] == {k:v for k, v in first['command'].items() if k != 'output'}
    patch = m.scoped('relay_inspect', {'id': task, 'include': ['diff']})
    assert patch['diff'] == first['diff'] and 'events' not in patch
    activity = m.scoped('relay_inspect', {'id': task, 'include': ['activity']})
    assert activity['commands'] == first['commands'] and 'diff' not in activity

    start = len(messages())
    m.control(task, 'resume', 'TELEMETRY KEEP_DIFF', difficulty='standard', idleTimeoutMs=0)
    notice(task, start, timeout=8)
    second = m.inspect(task)
    assert second['threadId'] == first['threadId'] and second['turnId'] != first['turnId']
    assert second['turns'] == 2 and second['usage']['totalTokens'] == 45 and second['usage']['modelContextWindow'] == 32000
    assert (second['diff'], second['changedFiles'], second['diffTruncated']) == (first['diff'], first['changedFiles'], False)
    assert second['timeouts'] == dict(idleTimeoutMs=0, commandTimeoutMs=0)
    by_model = second['modelUsage']
    assert second['contextTokens'] == by_model[sol]['contextTokens'] == 9 and by_model[luna]['contextTokens'] == 18
    assert (by_model[luna]['turns'], by_model[luna]['usage']['totalTokens'], by_model[luna]['durationMs']) == (1, 27, first['durationMs'])
    assert (by_model[sol]['turns'], by_model[sol]['usage']['totalTokens']) == (1, 18)
    assert by_model[sol]['durationMs'] > 0 and sum(v['durationMs'] for v in by_model.values()) == second['durationMs']
    assert m.scoped('relay_dispatch', args)['id'] == task

    board = m.call('relay_board_changes', {'query': 'telemetry-summary', 'selected': task, 'limit': 1})
    graph = next(g for g in board['graphs'] if g['graphId'] == 'telemetry')
    assert graph['stats'] == board['stats']['filtered']
    assert graph['stats']['total'] == 1 and graph['stats']['usage']['totalTokens'] == 45
    assert graph['stats']['models'][luna]['usage']['totalTokens'] == 27
    assert graph['stats']['difficulties'] == {'standard': 1} and graph['stats']['statuses'] == {'review': 1}
    assert 'diff' not in board['tasks'][0] and board['tasks'][0]['changedFilesCount'] == 1
    assert board['tasks'][0]['contextTokens'] == board['selected']['contextTokens'] == second['contextTokens']
    assert board['selected']['diff'] == second['diff']
    listing = {'query': 'telemetry-summary', 'limit': 1, 'includeGraphs': False}
    first_packet = m.call('relay_board_changes', {**listing, 'autoSelect': True})
    assert first_packet['selected']['id'] == task and first_packet['selected']['diff'] == second['diff']
    hints = dict(knownRevision=first_packet['revision'], templatesVersion=first_packet['templatesVersion'],
                 knownDiffKey=first_packet['selected']['diffKey'])
    delta = m.call('relay_board_changes', {**listing, **hints, 'selected': task})
    assert delta.keys() == {'revision', 'total', 'offset', 'selected'}
    assert delta['selected']['diffUnchanged'] and 'diff' not in delta['selected']
    deferred = m.call('relay_board_changes', {**listing, **hints, 'selected': task, 'includeDiff': False})['selected']
    assert deferred['diffDeferred'] and 'diff' not in deferred
    assert deferred['diffKey'] == hints['knownDiffKey'] and deferred['changedFilesCount'] == 1
    assert deferred['changedFiles'] == second['changedFiles'] and not deferred['diffTruncated']
    assert m.call('relay_board', {}) == {'total': first_packet['total']}
    with sqlite3.connect(TEMP / 'state' / 'tasks.sqlite') as db:
        persisted = json.loads(db.execute('SELECT body FROM tasks WHERE id=?', (task,)).fetchone()[0])
        for key in ('usage', 'contextTokens', 'modelUsage', 'changedFiles'):
            assert persisted[key] == second[key]
        assert 'diff' not in persisted
        assert db.execute('SELECT diff FROM task_diffs WHERE id=?', (task,)).fetchone() == (second['diff'],)
    large = m.scoped('relay_dispatch', dict(requestKey='telemetry-large', title='telemetry-large',
        cwd=str(large_cwd), goal='BLOCK TELEMETRY_LARGE', graphId='telemetry', difficulty='browser'))['id']
    notice(large, timeout=8)
    board = m.call('relay_board_changes', {'query': 'telemetry', 'selected': large, 'limit': 1, 'filter': 'attention'})
    stats, panel = board['stats']['filtered'], board['selected']
    assert board['filteredTotal'] == stats['total'] == 2 and len(board['tasks']) == 1
    assert stats['usage']['totalTokens'] == 72 and stats['models'][terra]['usage']['totalTokens'] == 27
    assert stats['durationMs'] == second['durationMs'] + panel['durationMs']
    assert stats['difficulties'] == {'standard': 1, 'browser': 1} and stats['statuses'] == {'review': 1, 'blocked': 1}
    assert board['stats']['global']['total'] == board['total'] > stats['total']
    assert next(g for g in board['graphs'] if g['graphId'] == 'telemetry')['stats'] == stats
    assert panel['status'] == 'blocked' and not panel['diffTruncated'] and len(panel['diff']) > 131072
    assert panel['changedFiles'][-1] == dict(path='deleted.txt', kind='delete', additions=0, deletions=1)
    assert 'deleted.txt' in panel['diff'] and board['tasks'][0]['changedFilesCount'] == 3
    m.control(large, 'cancel')
    review = m.review(task, expected_notice=second['noticeId'])
    signed = m.scoped_args('relay_control', dict(id=task, action='accept', note='已核对变更与用量记录',
                            expectedNotice=review['noticeId']), ORIGIN)
    receipt = m.req('tools/call', {'name':'relay_control', 'arguments':signed})['structuredContent']
    assert receipt['status'] == 'done' and receipt['threadId'] == second['threadId']
    assert {'result', 'diff', 'goal', 'commands', 'events', 'discussion'}.isdisjoint(receipt)
    print('PASS panel telemetry, initial selection and incremental MCP payload, including complete large patches')


def git(cwd, *args):
    return subprocess.check_output(['git', '-C', str(cwd), *args], text=True).strip()


def worktree_fixture(name):
    repo = PROJECT / name
    subdir = repo / 'sub'
    subdir.mkdir(parents=True)
    for path in ('common.txt', 'staged.txt', 'unstaged.txt'):
        (subdir / path).write_text('original\n')
    git(repo, 'init', '-q')
    git(repo, 'config', 'user.name', 'Relay Test')
    git(repo, 'config', 'user.email', 'relay-test@localhost')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'base')
    return repo, subdir


def worktree_dispatch(m, cwd, key, **overrides):
    return m.scoped('relay_dispatch', dict(cwd=str(cwd), requestKey=key, title=key,
        **({'goal': 'HOLD', 'worktree': True} | overrides)))


def assert_worktree_gone(repo, view):
    assert not Path(view['worktreePath']).exists()
    assert not git(repo, 'branch', '--list', view['worktreeBranch'])
    assert view['worktreePath'] not in git(repo, 'worktree', 'list', '--porcelain')


def assert_worktree_cwd(view, sub):
    path = Path(view['worktreePath'])
    history = json.loads((TEMP / (view['threadId'] + '.history')).read_text())
    assert history[-1]['cwd'] == {'rpc': str(path / sub), 'process': str(path / sub)}, history


def check_worktree_parallel_merge(m):
    repo, sub = worktree_fixture('isolated')
    base = git(repo, 'rev-parse', 'HEAD')
    rejected(lambda: worktree_dispatch(m, PROJECT, 'worktree-not-git'), 'Git 仓库')
    rejected(lambda: worktree_dispatch(m, sub, 'worktree-read', mode='read'), '仅用于 relay_dispatch 的 write')
    rejected(lambda: m.scoped('relay_discuss', dict(requestKey='worktree-discussion', title='讨论',
        question='问题', position='判断', cwd=str(sub), worktree=True)), '仅用于 relay_dispatch 的 write')
    shared = worktree_dispatch(m, sub, 'shared-writer', worktree=False)['id']
    left = worktree_dispatch(m, sub, 'isolated-left', graphId='isolated', goal='HOLD TELEMETRY')['id']
    right = worktree_dispatch(m, sub, 'isolated-right', graphId='isolated')['id']
    until(lambda: all(m.inspect(task)['status'] == 'running' for task in (left, right, shared)))
    assert m.inspect(shared)['holdsWriteLock']
    views = [m.inspect(task) for task in (left, right)]
    for view in views:
        assert view['worktree'] and not view['holdsWriteLock'] and view['baseCommit'] == base
        assert view['repoRoot'] == str(repo) and view['worktreeSubdir'] == 'sub'
        assert Path(view['worktreePath']).parent == TEMP / 'hub' / 'worktrees'
        assert_worktree_cwd(view, 'sub')
    paths = [Path(view['worktreePath']) for view in views]
    assert paths[0] != paths[1] and views[0]['worktreeBranch'] != views[1]['worktreeBranch']
    assert worktree_dispatch(m, sub, 'isolated-left', graphId='isolated', goal='HOLD TELEMETRY')['id'] == left
    rejected(lambda: worktree_dispatch(m, sub, 'isolated-left', graphId='isolated', goal='HOLD TELEMETRY',
                                     worktree=False), '首次 worktree 设置不同')
    rejected(lambda: m.control(left, 'resume', '不适用', mergeStrategy='skip'), 'mergeStrategy')

    a, b = [path / 'sub' for path in paths]
    (a / 'committed.txt').write_text('committed\n')
    git(a, 'add', 'committed.txt')
    git(a, 'commit', '-qm', 'child commit')
    (a / 'staged.txt').write_text('staged\n')
    git(a, 'add', 'staged.txt')
    (a / 'unstaged.txt').write_text('unstaged\n')
    (a / '未跟踪.txt').write_text('untracked\n')
    (b / 'right.txt').write_text('second task\n')
    left_status = git(a, 'status', '--porcelain')
    for task in (left, right):
        m.control(task, 'steer', 'finish')
        notice(task, timeout=12)
    board = m.call('relay_board_changes', {'selected': left, 'query': 'isolated', 'workspace': str(sub)})
    panel = board['selected']
    assert panel['status'] == 'review' and not panel['diffTruncated']
    assert {row['id'] for row in board['tasks'] if row['worktree']} == {left, right}
    graph = next(g for g in board['graphs'] if g['graphId'] == 'isolated')
    assert {row['id'] for row in graph['nodes'] if row['worktree']} == {left, right}
    assert graph['stats']['usage']['totalTokens'] == panel['usage']['totalTokens'] == 27
    assert {f['path']: (f['kind'], f['additions'], f['deletions']) for f in panel['changedFiles']} == {
        'sub/committed.txt': ('add', 1, 0), 'sub/staged.txt': ('update', 1, 1),
        'sub/unstaged.txt': ('update', 1, 1), 'sub/未跟踪.txt': ('add', 1, 0),
    }
    assert all('+' + s in panel['diff'] for s in ('committed', 'staged', 'unstaged', 'untracked'))
    assert git(a, 'status', '--porcelain') == left_status and git(repo, 'status', '--porcelain') == ''
    rejected(lambda: m.control(left, 'accept'), '共享写任务正在执行')
    m.control(shared, 'cancel')
    (sub / 'local.txt').write_text('local index\n')
    git(repo, 'add', 'sub/local.txt')
    (sub / 'local.txt').write_text('local worktree\n')
    local_status = git(repo, 'status', '--porcelain')
    items = []
    for task in (left, right):
        event = m.inspect(task)['noticeId']
        m.review(task, expected_notice=event)
        items.append(dict(id=task, expectedNotice=event, note='Checked worktree ' + task))
    queued = m.scoped('relay_control', {'action': 'accept', 'items': items})['tasks']
    assert [(entry['id'], entry['status'], entry['worktreeAcceptance']['status']) for entry in queued] == [
        (left, 'review', 'running'), (right, 'review', 'running')]
    until(lambda: all(m.inspect(task)['status'] == 'done' for task in (left, right)))
    for task, view in zip((left, right), views):
        accepted = m.control(task, 'accept')
        assert (accepted['status'], accepted['mergeStatus']) == ('done', 'merged')
        assert_worktree_gone(repo, view)
    done = m.call('relay_board_changes', {'selected': left, 'filter': 'done', 'includeGraphs': False})['selected']
    assert done['status'] == 'done' and done['diff'] == panel['diff'] and done['changedFiles'] == panel['changedFiles']
    assert git(repo, 'status', '--porcelain') == local_status
    assert git(repo, 'show', ':sub/local.txt') == 'local index'
    assert (sub / 'local.txt').read_text() == 'local worktree\n'
    assert git(repo, 'rev-list', '--count', base + '..HEAD') == '2'
    start = len(messages())
    m.control(left, 'resume', '同一会话复核已合并结果')
    notice(left, start)
    reopened = m.inspect(left)
    assert (reopened['threadId'], reopened['worktreePath'], reopened['status']) == (done['threadId'], done['worktreePath'], 'review')
    assert (Path(reopened['worktreePath'])/'sub'/'committed.txt').read_text() == 'committed\n'
    assert m.control(left, 'accept')['status'] == 'done'
    assert_worktree_gone(repo, reopened)
    for name, content in {'committed.txt': 'committed', 'staged.txt': 'staged', 'unstaged.txt': 'unstaged',
                          '未跟踪.txt': 'untracked', 'right.txt': 'second task'}.items():
        assert git(repo, 'show', 'HEAD:sub/' + name) == content
    print('PASS concurrent isolated and shared writers, real Git review diff and consecutive clean merges')


def check_worktree_conflict_and_cancel(m):
    repo, sub = worktree_fixture('isolated-conflicts')
    first, second = [worktree_dispatch(m, sub, key)['id'] for key in ('isolate-conflict-first', 'isolate-conflict-second')]
    until(lambda: all(m.inspect(task)['status'] == 'running' for task in (first, second)))
    for task, content in ((first, 'first'), (second, 'second')):
        path = Path(m.inspect(task)['worktreePath'])
        (path / 'sub/common.txt').write_text(content + '\n')
        m.control(task, 'steer', 'finish')
        notice(task, timeout=12)
    (sub / 'common.txt').write_text('main local work\n')
    rejected(lambda: m.control(first, 'accept'), '会被合并覆盖的未提交改动')
    assert m.inspect(first)['conflicts'] == ['sub/common.txt']
    assert (sub / 'common.txt').read_text() == 'main local work\n'
    git(repo, 'restore', '--', 'sub/common.txt')
    assert m.control(first, 'accept')['mergeStatus'] == 'merged'
    before = m.inspect(second)
    path = Path(before['worktreePath'])
    main_head, task_head = git(repo, 'rev-parse', 'HEAD'), git(path, 'rev-parse', 'HEAD')
    m.review(second, expected_notice=before['noticeId'])
    args = {'id': second, 'action': 'accept', 'expectedNotice': before['noticeId'], 'note': '已核对第二笔工作树结果'}
    event = {'conversationId': ORIGIN, 'workspacePaths': [str(PROJECT)], 'toolCall': {'name': 'relay_control', 'args': args}, 'stepIdx': 3}
    hook = json.loads(subprocess.check_output(['node', 'scripts/context.mjs'], cwd=ROOT, env=ENV, input=json.dumps(event), text=True))
    result = m.req('tools/call', {'name': 'relay_control', 'arguments': {**args, **hook['overwrite']}})
    assert result['isError'] and '反重力处理' in result['content'][0]['text']
    details = result['structuredContent']
    assert details['worktreePath'] == str(path) and details['worktreeBranch'] == before['worktreeBranch']
    assert (details['status'], details['mergeStatus'], details['conflicts']) == ('review', 'conflict', ['sub/common.txt'])
    after = m.inspect(second)
    assert after['mergeStatus'] == 'conflict' and after['status'] == 'review' and after['conflicts'] == details['conflicts']
    assert git(repo, 'status', '--porcelain') == '' and git(repo, 'rev-parse', 'HEAD') == main_head
    assert git(path, 'rev-parse', 'HEAD') == task_head and (path / 'sub/common.txt').read_text() == 'second\n'
    assert (sub / 'common.txt').read_text() == 'first\n'
    skipped = m.control(second, 'accept', mergeStrategy='skip')
    assert (skipped['status'], skipped['mergeStatus']) == ('done', 'skipped')
    assert path.is_dir() and git(repo, 'rev-parse', 'HEAD') == main_head
    assert git(repo, 'branch', '--list', before['worktreeBranch'])

    cancelled = worktree_dispatch(m, sub, 'isolate-cancel')['id']
    until(lambda: m.inspect(cancelled)['status'] == 'running')
    view = m.inspect(cancelled)
    (Path(view['worktreePath']) / 'draft.txt').write_text('cancelled\n')
    assert m.control(cancelled, 'cancel')['status'] == 'cancelled'
    assert_worktree_gone(repo, view)
    assert m.control(cancelled, 'cancel')['status'] == 'cancelled'
    print('PASS dirty main protection, structured conflict with both checkouts intact, skip and cancel')


def check_worktree_recovery(m, worker):
    repo, sub = worktree_fixture('isolated-recovery')
    task = worktree_dispatch(m, sub, 'isolate-recover')['id']
    until(lambda: m.inspect(task)['status'] == 'running')
    before = m.inspect(task)
    wt = Path(before['worktreePath'])
    (wt / 'prior.txt').write_text('before restart\n')
    worker.terminate()
    worker.wait(timeout=10)
    worker = start_worker()
    notice(task, timeout=12)
    held = m.inspect(task)
    assert held['status'] == 'blocked' and held['reconciliation'] and held['turns'] == 1
    assert (wt / 'prior.txt').read_text() == 'before restart\n'
    m.control(task,'resume','已核对工作树，继续检查 prior.txt',resumeIntent='followup',expectedNotice=held['noticeId'])
    until(lambda: m.inspect(task)['status'] == 'review')
    recovered = m.inspect(task)
    assert (recovered['status'], recovered['threadId'], recovered['worktreePath']) == ('review', before['threadId'], str(wt))
    assert 'before restart' in recovered['diff']
    assert_worktree_cwd(recovered, 'sub')
    m.control(task, 'resume', '继续核对工作树')
    until(lambda: m.inspect(task)['status'] == 'review' and m.inspect(task)['turns'] == 3)
    assert_worktree_cwd(m.inspect(task), 'sub')
    shutil.rmtree(wt)
    m.control(task, 'resume', '检查缺失的工作树')
    lost = m.inspect(task)
    assert lost['status'] == 'blocked' and lost['threadId'] == before['threadId'] and lost['turns'] == 3
    assert 'Worktree 已丢失' in lost['result']['evidence']
    m.control(task, 'cancel')
    assert_worktree_gone(repo, lost)
    print('PASS restart and explicit resume reuse the checkout, missing checkout blocks safely')
    return worker


def check_stale_worker(entrypoint='dist/server.cjs'):
    directory = TEMP / 'socket'
    directory.mkdir(mode=0o700)
    path = directory / 'events.sock'
    requests = []
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(path)); server.listen(); server.settimeout(8)
    def respond():
        for response in ({'result': {'total': 0}}, {'error': '未知方法。'}) * 3:
            with server.accept()[0] as connection:
                with connection.makefile() as reader:
                    requests.append(json.loads(reader.readline()))
                connection.sendall(json.dumps(response).encode() + b'\n')
    responder = threading.Thread(target=respond, daemon=True)
    responder.start()
    m = MCP(entrypoint)
    try:
        rejected(lambda: m.call('relay_dispatch', {'requestKey':'stale','title':'stale','goal':'QUICK',
            'host':'fixture-arch', 'cwd':str(PROJECT)}), '仍在使用旧版')
        assert requests[0]['method'] == 'board' and requests[0]['args']['summaryOnly']
        assert requests[1]['method'] == 'v15/dispatch' and 'id' not in requests[1]
        rejected(lambda: m.call('relay_adopt', {'scope': 'conversation'}), '仍在使用旧版')
        assert requests[2]['method'] == 'board' and requests[2]['args']['summaryOnly']
        assert requests[3]['method'] not in ('adopt', 'v2/adopt', 'v3/adopt', 'v4/adopt')
        rejected(lambda: m.call('relay_control', dict(id=str(uuid.uuid4()), action='resume',
            note='新线索', resumeIntent='followup')), '仍在使用旧版')
        assert requests[5]['method'] == 'v6/control'
    finally:
        m.close(); responder.join(timeout=9); server.close(); path.unlink()
    print('PASS an unreloaded worker rejects SSH dispatch, conversation adoption and explicit follow-ups')


def check_native_goal(m):
    for mode in ('read', 'write'):
        args = dict(requestKey='native-goal-' + mode, title='Native goal ' + mode,
            goal='Verify the result with evidence.' + '长目标' * 2200 + 'GOAL_END', mode=mode, goalMode=True)
        if mode == 'write':
            args.update(host='fixture-arch', cwd=str(PROJECT))
        task = m.scoped('relay_dispatch', args)
        assert task['goalMode'] and m.scoped('relay_dispatch', args)['id'] == task['id']
        ident = task['id']
        notice(ident)
        first = m.inspect(ident)
        assert (first['status'], first['turns'], first['result']['evidence']) == ('review', 2, 'Goal evidence')
        begin = len(messages())
        m.control(ident, 'resume', 'Verify replacement evidence.')
        notice(ident, begin)
        resumed = m.inspect(ident)
        assert (resumed['threadId'], resumed['turns'], resumed['status']) == (first['threadId'], 4, 'review')
        m.control(ident, 'accept')
    print('PASS native goals follow automatic turns through completion and reuse their execution session')


def check_execution_prompt(m):
    from benchmark_lifecycle import check_marker
    assert check_marker("MARK_01", "MARK_01；文件 input.txt") == (True, None)
    assert check_marker("MARK_01", "MA\u200bRK_01") == (False, {
        "reason": "unexpected-format-control", "controls": ["U+200B"]})
    for wrong in ("MARK_010", "XMARK_01", "mark_01", "MARK-01"):
        assert not check_marker("MARK_01", wrong)[0]
    reads = REVIEW_READS.read_text()
    private = '<codex-relay-host-guide>HOST_ONLY\n<codex-relay-main-review>REVIEW_ONLY</codex-relay-main-review>\n</codex-relay-host-guide>'
    goal = '核对输入顺序。通过条件：记录 A、B 的输出。'
    followup = '仅核对新增材料 B/A。'
    flag = 'plugins.codex-relay-desktop@codex-relay-local.enabled=false'

    def sent(thread):
        return json.loads((TEMP / (thread + '.history')).read_text())

    def check_turn(turn, wanted):
        prompt = turn['items'][0]['content'][0]['text'].split('\n', 1)[1]
        assert prompt == wanted, prompt
        args = turn['rpcThread']['args']
        assert args[:5] == ['app-server', '--listen', 'stdio://', '-c', flag]
        assert 'project_doc_max_bytes=0' in args and 'skills.include_instructions=false' in args
        assert 'features.memories=false' in args and 'features.hooks=false' in args
        assert args[-1].endswith('/relay-profile-v1/relay-base-v1.md')
        instructions = turn['rpcThread']['developerInstructions']
        assert not any(text in instructions for text in ('relay_inspect', 'relay_control', 'HOST_ONLY', 'REVIEW_ONLY'))

    for host in (None, 'fixture-arch'):
        for mode in ('read', 'write'):
            options = {'host': host, 'cwd': str(PROJECT)} if host else {}
            key = f'prompt-scope-{host}-{mode}'
            task = m.scoped('relay_dispatch', dict(requestKey=key, title=key, mode=mode,
                goal=goal + '\n' + private, **options))['id']
            delivered = notice(task)[2]
            assert delivered.startswith('<codex-relay-host-guide>') and 'review: true' in delivered
            original = m.review(task, expected_notice=m.inspect(task)['noticeId'])
            assert 'reviewPrompt' not in original
            thread = original['threadId']
            initial = sent(thread)[0]
            check_turn(initial, goal)
            assert_network(initial, original['sandbox'])
            begin = len(messages())
            m.control(task, 'resume', followup + '\n' + delivered + '\n' + private)
            notice(task, begin)
            assert m.inspect(task)['threadId'] == thread
            resumed = sent(thread)[1]
            check_turn(resumed, '继续指令：' + followup)
            assert_network(resumed, original['sandbox'])
            m.control(task, 'accept')

    task = m.scoped('relay_dispatch', dict(requestKey='prompt-scope-steer', title='scope steer',
        mode='read', goal='HOLD'))['id']
    until(lambda: m.inspect(task)['status']=='running')
    thread = m.inspect(task)['threadId']
    m.control(task, 'steer', private + '\n补充条件：使用同一份样本。')
    assert json.loads((TEMP / (thread + '.steer.json')).read_text()) == [
        {'type':'text', 'text':'补充条件：使用同一份样本。'}]
    m.control(task, 'cancel')
    assert REVIEW_READS.read_text() == reads
    print('PASS local and SSH readers and writers isolate host guidance on dispatch, resume and steer')


def check_review_prompt(m):
    actor = str(uuid.uuid4())
    (TEMP / 'metadata.json').write_text(json.dumps({actor: {'parentConversationId':ORIGIN, 'nestingDepth':1}}))
    reads = REVIEW_READS.read_text()
    start = len(messages())
    title = '复核顺序影响'
    t = m.scoped('relay_discuss', dict(requestKey='review-boundary', title=title, question='QUICK 核对样本',
        position='目前两组差异不明', materials='用户约束：检查换序，不能改原始记录', delegate='subagent'))['id']
    rejected(lambda: m.review(t), '讨论完成并交回')
    child = m.scoped('relay_control', dict(id=t, action='claim'), actor)
    packet = until(lambda: next((p for p in messages()[start:] if t in p[2]), None), timeout=12)
    assert packet[1] == actor and 'review: true' not in packet[2]
    first = m.scoped('relay_inspect', dict(id=t), actor)
    assert 'reviewPrompt' not in child and 'reviewPrompt' not in first and 'reviewPrompt' not in m.inspect(t)
    assert 'reviewPrompt' not in m.call('relay_board_changes', {'selected':t})['selected']
    rejected(lambda: m.scoped('relay_inspect', dict(id=t, review=True), actor), '讨论完成并交回')
    rejected(lambda: m.review(t), '讨论完成并交回')
    assert REVIEW_READS.read_text() == reads
    start = len(messages())
    handoff = m.scoped('relay_control', dict(id=t, action='handover', note='两组观察有差异，仍不能判断顺序影响'), actor)
    assert 'review: true' in notice(t,start)[2] and 'reviewPrompt' not in handoff
    assert REVIEW_READS.read_text() == reads
    rejected(lambda: m.scoped('relay_inspect', dict(id=t, review=True, expectedNotice=first['noticeId'])), '已过期')
    assert REVIEW_READS.read_text() == reads
    reviewed = m.review(t)
    assert REVIEW_MARKER in reviewed['reviewPrompt'] and REVIEW_READS.read_text() == reads+'read\n'
    start = len(messages())
    request = 'QUICK 只验证输入顺序，材料 B/A。'
    m.control(t, 'resume', request + '\n' + reviewed['reviewPrompt'], delegate='subagent')
    claim = m.scoped('relay_control', dict(id=t, action='claim'), actor)
    assert REVIEW_MARKER not in json.dumps(claim)
    packet = until(lambda: next((p for p in messages()[start:] if t in p[2]), None), timeout=12)
    assert packet[1] == actor and REVIEW_MARKER not in packet[2]
    updated = m.scoped('relay_inspect', dict(id=t), actor)
    assert updated['threadId'] == first['threadId']
    history = json.loads((TEMP / (first['threadId']+'.history')).read_text())
    protocol = json.loads((TEMP / (first['threadId']+'.thread.json')).read_text())
    assert '用户约束' in history[0]['items'][0]['content'][0]['text']
    assert request in history[1]['items'][0]['content'][0]['text'] and len(history)==2
    assert not any(REVIEW_MARKER in json.dumps(part) for part in (history,protocol))
    assert REVIEW_READS.read_text() == reads+'read\n'
    m.control(t, 'handover'); m.review(t); m.control(t, 'accept', '保留顺序影响这一解释')
    print('PASS review prompt read timing, main-only delivery, and same Astra thread with a clean delegated follow-up')


def check_remote(m):
    directory = TEMP / "remote 'work'"
    directory.mkdir()
    args = dict(requestKey='ssh-main', host='fixture-arch', cwd=str(directory), title='核对同一主题', goal='QUICK', difficulty='simple')
    def dispatch(**changes): return m.scoped('relay_dispatch', {**args, **changes})['id']
    def metadata(view): return json.loads((TEMP / (view['threadId']+'.thread.json')).read_text())
    t = dispatch()
    notice(t)
    first = m.inspect(t)
    expected = '反重力派出_' + datetime.fromisoformat(first['created'].replace('Z','+00:00')).astimezone().strftime('%m_%d_%H_') + args['title']
    assert first['host'] == 'fixture-arch' and first['executionCwd'] == str(directory) and first['sessionName'] == expected
    assert metadata(first)['names'] == [expected] and dispatch() == t
    rejected(lambda: dispatch(host='other-arch'), '新的 requestKey')
    history = TEMP / (first['threadId']+'.history')
    assert json.loads(history.read_text())[0]['cwd'] == {'rpc':str(directory), 'process':str(directory)}
    assert m.control(t, 'accept')['status']=='done'
    start = len(messages())
    m.control(t, 'resume', '只验证追加材料')
    notice(t,start)
    second = m.inspect(t)
    assert second['threadId'] == first['threadId'] and metadata(second)['names'] == [expected]
    m.control(t, 'accept')
    other = dispatch(requestKey='ssh-duplicate-title')
    notice(other)
    assert m.inspect(other)['threadId'] != first['threadId']
    m.control(other, 'accept')
    for overrides, evidence in [({'host':'fixture-offline'}, 'test host unavailable'),
                                ({'host':'fixture-no-codex'}, '目标机找不到 Codex CLI'),
                                ({'cwd':str(TEMP/'missing')}, '工作目录无法进入')]:
        invalid = dispatch(requestKey=str(uuid.uuid4()), **overrides)
        notice(invalid)
        result = m.inspect(invalid)
        assert result['status']=='blocked' and result['threadId'] is None, result
        assert evidence in result['result']['evidence'] and 'SSH ' + result['host'] in result['result']['evidence']
    dropped = dispatch(requestKey='ssh-drop', goal='DROP_COMPLETION')
    notice(dropped)
    stopped = m.inspect(dropped)
    assert stopped['status']=='blocked' and stopped['threadId'] and 'connection lost' in stopped['result']['evidence']
    start = len(messages())
    m.control(dropped, 'resume', '核对是否已经完成，避免再次执行')
    notice(dropped,start)
    recovered = m.inspect(dropped)
    assert recovered['status']=='review' and recovered['threadId']==stopped['threadId'] and recovered['turns']==1
    for suffix in ('.thread.json', '.history'):
        (TEMP / (recovered['threadId']+suffix)).unlink()
    start = len(messages())
    m.control(dropped, 'resume', '原会话若存在就继续')
    notice(dropped,start)
    missing = m.inspect(dropped)
    assert missing['status']=='blocked' and missing['threadId']==stopped['threadId']
    assert 'SSH fixture-arch · thread/resume' in missing['result']['evidence']
    m.control(dropped,'cancel')
    print('PASS SSH transport, target path quoting, native name once, stable resume and no fallback on failure')



def check_target_coordination(m):
    directory = PROJECT / "cross-host-writers"
    child = directory / "child"
    child.mkdir(parents=True)
    offline = TEMP / "partition-active"
    def dispatch(key, goal, cwd, host=None, mode="write"):
        args = dict(requestKey=key, title=key, goal=goal, cwd=str(cwd), mode=mode)
        if host: args["host"] = host
        return m.scoped("relay_dispatch", args)["id"]
    owner = dispatch("cross-owner", "HOLD IGNORE_INTERRUPT", directory, "fixture-partition")
    until(lambda: m.inspect(owner)["status"] == "running")
    waiting = dispatch("cross-wait", "QUICK", child)
    reader = dispatch("cross-reader", "QUICK", child, "fixture-independent", "read")
    until(lambda: m.inspect(waiting)["status"] == "queued" and (m.inspect(waiting).get("waitInfo") or {}).get("kind") == "write_lock")
    until(lambda: m.inspect(reader)["status"] == "review")
    m.control(reader, "accept")
    offline.touch()
    try:
        pending = m.control(owner, "takeover")
        assert pending["status"] == "blocked" and pending["holdsWriteLock"] and "停写待确认" in pending["current"], pending
        assert m.inspect(waiting)["status"] in ("queued", "starting")
    finally:
        offline.unlink(missing_ok=True)
    taken = m.control(owner, "takeover")
    assert taken["status"] == "host" and taken["holdsWriteLock"]
    assert m.control(owner, "cancel")["status"] == "cancelled"
    until(lambda: m.inspect(waiting)["status"] == "review", timeout=14)
    m.control(waiting, "accept")
    completed = dispatch("cross-completed", "HOLD", directory, "fixture-partition")
    until(lambda: m.inspect(completed)["status"] == "running")
    offline.touch()
    try:
        try: m.control(completed, "steer", "finish")
        except RuntimeError: pass  # The turn may finish before steer returns.
        until(lambda: m.inspect(completed)["status"] == "blocked")
    finally:
        offline.unlink(missing_ok=True)
    m.control(completed, "resume", "连接已恢复，仅取回原轮结果")
    until(lambda: m.inspect(completed)["status"] == "review")
    result = m.inspect(completed)
    history = json.loads((TEMP / (result["threadId"] + ".history")).read_text())
    assert len(history) == 1 and history[0]["status"] == "completed" and result["turns"] == 1
    m.control(completed, "accept")
    print("PASS local/SSH target writer exclusion, independent reader, partitioned stop and confirmed reconnect")

def check_resume_reconciliation(entrypoint='dist/server.cjs'):
    worker = start_worker()
    m = MCP(entrypoint)
    db_path = TEMP / 'state/tasks.sqlite'

    def snapshot(task):
        with sqlite3.connect(db_path) as db:
            return json.loads(db.execute('SELECT body FROM tasks WHERE id=?', (task,)).fetchone()[0])

    def restart(edit=None):
        nonlocal worker
        worker.kill()
        worker.wait(timeout=10)
        if edit:
            with sqlite3.connect(db_path) as db:
                task, record = edit
                db.execute('UPDATE tasks SET body=? WHERE id=?', (json.dumps(record), task))
        worker = start_worker()
        def listening():
            with socket.socket(socket.AF_UNIX) as probe:
                return probe.connect_ex(str(TEMP / 'socket/events.sock')) == 0
        until(listening)

    def wait_state(task, state):
        return until(lambda: (v if (v := m.inspect(task))['status'] == state else None))

    try:
        for host in ['local', 'fixture-arch']:
            def dispatch(goal):
                return m.scoped('relay_dispatch', dict(requestKey=host + '-' + goal, host=host, cwd=str(PROJECT),
                    title='丢失完成事件', goal=goal, mode='read', idleTimeoutMs=30000))['id']

            # The server performed the work before acknowledging turn/start. Only the marker survives.
            task = dispatch('DROP_START_ACK')
            stopped = wait_state(task, 'blocked')
            record = snapshot(task)
            assert record['turnPending'] and record['turnId'] is None
            thread = stopped['threadId']
            history = TEMP / (thread + '.history')
            original, = json.loads(history.read_text())
            assert original['items'][0]['content'][0]['text'].startswith('[codex-relay:' + record['runKey'] + ']\n')
            noise = [dict(id=str(uuid.uuid4()), status='completed', items=[dict(type='userMessage',
                content=[dict(type='text', text='copied ' + original['items'][0]['content'][0]['text'])])]) for _ in range(25)]
            history.write_text(json.dumps(noise))
            if host == 'local':
                del record['turnPending']  # pre-R10 local worker
            else:
                record.update(status='queued', recovering=True, retryNote='重连', result=None, noticeId=None)
            del record['turnIntent']
            restart((task, record))
            if host == 'local':
                m.control(task, 'resume', '核对原轮次')
            blocked = wait_state(task, 'blocked')
            assert '尚未确认本轮结束' in blocked['result']['evidence'] and json.loads(history.read_text()) == noise
            history.write_text(json.dumps([original, *noise]))
            reads = TEMP / (thread + '.history-rpc')
            previous_reads = len(reads.read_text().splitlines())
            m.control(task, 'resume', '核对原轮次')
            review = wait_state(task, 'review')
            assert review['threadId'] == thread and review['turnId'] == original['id'] and review['turns'] == 1
            assert json.loads(history.read_text()) == [original, *noise]
            queries = [json.loads(line) for line in reads.read_text().splitlines()[previous_reads:]]
            assert queries == [
                dict(method='thread/turns/list', itemsView='full', limit=1),
                dict(method='thread/turns/list', itemsView='summary', limit=64),
                dict(method='thread/items/list', turnId=original['id']),
            ], queries
            m.accept(task)

            for goal in ['DROP_COMPLETION', 'DROP_ACTIVE']:
                task = dispatch(goal)
                stopped = wait_state(task, 'blocked')
                first = snapshot(task)
                thread = stopped['threadId']
                history = TEMP / (thread + '.history')
                original, = json.loads(history.read_text())
                note = '仅核对新增材料' + (' DROP_FOLLOWUP_RESULT' if goal == 'DROP_COMPLETION' else '')
                m.control(task, 'resume', note, resumeIntent='followup', expectedNotice=stopped['noticeId'])
                if goal == 'DROP_ACTIVE':
                    wait_state(task, 'running')
                    pending = snapshot(task)
                    followup_key = pending['resumePlan']['runKey']
                    assert pending['runKey'] == first['runKey'] and followup_key != pending['runKey']
                    assert json.loads(history.read_text()) == [original]
                    restart()
                    wait_state(task, 'running')
                    assert snapshot(task)['resumePlan']['runKey'] == followup_key
                    (TEMP / (thread + '.release')).touch()
                else:
                    wait_state(task, 'blocked')
                    followup_key = snapshot(task)['runKey']
                    assert followup_key != first['runKey']
                    if host == 'local':
                        legacy = snapshot(task)
                        del legacy['turnIntent']
                        legacy['turnPending'] = False  # stale flag from the previous acknowledged turn
                        restart((task, legacy))
                        m.control(task, 'resume', '找回追加工作的结果')
                    else:
                        restart()
                        m.control(task, 'resume', '找回追加工作的结果', resumeIntent='recover')
                review = wait_state(task, 'review')
                turns = json.loads(history.read_text())
                assert review['threadId'] == thread and review['turns'] == len(turns) == 2
                assert review['result']['summary'] == '新增材料已核对'
                assert turns[0]['id'] == original['id'] and turns[0]['status'] == 'completed'
                assert turns[1]['id'] == review['turnId'] and note in turns[1]['items'][0]['content'][0]['text']
                assert goal not in turns[1]['items'][0]['content'][0]['text']
                assert turns[1]['items'][0]['content'][0]['text'].startswith('[codex-relay:' + followup_key + ']\n')
                m.accept(task)
                assert m.control(task, 'resume', '核对已完成轮次', resumeIntent='recover')['status'] == 'done'
                assert json.loads(history.read_text()) == turns
            discussion = m.scoped('relay_discuss', dict(requestKey=host + '-lost-discussion', host=host,
                cwd=str(PROJECT), title='恢复讨论', question='DROP_COMPLETION', position='初步结论'))['id']
            stopped = wait_state(discussion, 'blocked')
            m.control(discussion, 'resume', '仅核对新增材料', resumeIntent='followup', effort='xhigh')
            review = wait_state(discussion, 'review')
            assert review['threadId'] == stopped['threadId'] and review['turns'] == 2
            assert [msg['actor'] for msg in review['discussion']] == ['main', 'astra', 'main', 'astra']
            assert [msg['speaker'] for msg in review['discussion'][1::2]] == ['Astra 6.3 · max', 'Astra 6.3 · xhigh']
            assert review['effort'] == 'xhigh'
            assert review['discussion'][2]['body'] == '仅核对新增材料' and review['result']['summary'] == '新增材料已核对'
            print('PASS', host, 'lost acknowledgements, paginated recovery, completed and active follow-ups across restarts')
    finally:
        m.close()
        worker.terminate()
        worker.wait(timeout=12)


def check_adopt(m):
    old_origin = str(uuid.uuid4())
    new_origin = str(uuid.uuid4())
    review_task = m.scoped("relay_dispatch", {
        "requestKey": "adopt-review", "title": "adopt review", "goal": "QUICK", "difficulty": "simple", "mode": "read",
    }, old_origin)["id"]

    def inspect(task, origin):
        return m.scoped("relay_inspect", {"id": task}, origin)

    until(lambda: inspect(review_task, old_origin)["delivery"] == "sent")
    review_event = inspect(review_task, old_origin)["noticeId"]
    m.review(review_task, old_origin, expected_notice=review_event)
    held_task = m.scoped("relay_dispatch", {
        "requestKey": "adopt-held", "title": "adopt held", "goal": "HOLD", "difficulty": "simple", "mode": "read",
        "dependsOn": [review_task],
    }, old_origin)["id"]
    assert inspect(held_task, old_origin)["status"] == "queued"
    delivery_hold = TEMP / f"hold-delivery-{old_origin}"
    delivery_hold.touch()
    try:
        sending = m.scoped("relay_dispatch", {
            "requestKey": "adopt-sending", "title": "adopt sending", "goal": "QUICK", "difficulty": "simple", "mode": "read",
        }, old_origin)["id"]
        until(lambda: delivery_attempts(sending))
        expected = {task: inspect(task, old_origin) for task in (review_task, sending)}
        assert expected[sending]["delivery"] == "pending"

        discovered = m.scoped("relay_adopt", {}, new_origin)
        entry = next(s for s in discovered["sessions"] if s["origin"] == old_origin)
        assert entry["total"] == 3 and entry["counts"]["review"] == 2 and entry["counts"]["queued"] == 1
        rejected(lambda: m.scoped("relay_adopt", {"fromOrigin": old_origin}, new_origin), "单笔任务 ID")
        rejected(lambda: m.scoped("relay_adopt", {"id": sending}, new_origin), sending)
        rejected(lambda: m.scoped("relay_adopt", {"id": sending}, new_origin,
                                   user_input=f"请接管任务 {review_task}"), sending)
        assert inspect(sending, old_origin)["delivery"] == "pending"
        rejected(lambda: inspect(sending, new_origin), "没有这项派单")

        adopted = m.lazy("relay_adopt", {"id": sending, "fromOrigin": old_origin}, new_origin,
                         user_input=f"请接管任务 {sending}")
        assert adopted["adoptedCount"] == 1 and adopted["fromOrigin"] == old_origin
        assert [task["id"] for task in adopted["tasks"]] == [sending]
        for task in (review_task, held_task):
            assert inspect(task, old_origin)["id"] == task
            rejected(lambda: inspect(task, new_origin), "没有这项派单")

        received = until(lambda: [packet for packet in messages()
                                  if packet[1] == new_origin and sending in packet[2]])
        assert len(received) == 1 and expected[sending]["noticeId"] in received[0][2]
        assert not any(packet[1] == old_origin and sending in packet[2] for packet in messages())
        assert not any(packet[1] == new_origin and review_task in packet[2] for packet in messages())

        adopted = m.scoped("relay_adopt", {"id": review_task}, new_origin,
                           user_input="请接管 adopt review 这笔任务", approve=True)
        assert adopted["adoptedCount"] == 1 and [task["id"] for task in adopted["tasks"]] == [review_task]
        received = until(lambda: [packet for packet in messages()
                                  if packet[1] == new_origin and review_task in packet[2]])
        assert len(received) == 1 and review_event in received[0][2]
        rejected(lambda: m.scoped("relay_control", {"id": review_task, "action": "accept",
            "expectedNotice": review_event, "note": "还没有在接管对话重新核对"}, new_origin), "核对这笔任务的当前结果")
        for task, old in expected.items():
            migrated = inspect(task, new_origin)
            assert migrated["originalOrigin"] == old_origin
            assert (migrated["threadId"], migrated["noticeId"]) == (old["threadId"], old["noticeId"])
            rejected(lambda: inspect(task, old_origin), "没有这项派单")
            rejected(lambda: m.scoped("relay_control", {"id": task, "action": "accept",
                "note": "原对话试图验收已移交任务", "expectedNotice": old["noticeId"]}, old_origin), "没有这项派单")
            assert m.accept(task, "已核对该笔接管任务的结果", new_origin,
                            expectedNotice=old["noticeId"])["status"] == "done"
    finally:
        delivery_hold.unlink(missing_ok=True)

    until(lambda: inspect(held_task, old_origin)["status"] == "running")
    rejected(lambda: inspect(held_task, new_origin), "没有这项派单")
    m.scoped("relay_control", {"id": held_task, "action": "takeover", "note": "finish check"}, old_origin)
    m.scoped("relay_control", {"id": held_task, "action": "cancel"}, old_origin)
    print("PASS only explicitly approved individual tasks adopt; sent and in-flight notices keep their event IDs and DAG links")


def check_conversation_adopt():
    settings = {
        'CODEX_RELAY_DATA': str(TEMP / 'conversation-adopt-state'),
        'CODEX_RELAY_MAX_CONCURRENT': '4',
        'CODEX_RELAY_TURN_IDLE_MS': '1800000',
        'CODEX_RELAY_HANDOFF_REMINDER_MS': '600000',
    }
    previous = {key: ENV.get(key) for key in settings}
    ENV.update(settings)
    worker = m = None
    old_origin, new_origin, first_origin, second_origin, choice_origin, outside_origin = (
        str(uuid.uuid4()) for _ in range(6)
    )
    scope = {'scope': 'conversation'}
    user_input = '查看之前派出去的任务'

    def host_overwrite(origin, name, args, workspace=PROJECT):
        event = {'conversationId': origin, 'workspacePaths': [str(workspace)],
                 'toolCall': {'name': name, 'args': args}}
        hook = json.loads(subprocess.check_output(
            ['node', 'scripts/context.mjs'], cwd=ROOT, env=ENV, input=json.dumps(event), text=True,
        ))
        assert hook['decision'] == 'allow'
        return hook['overwrite']

    def dispatch(origin, title, goal='QUICK', *, workspace=PROJECT, **extra):
        args = {
            'requestKey': title, 'title': title, 'goal': goal, 'mode': 'read', **extra,
        }
        return m.call('relay_dispatch', {**args, **host_overwrite(origin, 'relay_dispatch', args, workspace)})['id']

    def inspect(origin, task):
        return m.scoped('relay_inspect', {'id': task}, origin)

    def packets(origin, task):
        return [packet for packet in messages() if packet[:2] == ['send-message', origin] and task in packet[2]]

    def sent(origin, task):
        view = inspect(origin, task)
        return view if view['delivery'] == 'sent' else None

    def adopt(origin, *, utterance=user_input, **args):
        return m.scoped('relay_adopt', {**scope, **args}, origin, user_input=utterance)

    def control(origin, task, action, **args):
        return m.scoped('relay_control', {'id': task, 'action': action, **args}, origin)

    try:
        worker = start_worker()
        m = MCP()
        outside = TEMP / 'conversation-adopt-other-project'
        outside.mkdir()
        outside_task = dispatch(outside_origin, '其他项目的任务', 'BLOCK 文件未就绪', workspace=outside)
        until(lambda: sent(outside_origin, outside_task))
        graph = {'graphId': 'adopt-conversation-fixture'}
        history = dispatch(old_origin, '已验收的研究基础', **graph)
        until(lambda: sent(old_origin, history))
        assert m.accept(history, '已核对基础研究', old_origin)['status'] == 'done'

        active = dispatch(old_origin, '仍在运行的研究', 'HOLD', **graph)
        review = dispatch(old_origin, '需要验收的交付', dependsOn=[history], **graph)
        blocked = dispatch(old_origin, '缺少材料的检查', 'BLOCK 需要材料', **graph)
        waiting = dispatch(old_origin, '向用户提问的检查', 'BLOCK 需要选择', **graph)
        queued = dispatch(old_origin, '等待验收的后续', dependsOn=[review], **graph)
        until(lambda: inspect(old_origin, active)['status'] == 'running')
        for task in (review, blocked, waiting):
            until(lambda: sent(old_origin, task))
        review_notice = inspect(old_origin, review)['noticeId']
        m.review(review, old_origin, expected_notice=review_notice)
        assert control(old_origin, waiting, 'ask_user', note='请补充具体材料')['status'] == 'waiting_user'
        before = {task: inspect(old_origin, task) for task in (active, review, blocked, waiting, queued)}
        assert before[queued]['status'] == 'queued' and before[active]['threadId']

        discovery = m.lazy('relay_adopt', {}, new_origin, user_input='后台查询状态', string_args=False)
        assert any(item['origin'] == old_origin for item in discovery['sessions'])
        assert not any(item['origin'] == outside_origin for item in discovery['sessions'])
        rejected(lambda: m.lazy('relay_adopt', scope, new_origin, user_input='刷新任务面板'), '明确')
        for server, tool in (('other_codex-relay_relay', 'relay_adopt'),
                             ('codex-relay_relay', 'some_other_tool')):
            foreign_hook = m.host_hook('call_mcp_tool', {
                'ServerName': server, 'ToolName': tool, 'Arguments': json.dumps(scope),
            }, new_origin, user_input=user_input)
            assert foreign_hook['decision'] == 'allow' and not foreign_hook.get('overwrite')
        ordinary_proof = host_overwrite(new_origin, 'relay_inspect', {})
        rejected(lambda: m.call('relay_adopt', {**scope, **ordinary_proof, 'adoptionProof': '0' * 64}), '授权')
        rejected(lambda: inspect(new_origin, active), '没有这项派单')
        assert inspect(old_origin, active)['threadId'] == before[active]['threadId']

        adopted = m.lazy('relay_adopt', scope, new_origin, user_input=user_input)
        assert adopted['adoptedCount'] == len(before) and adopted['fromOrigin'] == old_origin
        assert {task['id'] for task in adopted['tasks']} == set(before)
        assert adopted['historyCount'] == 1
        assert any(task['id'] == history and task['status'] == 'done' for task in adopted['history'])
        assert inspect(old_origin, history)['status'] == 'done'
        rejected(lambda: inspect(new_origin, history), '没有这项派单')
        for task, original in before.items():
            moved = inspect(new_origin, task)
            assert moved['status'] == original['status'], moved
            assert moved['originalOrigin'] == old_origin
            assert (moved['threadId'], moved['noticeId']) == (original['threadId'], original['noticeId'])
            assert moved['dependsOn'] == original['dependsOn']
            rejected(lambda: inspect(old_origin, task), '没有这项派单')
        assert adopt(new_origin)['adoptedCount'] == 0

        for task in (review, blocked):
            deliveries = until(lambda: packets(new_origin, task))
            assert len(deliveries) == 1 and before[task]['noticeId'] in deliveries[0][2]
        assert not packets(new_origin, waiting)
        assert not packets(new_origin, outside_task)
        rejected(lambda: control(new_origin, review, 'accept', expectedNotice=review_notice,
                                 note='尝试沿用旧会话的验收回执'), '核对这笔任务的当前结果')
        assert m.accept(review, '新会话已核对交付', new_origin, expectedNotice=review_notice)['status'] == 'done'
        assert until(lambda: sent(new_origin, queued))['status'] == 'review'
        assert control(new_origin, active, 'steer', note='finish fixture after adoption')['threadId'] == before[active]['threadId']
        delivered = until(lambda: sent(new_origin, active))
        assert delivered['status'] == 'review' and delivered['threadId'] == before[active]['threadId']
        assert packets(new_origin, active) and not packets(old_origin, active)
        for task in (active, queued):
            assert m.accept(task, '新会话已核对结果', new_origin)['status'] == 'done'
        for task in (blocked, waiting):
            control(new_origin, task, 'cancel')

        first = dispatch(first_origin, '论文证据复核')
        second = dispatch(second_origin, '另一组实验的阻塞', 'BLOCK 缺少输入')
        until(lambda: sent(first_origin, first))
        until(lambda: sent(second_origin, second))
        ambiguous = adopt(choice_origin)
        assert ambiguous['adoptedCount'] == 0
        title = '论文证据复核'
        assert {item['sourceTitle'] for item in ambiguous['candidates']} == {title, '另一组实验的阻塞'}
        rejected(lambda: adopt(choice_origin, sourceTitle=title), '')
        rejected(lambda: adopt(choice_origin, sourceTitle=title, utterance='接手「不匹配的会话标题」'), '')
        assert inspect(first_origin, first)['status'] == 'review'
        assert inspect(second_origin, second)['status'] == 'blocked'
        chosen = adopt(choice_origin, sourceTitle=title, utterance=f'接手「{title}」')
        assert chosen['adoptedCount'] == 1 and chosen['fromOrigin'] == first_origin
        assert [task['id'] for task in chosen['tasks']] == [first]
        later = dispatch(first_origin, '接管完成后由原会话新派出的任务')
        until(lambda: sent(first_origin, later))
        worker.terminate()
        worker.wait(timeout=12)
        worker = start_worker()
        assert adopt(choice_origin)['adoptedCount'] == 0
        assert inspect(first_origin, later)['status'] == 'review'
        rejected(lambda: inspect(choice_origin, later), '没有这项派单')
        assert inspect(second_origin, second)['status'] == 'blocked'
        rejected(lambda: inspect(choice_origin, second), '没有这项派单')
        assert m.accept(first, '已核对选定会话的交付', choice_origin)['status'] == 'done'
        m.accept(later, '原会话已核对后来派出的交付', first_origin)
        control(second_origin, second, 'cancel')

        left, right, picker = (str(uuid.uuid4()) for _ in range(3))
        duplicate = '同名的任务交付'
        left_task = dispatch(left, duplicate)
        right_task = dispatch(right, duplicate)
        for source, task in ((left, left_task), (right, right_task)):
            until(lambda: sent(source, task))
        same_titles = adopt(picker)
        assert same_titles['adoptedCount'] == 0
        matches = same_titles['candidates']
        assert {item['origin'] for item in matches} == {left, right}
        assert len({item['sourceTitle'] for item in matches}) == 2
        for item in matches:
            assert item['latestTitle'] == duplicate
            assert item['sourceTitle'].startswith(duplicate)
            assert item['lastDispatchedAt'] in item['sourceTitle']
        label = next(item['sourceTitle'] for item in matches if item['origin'] == right)
        selected = adopt(picker, sourceTitle=label, utterance=f'接手「{label}」')
        assert selected['adoptedCount'] == 1 and selected['fromOrigin'] == right
        assert [task['id'] for task in selected['tasks']] == [right_task]
        assert inspect(left, left_task)['status'] == 'review'
        rejected(lambda: inspect(picker, left_task), '没有这项派单')
        m.accept(right_task, '已核对选定的同名任务', picker)
        m.accept(left_task, '原会话已核对同名任务', left)

        ssh_source, ssh_outside, ssh_target = (str(uuid.uuid4()) for _ in range(3))
        remote_cwd = TEMP / 'shared-ssh-execution'
        remote_cwd.mkdir()
        remote = {'host': 'fixture-arch', 'cwd': str(remote_cwd)}
        remote_task = dispatch(ssh_source, '本项目派出的纯 SSH 任务', **remote)
        unrelated = dispatch(ssh_outside, '其他项目派到同一台机器的任务', workspace=outside, **remote)
        old_remote = until(lambda: sent(ssh_source, remote_task))
        until(lambda: sent(ssh_outside, unrelated))
        ssh_batch = adopt(ssh_target)
        assert ssh_batch['adoptedCount'] == 1 and ssh_batch['fromOrigin'] == ssh_source
        assert [task['id'] for task in ssh_batch['tasks']] == [remote_task]
        new_remote = until(lambda: sent(ssh_target, remote_task))
        keys = ('host', 'executionCwd', 'sessionName', 'threadId', 'noticeId')
        assert all(new_remote[key] == old_remote[key] for key in keys)
        assert old_remote['noticeId'] in packets(ssh_target, remote_task)[0][2]
        assert inspect(ssh_outside, unrelated)['status'] == 'review'
        rejected(lambda: inspect(ssh_target, unrelated), '没有这项派单')
        assert not packets(ssh_target, unrelated)
        m.accept(remote_task, '已核对接管的 SSH 交付', ssh_target)

        mixed_source, mixed_target = (str(uuid.uuid4()) for _ in range(2))
        local_part = dispatch(mixed_source, '已挂载工作区的旧任务')
        outside_part = dispatch(mixed_source, '未挂载工作区的旧任务', workspace=outside)
        for task in (local_part, outside_part):
            until(lambda: sent(mixed_source, task))
        rejected(lambda: adopt(mixed_target), '当前工作区之外')
        for task in (local_part, outside_part):
            assert inspect(mixed_source, task)['status'] == 'review'
            rejected(lambda: inspect(mixed_target, task), '没有这项派单')
            assert not packets(mixed_target, task)
    finally:
        if m is not None:
            m.close()
        if worker is not None:
            worker.terminate()
            worker.wait(timeout=12)
        for key, value in previous.items():
            if value is None:
                ENV.pop(key, None)
            else:
                ENV[key] = value

    print('PASS lazy and direct adoption preserve notices, disambiguate titles and enforce project scope')


def check_reply_routes():
    directory = TEMP / 'routed'
    directory.mkdir()
    desktop, ssh, incorrect_ssh = 'd-33333333', 's-44444444', 's-55555555'
    desktop_origin, ssh_origin, successor, legacy_origin = (str(uuid.uuid4()) for _ in range(4))
    settings = dict(CODEX_RELAY_DATA=str(directory/'state'), CODEX_RELAY_SOCKET_DIR=str(directory/'ipc'),
                    CODEX_RELAY_TARGET_DATA=str(directory/'leases'), RELAY_FIXTURE=str(directory),
                    CODEX_RELAY_HANDOFF_REMINDER_MS='120000', CODEX_RELAY_TURN_IDLE_MS='0')
    previous = {key:ENV.get(key) for key in (*settings, 'CODEX_RELAY_REPLY_ROUTE')}
    ENV.pop('CODEX_RELAY_REPLY_ROUTE', None)
    ENV.update(settings)
    children = []
    m = None

    def start(route, primary=False):
        p = subprocess.Popen(['node', 'worker.mjs'], cwd=ROOT/'sidecars/events',
                             env={**ENV, 'CODEX_RELAY_REPLY_ROUTE':route}, stderr=subprocess.PIPE, text=True)
        children.append(p)
        def ready():
            if p.poll() is not None:
                raise RuntimeError(p.stderr.read())
            ipc = directory/'ipc'
            return (ipc/('events.sock' if primary else f'n-{route}.sock')).exists()
        until(ready)
        return p

    def routed(name, args, origin, route, **options):
        if route:
            ENV['CODEX_RELAY_REPLY_ROUTE'] = route
        try:
            return m.scoped(name, args, origin, **options)
        finally:
            ENV.pop('CODEX_RELAY_REPLY_ROUTE', None)

    def dispatch(title, origin, route, goal='QUICK'):
        return routed('relay_dispatch', dict(requestKey=title, title=title, goal=goal,
                      difficulty='simple', mode='read'), origin, route)['id']

    def packets(task):
        logfile = directory/'routed-deliveries.jsonl'
        return [p for line in (logfile.read_text().splitlines() if logfile.exists() else [])
                if len(p := json.loads(line)) == 3 and task in p[2]]

    def record(task):
        with sqlite3.connect(directory/'state/tasks.sqlite') as db:
            return json.loads(db.execute('SELECT body FROM tasks WHERE id=?', (task,)).fetchone()[0])

    def wait_record(task, field, value):
        body = record(task)
        return body if body.get(field) == value else None

    try:
        primary = start(desktop, primary=True)
        m = MCP()
        local_task = dispatch('task from desktop', desktop_origin, desktop)
        remote_task = dispatch('task from an offline SSH backend', ssh_origin, ssh)
        older = dispatch('older unbound task', legacy_origin, None)
        misrouted = dispatch('task with a legacy SSH route', ssh_origin, incorrect_ssh)
        blocked = dispatch('blocked task with a legacy SSH route', ssh_origin, incorrect_ssh, goal='BLOCK waiting')
        local_payload = until(lambda: packets(local_task))[0]
        assert local_payload[:2] == [desktop, desktop_origin]
        waiting = until(lambda: wait_record(remote_task, 'delivery', 'retry'))
        assert 'SSH 后台未连接' in waiting['deliveryError'] and not packets(remote_task)
        until(lambda: wait_record(older, 'delivery', 'retry'))
        assert '尚未记录派单后台' in record(older)['deliveryError'] and not packets(older)
        with sqlite3.connect(directory/'state/tasks.sqlite') as db:
            assert db.execute('SELECT delivered, attempts FROM notices WHERE task_id=?', (remote_task,)).fetchone() == (0, 0)

        # A verified manual review is a safe way to attach an old record to its actual host.
        routed('relay_inspect', dict(id=older, review=True, expectedNotice=record(older)['noticeId']),
               legacy_origin, desktop)
        assert record(older)['replyRoute'] == desktop
        secondary = start(ssh)
        for task, status, action in ((misrouted, 'review', 'review'), (blocked, 'blocked', 'acknowledge')):
            before = until(lambda: wait_record(task, 'delivery', 'retry'))
            assert before['status'] == status and not packets(task)
            event = before['noticeId']
            args = dict(id=task, expectedNotice=event, **{action: True})
            rejected(lambda: routed('relay_inspect', args, successor, ssh), '没有这项派单')
            routed('relay_inspect', args, ssh_origin, desktop)
            assert record(task)['replyRoute'] == incorrect_ssh
            routed('relay_inspect', args, ssh_origin, ssh)
            repaired = until(lambda: packets(task))[0]
            assert repaired[:2] == [ssh, ssh_origin] and event in repaired[2]
            assert record(task)['replyRoute'] == ssh
        ready_remote = dispatch('another task from the SSH backend', ssh_origin, ssh)
        remote_payload = until(lambda: packets(ready_remote))[0]
        assert remote_payload[:2] == [ssh, ssh_origin]
        adopted = routed('relay_adopt', {'id':local_task}, successor, ssh, user_input='接管任务 '+local_task)
        event = record(local_task)['noticeId']
        assert adopted['adoptedCount'] == 1 and event in local_payload[2]
        until(lambda: any(packet[:2] == [ssh, successor] and event in packet[2] for packet in packets(local_task)))
        conflict = m.scoped_args('relay_inspect', {}, successor)
        rejected(lambda: m.call('relay_inspect', {**conflict, 'replyRoute':desktop}), '宿主校验')

        # The queued notice is delivered when its own backend returns, with the same event.
        queued_payload = until(lambda: packets(remote_task), timeout=34)[0]
        assert queued_payload[:2] == [ssh, ssh_origin] and waiting['noticeId'] in queued_payload[2]
        primary.terminate()
        assert primary.wait(timeout=12) == 0
        until(lambda: (directory/'ipc/events.sock').exists())
        m.close()
        m = MCP()
        later = dispatch('SSH can own the queue after desktop exits', ssh_origin, ssh)
        assert until(lambda: packets(later))[0][:2] == [ssh, ssh_origin]
        assert secondary.poll() is None
        assert {packet[0] for packet in packets(remote_task)} == {ssh}
    finally:
        if m is not None:
            m.close()
        for child in reversed(children):
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=12)
            child.stderr.close()
        for key, value in previous.items():
            if value is None:
                ENV.pop(key, None)
            else:
                ENV[key] = value
    print('PASS desktop/SSH replies use the signed backend, wait offline, survive takeover and follow explicit adoption', flush=True)


def check_legacy_reply_route_upgrade():
    directory = TEMP / 'legacy-reply'
    generations = directory / '.codex-relay-install/generations'
    old = generations / 'previous'
    installed = generations / 'current'
    old.mkdir(parents=True)
    (old / '.codex-relay-release.json').write_text(json.dumps({
        'commit': '3ceaf9ab7ff0613b74b59a3f3b62e754867b17ad',
    }))
    for name in ('src', 'dist', 'sidecars'):
        shutil.copytree(ROOT / name, installed / name)
    shutil.copyfile(ROOT / 'package.json', installed / 'package.json')

    def ssh_route(profile):
        return 's-' + hashlib.sha256(str(profile).encode()).hexdigest()[:8]

    current = ssh_route(Path.home() / '.gemini/antigravity')
    legacy = ssh_route(old / 'antigravity')
    unknown = 's-77777777'
    settings = dict(CODEX_RELAY_DATA=str(directory/'state'), CODEX_RELAY_SOCKET_DIR=str(directory/'ipc'),
                    CODEX_RELAY_REPLY_ROUTE=current, CODEX_RELAY_HANDOFF_REMINDER_MS='120000')
    previous = {key: ENV.get(key) for key in settings}
    ENV.update(settings)
    worker = m = None

    def record(id):
        with sqlite3.connect(directory / 'state/tasks.sqlite') as db:
            return json.loads(db.execute('SELECT body FROM tasks WHERE id=?', (id,)).fetchone()[0])

    def dispatch(key, route, goal='QUICK', parents=()):
        ENV['CODEX_RELAY_REPLY_ROUTE'] = route
        try:
            return m.scoped('relay_dispatch', dict(requestKey=key, title=key, goal=goal,
                            mode='read', dependsOn=list(parents)))['id']
        finally:
            ENV['CODEX_RELAY_REPLY_ROUTE'] = current

    try:
        # A worker outside the install directory cannot derive legacy aliases.
        worker = start_worker()
        m = MCP()
        review = dispatch('legacy pending review', legacy)
        blocked = dispatch('legacy pending blocker', legacy, 'BLOCK needs input')
        unrelated = dispatch('unknown SSH route', unknown)
        queued = dispatch('legacy future result', legacy, parents=(review,))
        accepted = dispatch('legacy accepted before upgrade', legacy)
        for task in (review, blocked, unrelated, accepted):
            until(lambda: m.inspect(task)['delivery'] == 'retry')
        # Start review using the original, legacy address to reproduce an old terminal record.
        ENV['CODEX_RELAY_REPLY_ROUTE'] = legacy
        try:
            m.accept(accepted)
        finally:
            ENV['CODEX_RELAY_REPLY_ROUTE'] = current
        before = record(accepted)
        events = {task: record(task)['noticeId'] for task in (review, blocked)}
        assert record(queued)['status'] == 'queued'
        assert not any(task in packet[2] for packet in messages() for task in events)
        worker.terminate()
        assert worker.wait(timeout=12) == 0

        # The upgraded worker repairs both pending results and jobs that haven't produced one.
        worker = start_worker(installed)
        for task, event in events.items():
            assert event in notice(task, timeout=8)[2]
            until(lambda: record(task)['delivery'] == 'sent')
            assert record(task)['replyRoute'] == current and record(task)['noticeId'] == event
        assert record(queued)['replyRoute'] == current
        assert record(unrelated)['replyRoute'] == unknown and record(unrelated)['delivery'] == 'retry'
        assert not any(unrelated in packet[2] for packet in messages())
        after = record(accepted)
        assert after['replyRoute'] == current
        assert all(after[key] == before[key] for key in ('updated', 'status', 'threadId', 'noticeId'))
        m.control(accepted, 'resume', 'QUICK confirm follow-up')
        assert before['noticeId'] not in notice(accepted, timeout=8)[2]
        assert record(accepted)['threadId'] == before['threadId']
        rejected(lambda: m.scoped('relay_control', dict(id=review, action='accept', expectedNotice=events[review],
                        note='still needs review')), '核对这笔任务的当前结果')
        m.accept(review)
        notice(queued, timeout=8)
        assert record(queued)['replyRoute'] == current
    finally:
        if m is not None:
            m.close()
        if worker is not None:
            worker.terminate()
            worker.wait(timeout=12)
        for key, value in previous.items():
            if value is None:
                ENV.pop(key, None)
            else:
                ENV[key] = value
    print('PASS upgrade repairs proven legacy routes before delivery and preserves original recipients and review events')


def check():
    print("Regression workspace",TEMP,flush=True)
    check_sqlite_persist()
    check_context_budget()
    check_stale_worker()
    worker=start_worker();m=MCP()
    try:
        try: m.call("relay_dispatch",{"requestKey":"bad","title":"bad","goal":"bad","effort":"low"})
        except RuntimeError as e: assert "对话 ID" in str(e)
        else: raise AssertionError("no owner")
        try: m.call("relay_dispatch",{"requestKey":"fake","title":"fake","goal":"fake","effort":"max","origin":ORIGIN,"roots":[str(PROJECT)],"hostProof":"0"*64})
        except RuntimeError as e: assert "宿主校验" in str(e)
        else: raise AssertionError("forged context")
        routed_tasks = check_routing(m)
        permission_tasks = check_permissions(m)
        base = len(messages())
        held=m.dispatch("one","HOLD")["id"]
        assert held==m.dispatch("one","HOLD")["id"]
        until(lambda: m.inspect(held)["command"])
        assert len(messages())==base
        print("PASS no wake for progress or an ordinary failing command; dispatch retry idempotent")
        alias = PROJECT.with_name(PROJECT.name.upper())
        args = {"requestKey":"two", "title":"two", "goal":"QUICK", "difficulty":"simple", "mode":"write"}
        if alias.is_dir():
            args["cwd"] = str(alias)
        other=m.scoped("relay_dispatch", args)["id"]
        assert other==m.dispatch("two","QUICK")["id"]
        queued=m.inspect(other)
        assert queued["status"]=="queued" and queued["startedAt"] is None and queued["turns"]==0
        reader=m.dispatch("reader","QUICK","read")["id"];notice(reader)
        m.control(reader,"accept")
        try: m.scoped("relay_inspect",{"id":held},str(uuid.uuid4()))
        except RuntimeError: pass
        else: raise AssertionError("cross-conversation ownership")
        before=m.inspect(held)
        assert m.control(held,"takeover","手动排障")["status"]=="host"
        stopped=m.inspect(held)
        assert before["turns"]==stopped["turns"]==1 and before["finishedAt"] is None
        assert stopped["startedAt"] <= stopped["finishedAt"] and stopped["durationMs"] >= 0
        assert m.inspect(other)["status"]=="queued"
        m.control(held,"resume","已核对测试入口");notice(held)
        after=m.inspect(held);assert after["threadId"]==before["threadId"] and after["status"]=="review"
        assert after["turns"]==2 and after["startedAt"]==stopped["startedAt"]
        assert after["finishedAt"] >= stopped["finishedAt"] and after["durationMs"] >= stopped["durationMs"]
        detail=m.call("relay_board_changes", {"selected": held})["selected"]
        assert all(detail[field]==after[field] for field in ("turns", "startedAt", "finishedAt", "durationMs"))
        m.control(held,"accept");notice(other);m.control(other,"accept")
        print("PASS write queue, concurrent reader, authenticated conversation, exclusive handoff")
        native=m.dispatch("native","NATIVE")["id"];notice(native)
        snap=m.inspect(native)
        assert "requestApproval" in snap["result"]["summary"] and "needs host" in snap["result"]["evidence"]
        m.control(native,"ask_user","请选择输入。"); assert m.inspect(native)["status"]=="waiting_user"
        m.control(native,"resume","用户已补齐输入");until(lambda:m.inspect(native)["status"]=="review")
        m.control(native,"accept");print("PASS native input handoff and user response")
        (TEMP/"offline").touch()
        block=m.dispatch("offline","BLOCK")["id"]
        until(lambda: m.inspect(block)["delivery"]=="retry")
        saved=m.inspect(block);assert saved["status"]=="blocked"
        (TEMP/"offline").unlink();notice(block);until(lambda:m.inspect(block)["delivery"]=="sent")
        m.control(block,"resume","新线索");until(lambda:m.inspect(block)["status"]=="review")
        m.control(block,"accept")
        print("PASS durable outbox retries with no agent polling")
        recovery_cases = [
            ("clean", terra, "ultra", default_write),
            ("crash", astra, "max", full_access),
            ("legacy-astra-ultra", astra62, "max", default_write),
        ]
        for how, model, effort, access in recovery_cases:
            goal = "HOLD crash TELEMETRY_LARGE STREAM_RECOVERY" if how == "crash" else "HOLD " + how
            args = dict(requestKey=how, title=how, goal=goal, graphId="recovery",
                        model=model, effort=effort, permission=access[0])
            t=m.scoped("relay_dispatch",args)["id"];until(lambda: m.inspect(t)["command"])
            thread=m.inspect(t)["threadId"];n=len(messages())
            if how == "crash":
                def cold_diff():
                    with sqlite3.connect(TEMP / "state" / "tasks.sqlite") as db:
                        row = db.execute("SELECT diff FROM task_diffs WHERE id=?", (t,)).fetchone()
                        return row if row and len(row[0]) > 131072 and row[0].endswith('-old\n') else None
                streamed_diff, = until(cold_diff)
                with sqlite3.connect(TEMP / "state" / "tasks.sqlite") as db:
                    hot, = db.execute("SELECT body FROM tasks WHERE id=?", (t,)).fetchone()
                live = json.loads(hot)
                assert len(hot.encode()) < 4096 and 'diff' not in live and len(streamed_diff) > 131072
                assert not live['diffTruncated'] and live['changedFiles'] and live['diffReplyKey']
                assert live["birth"] and not process_exited(live["pid"])
                worker.kill(); worker.wait(timeout=10)
                assert not process_exited(live["pid"])
            else:
                worker.terminate(); worker.wait(timeout=10)
                with sqlite3.connect(TEMP / "state" / "tasks.sqlite") as db:
                    legacy = json.loads(db.execute("SELECT body FROM tasks WHERE id=?", (t,)).fetchone()[0])
                    if how == "clean":
                        for field in (*access_fields, "initialSandbox", "initialApprovalPolicy"):
                            legacy.pop(field)
                    else:
                        legacy["effort"] = "ultra"
                    db.execute("UPDATE tasks SET body=? WHERE id=?", (json.dumps(legacy), t))
            worker=start_worker();notice(t,n)
            if how == "crash":
                until(lambda: process_exited(live["pid"]))
                preview = m.scoped('relay_inspect', dict(id=t,include=['diff']))
                assert preview['diffPreviewOnly'] and preview['diffReplyKey'] == live['diffReplyKey']
                tail = m.scoped('relay_inspect', dict(id=t, replyKey=preview['diffReplyKey'], replyOffset=131072))
                assert tail['text'] == streamed_diff[131072:] and tail['nextOffset'] is None
                view = m.scoped('relay_inspect', dict(id=t, include=['full']))
                assert view['diff'] == streamed_diff and view['changedFiles'] == live['changedFiles'] and not view['diffTruncated']
                assert cold_diff() == (streamed_diff,)
                with sqlite3.connect(TEMP / "state" / "tasks.sqlite") as db:
                    merged, = db.execute("SELECT body FROM tasks WHERE id=?", (t,)).fetchone()
                assert 'diff' not in json.loads(merged)
                print("PASS SIGKILL and recovery preserve the streamed diff outside the task body")
            held_view = m.inspect(t)
            assert held_view['status'] == 'blocked' and held_view['reconciliation']['turnId'] == held_view['turnId']
            assert held_view['threadId'] == thread and held_view['turns'] == 1
            history = TEMP / (thread + '.history')
            assert len(json.loads(history.read_text())) == 1
            m.control(t, 'resume', '已确认停写，只检查剩余结果', resumeIntent='followup', expectedNotice=held_view['noticeId'])
            until(lambda: m.inspect(t)['status']=='review')
            assert len(json.loads(history.read_text())) == 2
            recovered, _ = check_profile(m, t, model, effort, "standard", "thread/resume")
            assert recovered==thread and m.scoped("relay_dispatch",args)["id"]==t
            assert check_access(m, t, access, "thread/resume") == thread
            m.control(t,"accept")
        print("PASS same-thread restart recovery with Terra ultra, Astra max, full access and legacy Astra effort cap")
        won=m.dispatch("finished-before-checkpoint","HOLD checkpoint")["id"]
        until(lambda:m.inspect(won)["command"]); original=m.inspect(won)
        worker.kill();worker.wait()
        h=TEMP/(original["threadId"]+".history")
        turns=json.loads(h.read_text()); turns[-1]["status"]="completed"
        turns[-1]["items"].append({"type":"agentMessage","text":json.dumps(
            {"outcome":"done","summary":"completed before crash","evidence":"original","next":""})})
        h.write_text(json.dumps(turns));worker=start_worker();notice(won)
        recovered=m.inspect(won)
        assert recovered["result"]["summary"]=="completed before crash" and len(json.loads(h.read_text()))==len(turns)
        assert recovered["turns"]==original["turns"]==1 and recovered["startedAt"]==original["startedAt"]
        m.control(won,"accept");print("PASS recovered already-completed turn without replaying its commands")
        (TEMP/"offline").touch(); retry=m.dispatch("surviving-outbox","BLOCK wait")["id"]
        until(lambda:m.inspect(retry)["delivery"]=="retry");event=m.inspect(retry)["noticeId"]
        worker.terminate();worker.wait(timeout=10);(TEMP/"offline").unlink()
        worker=start_worker();notice(retry)
        assert m.inspect(retry)["noticeId"]==event
        m.control(retry,"cancel")
        print("PASS original event survives full restart and forged context rejected")
        total = 7 + len(recovery_cases) + routed_tasks + permission_tasks
        assert m.call("relay_board",{})["total"] == total
        assert m.scoped("relay_inspect",{})["total"] == total
        assert m.scoped("relay_inspect",{},str(uuid.uuid4()))["total"]==0
        print("PASS Antigravity can recover its own task list without asking for IDs")
        check_parallel_writes(m)
        merge = check_dag(m)
        waiting = check_unavailable_upstreams(m)
        check_board_filters(m)
        check_cascade_cancel(m)
        history_task, commands = check_command_history(m)
        check_templates(m)
        worker.terminate(); worker.wait(timeout=10)
        with sqlite3.connect(TEMP / 'state' / 'tasks.sqlite') as db:
            legacy = json.loads(db.execute('SELECT body FROM tasks WHERE id=?', (held,)).fetchone()[0])
            legacy['command'] = legacy['commands'][-1]
            for field in ('graphId', 'graphTitle', 'nodeLabel', 'dependsOn', 'commands', 'turns', 'startedAt', 'finishedAt', 'durationMs'):
                legacy.pop(field)
            db.execute('UPDATE tasks SET body=? WHERE id=?', (json.dumps(legacy), held))
            db.execute('ALTER TABLE discussion_messages DROP COLUMN actor')
            legacy_discussion = json.loads(db.execute('SELECT body FROM tasks WHERE request_key=?', ('discussion',)).fetchone()[0])['id']
        worker = start_worker()
        restored = m.call('relay_board_changes', {'limit': 1, 'selected': merge})
        assert len(restored['selected']['upstreams']) == 2 and restored['selected']['graphTitle'] == '科研结果复核'
        child = m.inspect(waiting)
        assert child['threadId'] is None and child['waitInfo']['kind'] == 'upstream_cancelled'
        original = m.dispatch('one','HOLD')
        assert original['id'] == held and original['graphId'] is None and original['dependsOn'] == []
        legacy = m.inspect(held)
        assert legacy['commands'] == [legacy['command']]
        assert all(legacy[field] is None for field in ('turns', 'startedAt', 'finishedAt', 'durationMs'))
        restored_history = m.inspect(history_task)
        assert restored_history['commands'] == commands and restored_history['command'] == commands[-1]
        assert [msg['actor'] for msg in m.inspect(legacy_discussion)['discussion']] == ['main', 'astra', 'main', 'astra', 'main']
        print('PASS graph, blocked dependency, legacy task records and SQLite actor migration on restart')
        check_delegation(m)
        check_discussion_history(m)
        check_execution_prompt(m)
        check_native_goal(m)
        check_review_prompt(m)
        check_remote(m)
        check_target_coordination(m)
        worker.terminate(); worker.wait(timeout=10)
        ENV.update(CODEX_RELAY_MAX_CONCURRENT='2', CODEX_RELAY_NOTICE_MAX_ATTEMPTS='2')
        worker = start_worker()
        check_concurrency(m)
        check_outbox(m)
        check_grouped_outbox(m)
        worker.terminate(); worker.wait(timeout=10)
        ENV.update(CODEX_RELAY_MAX_CONCURRENT='4')
        worker = start_worker()
        check_worktree_parallel_merge(m)
        check_worktree_conflict_and_cancel(m)
        worker = check_worktree_recovery(m, worker)
        worker.terminate(); worker.wait(timeout=10)
        ENV.update(CODEX_RELAY_MAX_CONCURRENT='1', CODEX_RELAY_TURN_IDLE_MS='1500')
        worker = start_worker()
        check_stall(m)
        check_watchdogs(m)
        check_telemetry(m)
        check_adopt(m)
    finally:
        m.close();worker.terminate();worker.wait(timeout=12)
    check_notice_handoff()
    check_conversation_adopt()
    check_resume_reconciliation()
    check_reply_routes()
    check_legacy_reply_route_upgrade()

if __name__=="__main__":check()
