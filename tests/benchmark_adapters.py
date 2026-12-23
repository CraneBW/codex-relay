#!/usr/bin/env python3
"""Exercise shared config, the legacy inbox and removable-media adapters on disposable files."""

import fcntl
import io
import json
import os
import subprocess as sp
import sys
import tempfile
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from benchmark_gemini import NODE, PY, REPO, command, env, fail, load, poll
from benchmark_media_fixture import media_server


def registry(home, stage):
    root = home / ".gemini/config"
    root.mkdir(parents=True)
    folder = home / ".config/gemini-desktop"
    folder.mkdir(parents=True)
    local = folder / "mcp_config.json"
    shared = root / local.name
    policy = folder / "sandbox.json"
    local.write_text('{"mcpServers":{"tool":{"command":"local"}}}')
    shared.write_text('{"mcpServers":{"tool":{"command":"shared"}, "unchanged":{}},"metadata":7}')
    policy.write_text('{"useAntigravityMcp":false,"commandSandbox":true,"restrictFileTools":true}')
    config = load(stage / "arch/config.py")
    mcp = load(stage / "arch/relay_mcp.py")

    def change():
        return config.configure(home, folder, stage / "arch")

    prev = shared.read_bytes()
    fail(change)
    assert shared.read_bytes() == prev
    local.write_text('{"mcpServers":{"tool":{"command":"shared"}}}')
    save = config.atomic

    def fail_write(path, text):
        if path == policy:
            raise ValueError("policy fixture")
        return save(path, text)

    with patch.object(config, "atomic", fail_write):
        fail(change)
    assert shared.read_bytes() == prev
    before = local.read_bytes()
    backup = change()
    assert backup.is_dir() and (backup / "shared-mcp.json").read_bytes() == prev
    assert local.read_bytes() == before
    assert json.loads(policy.read_bytes()) == dict(
        commandSandbox=True, restrictFileTools=True, useAntigravityMcp=True
    )
    data = json.loads(shared.read_bytes())
    assert list(data["mcpServers"]) == ["tool", "unchanged", "relay-gemini"] and data["metadata"] == 7
    assert data["mcpServers"]["relay-gemini"]["args"][-1] == "--shared"
    assert change() is None
    assert mcp.handle(dict(method="tools/list"), False)["tools"] == []
    assert [t["name"] for t in mcp.handle(dict(method="tools/list"), True)["tools"]] == [
        "relay_gemini",
        "arch_media",
    ]
    for tool in ["relay_gemini", "arch_media"]:
        assert mcp.handle(dict(method="tools/call", params=dict(name=tool)), False)["isError"]
    selected = home / "selected"
    selected.mkdir()
    mcp.FOLDERS.parent.mkdir(parents=True)
    mcp.FOLDERS.write_text(json.dumps(dict(accounts={"a": dict(mounted=[str(selected)])})))
    assert mcp.project(str(selected)) == selected
    fail(lambda: mcp.project(str(root)))
    return mcp


def offline(home, stage):
    bridge = load(stage / "bridge/bridge.py")
    endpoint = load(stage / "bridge/mac-relay.py")
    write = endpoint.mac_write
    root = bridge.PROJECTS[bridge.OFFLINE]
    root.mkdir(parents=True)
    (root / bridge.PROFILE["marker"]).write_text("offline")
    key = "rm-" + uuid.uuid4().hex
    seen = []
    launched = []
    service = {"active": True}

    def launcher(args, **opts):
        if args[0] == "systemd-run":
            launched.append(args[-1])
            return sp.CompletedProcess(args, 0, stdout="", stderr="")
        assert args[0] == "systemctl"
        return sp.CompletedProcess(args, 0, stdout="active" if service["active"] else "inactive")

    def call(action, name, data=None):
        if action == "status":
            return bridge.arch_status(name)
        assert action == "submit"
        with patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(json.dumps(data).encode()))):
            return bridge.arch_submit(name)

    answer = "交付📦" * 8300 + "全量结束"

    def codex(cwd, job, req):
        assert cwd == root
        seen.append(req)
        text = "BLOCKED input needed" if len(seen) == 1 else answer
        (job / "summary.txt").write_text(text)
        return (0, str(uuid.uuid4()), text[:12001])

    def invoke(action, **kwargs):
        return endpoint.handle(dict(action=action, key=key, **kwargs))

    with (
        patch.object(bridge.subprocess, "run", launcher),
        patch.object(bridge, "start_codex", codex),
        patch.object(write, "call", call),
        patch.object(endpoint.relay, "lookup", return_value={}),
    ):
        goal = "派" * 23998 + "📦"
        maximum = "据" * 9998 + "📦"
        opts = dict(mode="write", project=bridge.OFFLINE, text=goal)
        fail(lambda: invoke("dispatch", **dict(opts, text=goal + "。")))
        job = invoke("dispatch", **opts)
        assert job["status"] == "queued" and invoke("dispatch", **opts) == job
        fail(lambda: invoke("dispatch", **dict(opts, text="other")))
        fail(lambda: invoke("dispatch", **dict(opts, mode="read")))
        assert launched == [job["archJob"]]
        lock = bridge.ARCH_JOBS / (bridge.OFFLINE + ".lock")
        path = bridge.ARCH_JOBS / job["archJob"] / "result.json"
        with ThreadPoolExecutor(1) as executor:
            with lock.open("a") as f:
                fcntl.flock(f, fcntl.LOCK_EX)
                thread = executor.submit(bridge.worker, job["archJob"])
                poll(lambda: bridge.read_json(path).get("waiting_for_project_at"))
                service["active"] = False
                assert invoke("watch")["status"] == "queued" and not seen
                service["active"] = True
            thread.result(timeout=5)
        bridge.worker(job["archJob"])
        assert len(seen) == 1 and seen[0]["prompt"] == goal
        blocked = invoke("watch")
        event = blocked["noticeId"]
        assert blocked["status"] == "blocked"
        fail(lambda: invoke("accept", notice=event, text="cannot accept a block"))
        assert (
            bridge.accept_dispatch(
                "ack-invalid",
                dict(
                    project=bridge.OFFLINE,
                    target=job["archJob"],
                    finished_at=bridge.read_json(path)["finished_at"],
                    evidence="no",
                ),
            )["status"]
            == "rejected"
        )
        assert invoke("ask_user", notice=event, text="Which fixture?")["status"] == "waiting_user"
        fail(lambda: invoke("followup", notice=str(uuid.uuid4()), text="stale"))
        fail(lambda: invoke("followup", notice=event, text=maximum + "。"))
        next_job = invoke("followup", notice=event, text=maximum)
        assert next_job["round"] == 2 and len(launched) == 2
        bridge.worker(next_job["archJob"])
        review = invoke("watch")
        assert review["status"] == "review" and review["noticeId"] != event and review["id"] == job["id"]
        assert review["readPages"][0]["offset"] == 0 and len(review["result"]["summary"]) <= 601
        offset = 0
        result = ""
        chunks = 0
        while offset is not None:
            page = invoke("read", replyKey=review["noticeId"], offset=offset)
            result += page["text"]
            offset = page["nextOffset"]
            chunks += 1
        assert result == answer and chunks == 3
        fail(lambda: invoke("read", replyKey=event, offset=0))
        fail(lambda: invoke("accept", notice=event, text="stale"))
        assert seen[-1]["prompt"] == maximum
        fail(lambda: invoke("accept", notice=review["noticeId"], text=maximum + "。"))
        assert invoke("accept", notice=review["noticeId"], text=maximum)["status"] == "done"
        assert invoke("watch")["status"] == "done"
        assert len(seen) == 2
        key = "rm-" + uuid.uuid4().hex
        orphan = invoke("dispatch", **opts)
        service["active"] = False
        held = invoke("watch")
        assert held["status"] == "blocked" and held["reconciliation"]["interrupted"]
        bridge.worker(orphan["archJob"])
        assert len(seen) == 2
        args, shell = bridge.codex_environment(root, "read")
        assert (
            not shell
            and (json.dumps(str(root)) + '="read"') in " ".join(args)
            and "permissions.gemini_bridge.network.enabled=false" in args
        )
    return dict(effects=len(seen), rounds=2, pages=chunks, preStartLoss=held["status"], staleRejected=True)


def manual(home, stage):
    """Run the manual CLI and both halves of the folder bridge without a network."""
    bridge = load(stage / "bridge/bridge.py")
    tasks = stage / "mac/Tasks"
    bridge.MAC_TASKS = tasks
    for folder in ("inbox", "results"):
        (tasks / folder).mkdir()

    def cli(*args):
        return command(*PY, tasks / "relay.py", *args, cwd=tasks, env=env(home))

    job = "manual-" + uuid.uuid4().hex
    text = "离线证据📦" * 5500

    def remote(action, name, raw=None):
        assert action == "submit"
        with patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(raw))):
            return bridge.arch_submit(name)

    def run(args, **kwargs):
        assert args[0] in ("systemctl", "systemd-run")
        return sp.CompletedProcess(args, 0, stdout="active", stderr="")

    def scan():
        for request in (tasks / "inbox").glob("*.json"):
            os.utime(request, (1, 1))
        with patch.object(bridge, "request_arch", remote), patch.object(bridge.subprocess, "run", run):
            bridge.scan_mac()

    fail(lambda: cli("dispatch", job, "no explicit mode"))
    body = "中" * 23998 + "📦"
    fail(lambda: cli("dispatch", job, "--read", body + "!"))
    with ThreadPoolExecutor(4) as pool:
        first = list(pool.map(lambda _: cli("dispatch", job, "--read", body), range(4)))
    assert all(o["status"] == "submitted" for o in first)
    fail(lambda: cli("dispatch", job, "--write", "fixture"))
    scan()
    assert cli("status", job)["mode"] == "read"
    original = bridge.ARCH_JOBS / job
    assert bridge.read_json(original / "request.json")["prompt"] == body
    (original / "summary.txt").write_text(text)
    record = bridge.read_json(original / "result.json")
    record.update(
        status="completed",
        codex_exit_code=0,
        summary=text[:12000],
        summary_truncated=True,
        finished_at=bridge.now(),
    )
    bridge.atomic_json(original / "result.json", record)
    scan()
    head = cli("wait", job, "--wait", "0")
    assert "nextOffset" in head["next"]
    offset, answer, pages = 0, "", 0
    while offset is not None:
        args = ["read", job, "--offset", str(offset)]
        assert cli(*args)["status"] == "submitted"
        scan()
        packet = cli(*args)
        assert packet["status"] == "completed" and packet["offset"] == offset and packet["target"] == job
        answer += packet["text"]
        offset = packet["nextOffset"]
        pages += 1
    assert answer == text and pages == 3
    stale = dict(project=bridge.OFFLINE, action="read", target=job, finished_at="wrong", offset=0)
    assert bridge.answer_page("old", stale)["status"] == "rejected"
    assert bridge.read_json(original / "result.json") == record
    return dict(pages=pages, readOnly=True, exact=True, concurrentRetries=4)


def media(home, stage, mcp):
    selected = home / "selected"
    agent = load(stage / "mac/sd_agent.py")
    client = load(stage / "mac/Tasks/arch_sd.py")
    script = media_server(home / "mounts", stage)
    server = mcp.arch_media
    server.SERVER = script

    def run(action, **kwargs):
        args = dict(action=action, cwd=str(selected))
        if action != "drives":
            args.update(drive="CARD")
        return server.run(dict(args, **kwargs), mcp.project)

    ident = run("drives")["drives"][0]["mountId"]
    assert run("read", path="note.txt")["text"] == "verified"
    assert run("ls")["nextOffset"] == 60 and len(run("ls", offset=60)["items"]) == 11
    assert run("get", path="note.txt", local="target")["bytes"] == 8
    assert (selected / "target").read_text() == "verified"
    fail(lambda: run("read", path="../note.txt"))
    fail(lambda: run("read", path="ptr/CARD/note.txt"))
    fail(lambda: run("get", path="note.txt", local="../target"))
    fail(lambda: run("mkdir", path="sub", mountId=ident + "1"))
    writes = 0
    if sys.platform == "linux":
        run("mkdir", path="new", mountId=ident)
        file = dict(path="new/test", mountId=ident)
        doc = "试验数据📦"
        first = run("put", **file, text=doc)
        assert run("read", path=file["path"])["text"] == doc
        fail(lambda: run("put", **file, text="duplicate"))
        fail(lambda: run("put", **file, text="stale", replace="dead"))
        assert run("stat", path=file["path"])["version"] == first["version"]
        run("put", **file, local="target", replace=first["version"])
        assert run("read", path=file["path"])["text"] == "verified"
        writes = 2
    for folder in [agent.base / "wake-state", client.ROOT / "in", client.ROOT / "out"]:
        folder.mkdir(parents=True)
    agent.ssh = [*PY, "-I", str(script)]

    def queue(q, **kwargs):
        with ThreadPoolExecutor(1) as executor:
            job = executor.submit(client.send, dict(q), **kwargs)
            request = poll(lambda: next((agent.root / "in").glob("*.json"), None))
            agent.process(request)
            return job.result(timeout=4)

    assert queue(dict(action="drives"))[0]["mountId"] == ident
    dest = home / "mac-transfer"
    data = dict(drive="CARD", path="note.txt")
    assert queue(dict(data, action="get"), dest=dest)["bytes"] == 8 and dest.read_text() == "verified"
    if sys.platform == "linux":
        data.update(path="mac.txt", mountId=ident)
        queue(dict(data, action="put"), source=io.BytesIO(b"mac candidate"))
        assert run("read", path="mac.txt")["text"] == "mac candidate"
        writes += 1
    assert not list(agent.root.glob("*.up")) and not list(agent.root.glob("*.down"))
    return dict(read=True, queue=True, writes=writes, staleMountRejected=True)


def main():
    with tempfile.TemporaryDirectory(prefix="relay-adapter-", dir="/tmp") as d:
        home = Path(d).resolve()
        stage = home / "stage"
        with (
            patch.dict(os.environ, env(home), clear=True),
            patch.object(sys, "path", [str(stage / "arch"), str(stage / "bridge"), *sys.path]),
        ):
            command(NODE, REPO / "integrations/gemini/stage.mjs", stage)
            command(*PY, stage / "upgrade.py")
            old = home / "legacy.py"
            old.write_text(
                'PROJECTS={"meeting-1234":HOME/"verification","offline":HOME/"projects/relay-offline"}'
            )
            for role in ("arch", "mac"):
                meta = command(
                    *PY,
                    stage / "upgrade.py",
                    "--prepare",
                    home / role,
                    "--role",
                    role,
                    "--previous-bridge",
                    old,
                )
                assert meta["legacyVerification"] and not meta["installed"]
                web = home / role / ".local/share/relay-gemini-web"
                assert (web / "README.md").read_bytes() == (REPO / "docs/gemini-web.md").read_bytes()
            folder = home / "mac/Library/Application Support/GeminiArchBridge"
            guides = [
                home / "mac/manual/Relay.skill",
                folder / "Relay.html",
                folder / "workspace.md",
                folder / "Tasks/receipts.md",
                folder / "Tasks/manual.md",
            ]
            for guide in guides:
                body = guide.read_text()
                assert "__OFFLINE_ALIAS__" not in body and "offline" in body
            for name in ["README.md", "GEMINI.md"]:
                assert (home / "arch/.local/share/relay-gemini-wake" / name).read_bytes() == (
                    stage / "arch" / name
                ).read_bytes()
            mcp = registry(home, stage)
            print(
                json.dumps(
                    dict(
                        registry=True,
                        roles=2,
                        offline=offline(home, stage),
                        manual=manual(home, stage),
                        media=media(home, stage, mcp),
                    )
                )
            )


if __name__ == "__main__":
    main()
