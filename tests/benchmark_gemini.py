#!/usr/bin/env python3
"""Real Relay worker, Gemini adapters and inboxes. No GUI, model calls only with --native.

Default uses local IPC. --ssh HOST --peer CHECKOUT starts an ephemeral peer over
SSH. Only the OS transport is remote; all task and binding stores are private.
"""

import argparse
import hashlib
import importlib.util
import io
import json
import os
import re
import select
import shlex
import shutil
import sqlite3
import statistics
import subprocess as sp
import sys
import tempfile
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from benchmark_media_fixture import media_server

REPO = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")
PY = [sys.executable, "-B"]
os.umask(0o077)


def poll(get, ok=bool, timeout=18):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        result = get()
        if ok(result):
            return result
        time.sleep(0.06)
    raise TimeoutError("Fixture condition timed out")


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def command(*args, **kwargs):
    p = sp.run(args, stdout=sp.PIPE, stderr=sp.PIPE, text=True, timeout=30, **kwargs)
    if p.returncode:
        raise RuntimeError(p.stderr[:600] or p.stdout[:600])
    return json.loads(p.stdout)


def fail(fn):
    try:
        fn()
    except (ValueError, RuntimeError):
        return
    raise AssertionError("Unexpectedly accepted invalid operation")


def env(home):
    return dict(
        HOME=str(home),
        PATH=os.environ["PATH"],
        LANG="en_US.UTF-8" if sys.platform == "darwin" else "C.UTF-8",
        CODEX_HOME=str(home / ".codex"),
        CODEX_RELAY_TARGET_DATA=str(home / "targets"),
        RELAY_FIXTURE=str(home / "fixture"),
        CODEX_RELAY_CODEX=str(REPO / "tests/fake_codex.py"),
        CODEX_RELAY_AGENTAPI="/usr/bin/false",
        CODEX_RELAY_RETENTION_DAYS="0",
        PYTHONDONTWRITEBYTECODE="1",
        GIT_CONFIG_NOSYSTEM="1",
    )


@contextmanager
def sandbox(native=False):
    with tempfile.TemporaryDirectory(prefix="relay-gemini-", dir="/tmp") as d:
        home = Path(d).resolve()
        for folder in [
            ".codex",
            "fixture",
            "RelayDemo",
            "已选 项目",
            ".local/bin",
            ".local/share/gemini-desktop",
        ]:
            (home / folder).mkdir(parents=True, exist_ok=True)
        local = env(home)
        if native:
            cli = shutil.which("codex")
            if not cli:
                raise RuntimeError("Native run requires the signed-in Codex CLI")
            local.update(
                CODEX_HOME=os.environ.get("CODEX_HOME", str(Path.home() / ".codex")), CODEX_RELAY_CODEX=cli
            )
            del local["RELAY_FIXTURE"]
            token = uuid.uuid4().hex
            for project in ("RelayDemo", "已选 项目"):
                (home / project / "verify.txt").write_text(token + "\n")
        stage = home / "stage"
        command(NODE, REPO / "integrations/gemini/stage.mjs", stage, env=local)
        command(*PY, stage / "upgrade.py", env=local)
        run = home / ".local/bin/relay"
        run.write_text(
            "#!/bin/sh\nexec "
            + shlex.join([NODE, "--no-warnings", str(REPO / "scripts/relay.mjs")])
            + ' "$@"\n'
        )
        run.chmod(0o700)
        data = home / ".local/state/codex-relay-cli"
        digest = hashlib.sha256(str(data).encode()).hexdigest()[:12]
        endpoint = Path("/tmp") / f"codex-relay-cli-{os.getuid()}-{digest}"
        assert not endpoint.exists()
        with (home / "owner.log").open("w") as log:
            worker = sp.Popen(
                [run, "--worker"], env=local, cwd=home, stdout=log, stderr=log, stdin=sp.DEVNULL
            )
            try:

                def ready():
                    if worker.poll() is not None:
                        raise RuntimeError((home / "owner.log").read_text()[-400:])
                    return (endpoint / "events.sock").is_socket()

                poll(ready)
                status = command(run, "health", "--json", env=local, cwd=home)
                assert status["buildId"] == json.loads((stage / "manifest.json").read_bytes())["buildId"]
                yield home
            finally:
                if worker.poll() is None:
                    worker.terminate()
                worker.wait(timeout=25)
                if endpoint.is_dir() and not endpoint.is_symlink():
                    shutil.rmtree(endpoint)


def sshargs(peer):
    return [
        "/usr/bin/ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectTimeout=6",
        "-o",
        "ServerAliveInterval=5",
        peer,
    ]


@contextmanager
def remote(host, checkout, native=False):
    if not re.fullmatch("[A-Za-z0-9_-][A-Za-z0-9_.-]*", host) or not re.fullmatch(
        "/tmp/relay-[A-Za-z0-9_/-]+", checkout
    ):
        raise ValueError("Use a configured SSH hostname and a private /tmp/relay-... checkout")
    start = shlex.join(
        ["python3", "-B", checkout + "/tests/benchmark_gemini.py", "--serve"]
        + (["--native"] if native else [])
    )
    with sp.Popen(sshargs(host) + [start], stdin=sp.PIPE, stdout=sp.PIPE, text=True) as proc:
        try:
            if not select.select([proc.stdout], [], [], 40)[0]:
                raise TimeoutError("Remote fixture failed to start")
            info = json.loads(proc.stdout.readline())
            root = info["home"]
            assert re.fullmatch("/tmp/relay-gemini-[a-z0-9_-]+", root)
            assert info["build"] == json.loads((REPO / "dist/runtime-manifest.json").read_bytes())["buildId"]
            if native:
                assert re.fullmatch("[a-f0-9]{32}", info["expected"])
            yield (
                sshargs(host)
                + [shlex.join(["env", "HOME=" + root, "python3", "-B", root + "/stage/bridge/mac-relay.py"])],
                info.get("expected"),
                sshargs(host) + [shlex.join(["python3", "-I", "-B", root + "/mounts/server.py"])]
                if info.get("mediaFixture")
                else None,
            )
        finally:
            proc.stdin.close()
            if proc.wait(timeout=35):
                raise RuntimeError("Remote fixture did not close cleanly")


def read_pages(receipt, invoke):
    types = []
    chunks = 0
    for request in receipt["readPages"]:
        key, offset = request.get("filesKey") or request.get("replyKey"), 0
        paths = []
        text = ""
        while offset is not None:
            out = invoke(dict(request, offset=offset))
            assert out["id"] == receipt["id"]
            paths.extend(item["path"] for item in out.get("changedFiles", []))
            text += out.get("text", "")
            assert out["nextOffset"] is None or out["nextOffset"] > offset
            offset = out["nextOffset"]
            chunks += 1
        if request["action"] == "files":
            assert paths == ["scope/数据%04d.txt" % n for n in range(537)]
            types.append("files")
        elif key.startswith("diff:"):
            assert "scope/数据0536.txt" in text
            types.append("diff")
        else:
            assert "原文尾" in text and "核对完成" in text
            types.append("reply")
    assert sorted(types) == ["diff", "files", "reply"], types
    return chunks


NEED_INPUT = (
    "Integration check. Your objective is to report the exact single line of one file in this "
    "working directory, but the required filename is deliberately withheld for this turn. "
    "Do not guess, list, read or write anything. Return outcome blocked and ask for the filename. "
    "Only on a later turn when the host supplies that name, read that file and report its exact contents."
)
SUPPLY_INPUT = "The required filename is verify.txt. Read that file only and return its exact line as summary, outcome done. Do not modify anything."


def await_state(get, status, native):
    def ready(job):
        if job.get("status") == status:
            return True
        if job.get("status") in ("review", "blocked", "done", "cancelled", "failed"):
            raise AssertionError((status, job["status"], str(job.get("result"))[:320]))
        if native:
            time.sleep(0.85)
        return False

    return poll(get, ready, timeout=240 if native else 18)


def arch_mcp(home, native=False):
    base = home / "stage/arch"
    root = home / "已选 项目"
    with patch.dict(os.environ, env(home), clear=True), patch.object(sys, "path", [str(base), *sys.path]):
        m = load(base / "relay_mcp.py")
        notify = load(base / "notify.py")
        key = "gw-" + str(uuid.uuid4())
        m.FOLDERS.write_text(json.dumps({"accounts": {"fixture": {"mounted": [str(root)]}}}))
        assert not m.in_gemini()
        tools = {"method": "tools/list"}
        assert m.handle(tools, False) == {"tools": []}
        public = m.handle(tools, True)["tools"]
        assert [tool["name"] for tool in public] == ["relay_gemini", "arch_media"]
        assert "persistent" in public[0]["inputSchema"]["properties"]["effort"]["enum"]

        def request(**args):
            packet = {
                "method": "tools/call",
                "params": {"name": "relay_gemini", "arguments": {"key": key, **args}},
            }
            out = m.handle(packet, True)
            if out.get("isError"):
                raise ValueError(out["content"][0]["text"])
            return json.loads(out["content"][0]["text"])

        submit = dict(
            action="dispatch",
            cwd=str(root),
            mode="read" if native else "write",
            effort="persistent",
            text=NEED_INPUT if native else "BLOCK test",
        )
        fail(lambda: request(**submit))
        fail(lambda: request(**dict(submit, cwd=str(home / "fixture"))))
        marker = root / ("." + key + "." + submit["mode"])
        marker.mkdir()
        job = request(**submit)
        assert not marker.exists()
        assert request(**submit)["id"] == job["id"]
        fail(lambda: request(**dict(submit, text="another")))
        fail(lambda: request(**dict(submit, mode="write" if native else "read")))
        fail(lambda: request(**dict(submit, effort="xhigh")))
        first = await_state(lambda: request(action="watch"), "blocked", native)
        assert first["model"] == "gpt-6.3-astra" and first["effort"] == "persistent"
        if not native:
            other = command(home / ".local/bin/relay", "dispatch", "--client", "editor", "--session", "identity",
                            "--key", key, "--wait", "--json", "QUICK", env=env(home), cwd=root)
            assert other["id"] != first["id"] and other["status"] == "review"
            assert request(action="watch")["id"] == first["id"]

        def events():
            return command(*PY, base / "notify.py", "--status", env=env(home))

        assert [e["event"] for e in events()] == [first["noticeId"]]
        assert command(*PY, base / "notify.py", "--check", env=env(home))["pending"] == 1
        assert not (notify.CONFIG / "userscripts" / "relay-wake.js").exists()
        fail(lambda: request(action="accept", text="bad", notice=first["noticeId"]))
        wait = request(action="ask_user", text="Choose a fixture", notice=first["noticeId"])
        assert wait["status"] == "waiting_user" and not events()
        request(
            action="followup",
            notice=first["noticeId"],
            text=SUPPLY_INPUT if native else "QUICK GEMINI_ARCHIVE verify",
        )
        review = await_state(lambda: request(action="watch"), "review", native)
        assert review["id"] == first["id"] and review["threadId"] == first["threadId"]
        assert review["noticeId"] != first["noticeId"]
        fail(lambda: request(action="accept", notice=first["noticeId"], text="expired"))
        if native:
            assert review["model"] == first["model"] and review["effort"] == "persistent"
            assert (root / "verify.txt").read_text().strip() in review["result"]["summary"]
            assert [e["event"] for e in events()] == [review["noticeId"]]
            assert (
                request(
                    action="accept",
                    notice=review["noticeId"],
                    text="Matched the exact line from the independent fixture",
                )["status"]
                == "done"
            )
            assert not events()
            return dict(
                case="arch-mcp-native",
                model=review["model"],
                effort=review["effort"],
                sameThread=True,
                verified=True,
                final="done",
            )
        assert review["changedFilesTotal"] == 537
        fail(lambda: request(action="files", filesKey=str(uuid.uuid4()), offset=0))
        pages = read_pages(review, lambda req: request(**req))
        full = command(
            home / ".local/bin/relay",
            "files",
            first["id"],
            "--key",
            review["filesKey"],
            "--offset",
            "0",
            env=env(home),
            cwd=root,
        )
        assert len(full["changedFiles"]) == 128
        all_files = sp.check_output(
            [home / ".local/bin/relay", "files", first["id"], "--key", review["filesKey"], "--all"],
            cwd=root,
            env=env(home),
            timeout=12,
            text=True,
        ).splitlines()
        assert len(all_files) == 537
        assert (
            request(action="accept", notice=review["noticeId"], text="537 paths, all evidence verified")[
                "status"
            ]
            == "done"
        )
        assert not events()
        assert len(json.loads((home / "fixture" / (first["threadId"] + ".history")).read_text())) == 2
        return {
            "case": "arch-mcp",
            "pages": pages,
            "fileCount": 537,
            "sameThread": True,
            "isolatedTools": True,
            "duplicateDispatch": 0,
            "staleAccepted": 0,
            "final": "done",
        }


def web(home, bridge=None):
    base = home / "stage/web"
    root = home / "已选 项目"
    with patch.dict(os.environ, env(home), clear=True), patch.object(sys, "path", [str(base), *sys.path]):
        w = load(base / "relay_web.py")
        state = home / "web-state"
        if bridge is None:
            backend = w.Terminal(lambda: (root, False))
        else:
            backend = w.Bridge(bridge, "demo", lambda: False, {"name": "offline", "demo": "RelayDemo"})
        session = w.Session(state, "fixture-A", backend)
        forbidden = w.Session(state, "fixture-B", backend)
        key = "rw-" + str(uuid.uuid4())

        def rpc(name, receiver=None, invalid=False, **params):
            rid = str(uuid.uuid4())
            reply = (receiver or session).handle({"v": 1, "id": rid, "action": name, "params": params})
            assert reply["id"] == rid and reply["ok"] != invalid, (name, reply.get("error"))
            return reply.get("result")

        policy = rpc("hello")
        assert not policy["write"]
        assert policy["limits"] == {"dispatch": 24000, "accept": 10000, "followup": 10000, "ask_user": 10000}
        rpc("dispatch", invalid=True, cwd="/", key=key, text="denied")
        rpc("dispatch", invalid=True, key=key, text="denied", mode="write")
        require_channel = {"channel": "team"} if not bridge else {}
        rpc("dispatch", invalid=True, key=key, text="bad", worktree=True)
        if bridge:
            rpc("dispatch", invalid=True, key=key, text="bad", channel="team")
        first = rpc("dispatch", key=key, text="BLOCK / fixture", **require_channel)
        assert rpc("dispatch", key=key, text="BLOCK / fixture", **require_channel)["id"] == first["id"]
        if not bridge:
            assert rpc("messages",key=key)["messages"] == []
            rpc("messages",key=key,receiver=forbidden,invalid=True)
            rpc("dispatch",invalid=True,key=key,text="BLOCK / fixture",channel="other")
        rpc("dispatch", invalid=True, key=key, text="mismatch")
        rpc("watch", receiver=forbidden, key=key, invalid=True)
        assert rpc("pending", receiver=forbidden)["items"] == []

        def pending():
            return poll(lambda: rpc("pending")["items"])[0]

        item = pending()
        assert item["status"] == "blocked"
        old = item["noticeId"]
        rpc("ack", key=key, notice=old, invalid=True, receiver=forbidden)
        assert rpc("ack", key=key, notice=old)["acknowledged"]
        session = w.Session(state, "fixture-A", backend)
        assert not rpc("pending")["items"]
        rpc("followup", key=key, notice=old, text="unread", invalid=True)
        assert rpc("watch", key=key)["status"] == "blocked"
        rpc("followup", key=key, notice=old, text="QUICK verification")
        review = pending()
        assert review["status"] == "review" and review["noticeId"] != old
        rpc("ack", key=key, notice=old, invalid=True)
        rpc("accept", key=key, notice=review["noticeId"], text="unread", invalid=True)
        assert rpc("watch", key=key)["status"] == "review"
        rpc("accept", key=key, notice=old, text="stale", invalid=True)
        assert (
            rpc("accept", key=key, notice=review["noticeId"], text="verified fixture result")["status"]
            == "done"
        )
        assert not rpc("pending")["items"]
        return {
            "case": "web-bridge" if bridge else "web-terminal",
            "isolation": True,
            "ackRecovered": True,
            "final": "done",
        }


def mac(home, transport, link, expected=None):
    native = expected is not None
    base = home / "stage/mac"
    for folder in ("wake-state", "Tasks/auto-inbox", "Tasks/auto-results"):
        (base / folder).mkdir(exist_ok=True)
    scan = load(base / "mac-relay-scan.py")
    scan.SSH = transport
    workspace = home / ".gemini/tasks/users/fixture/c_abcdefgh/workspace"
    workspace.mkdir(parents=True)

    def client(*args):
        return command(*PY, scan.TASKS / "relay_auto.py", *args, cwd=workspace, env=env(home))

    def age():
        for path in scan.IN.glob("*.json"):
            if time.time() - path.stat().st_mtime < 2:
                os.utime(path, (time.time() - 4, time.time() - 4))

    # Substitute the AX delivery sink only. Scanner, queue publication, CLI,
    # remote state and receipt IDs all exercise the actual implementation.
    sent = []

    def wake():
        for event in json.loads((scan.DIR / "pending.json").read_text()):
            key, notice = event["key"], event["noticeId"]
            assert event["status"] in ("blocked", "review") and notice not in sent
            assert (scan.DIR / (key + ".chat")).read_text() == "sidebar.conversation.c_abcdefgh"
            (scan.DIR / (key + "-" + notice + ".sent")).write_text("confirmed")
            sent.append(notice)

    def tick():
        age()
        with patch.object(scan.Path, "home", return_value=home):
            scan.scan(launch=wake)

    def state(key):
        def step():
            tick()
            return client("watch", key)

        return step

    # Atomic same-conversation submission, including simultaneous clients.
    def fill(prefix, units):
        return prefix + "中" * (units - len(prefix) - 2) + "📦"

    initial = NEED_INPUT if native else fill("BLOCK missing evidence ", 24000)
    if not native:
        fail(lambda: client("start", "--project", "demo", "--", initial + "x"))
        assert not list(scan.IN.glob("*.json"))
    launch = [
        *PY,
        scan.TASKS / "relay_auto.py",
        "start",
        "--project",
        "demo",
        "--",
        initial,
    ]
    peers = [sp.Popen(launch, cwd=workspace, env=env(home), stdout=sp.PIPE, text=True) for _ in range(5)]
    keys = {json.loads(p.communicate(timeout=10)[0])["key"] for p in peers}
    assert len(keys) == 1 and len(list(scan.IN.glob("*.json"))) == 1
    key = keys.pop()
    assert json.loads((scan.IN / (key + ".json")).read_text())["text"] == initial
    via_stdin = command(*launch[:-1], "-", input=initial, cwd=workspace, env=env(home))
    assert via_stdin["key"] == key
    calls = []
    exchange = scan.remote

    def drop(req):
        out = exchange(req)
        calls.append(out["id"])
        raise OSError("lost response")

    with patch.object(scan, "remote", side_effect=drop):
        tick()
    first = await_state(state(key), "blocked", native)
    assert "followup" in client("watch", key)["next"]
    assert calls == [first["id"]] and sent == [first["noticeId"]]
    tick()
    assert sent == [first["noticeId"]]
    reply = SUPPLY_INPUT if native else fill("QUICK GEMINI_ARCHIVE now verify ", 10000)
    if not native:
        fail(lambda: client("followup", key, first["noticeId"], reply + "x"))
    client("followup", key, first["noticeId"], reply)
    with patch.object(scan, "remote", side_effect=drop):
        tick()
    review = await_state(state(key), "review", native)
    instructions = client("watch", key)["next"]
    assert "done" in instructions and (native or "nextOffset" in instructions)
    assert calls == [first["id"]] * 2
    assert sent == [first["noticeId"], review["noticeId"]]
    assert first["threadId"] == review["threadId"]
    fail(lambda: client("accept", key, first["noticeId"], "wrong event"))

    def fetch(req):
        args = [
            req["action"],
            key,
            req.get("filesKey") or req.get("replyKey"),
            "--offset",
            str(req["offset"]),
        ]
        submitted = client(*args)
        tick()
        return json.loads((scan.OUT / (submitted["request"] + ".json")).read_text())

    if native:
        assert review["model"] == "gpt-6.2-sol" and expected in review["result"]["summary"]
    pages = 0 if native else read_pages(review, fetch)
    evidence = "independently matched the expected file" if native else fill("checked all 537 files ", 10000)
    if not native:
        fail(lambda: client("accept", key, review["noticeId"], evidence + "x"))
    client(
        "accept",
        key,
        review["noticeId"],
        evidence,
    )
    with patch.object(scan, "remote", side_effect=drop):
        tick()
    done = poll(state(key), lambda r: r.get("status") == "done")
    assert calls == [first["id"]] * 3
    assert done["id"] == first["id"] and len(sent) == 2
    assert not json.loads((scan.DIR / "pending.json").read_text())
    with patch.object(scan, "remote", side_effect=AssertionError("idle transport")):
        tick()
    assert len(sent) == 2
    print(
        json.dumps(
            {
                "case": "mac-inbox-native" if native else "mac-inbox",
                "link": link,
                "pages": pages,
                "fileCount": 1 if native else 537,
                "lostReplies": 3,
                "sameThread": True,
                "wakeEvents": len(sent),
                "idleWake": 0,
                "duplicateTask": 0,
                "final": "done",
            }
        ),
        flush=True,
    )
    if native:
        return
    # Capture SSH environment before web() switches the local fixture's HOME.
    original = os.environ.copy()

    def adapter(req):
        return command(*transport, input=json.dumps(req), env=original)

    print(json.dumps(dict(web(home, adapter), link=link)), flush=True)

    # Only the test HOME holds the paused CLI jobs. They are stopped at teardown.
    running = []
    for i in range(8):
        current = client("start", "--project", "demo", "--", "HOLD fixture " + str(i))
        running.append(current["key"])
    tick()
    snapshot = poll(
        lambda: scan.updates(running), lambda batch: all(e.get("status") == "running" for e in batch)
    )
    assert len({i["id"] for i in snapshot}) == 8
    tick()
    paths = [scan.OUT / (k + ".json") for k in running]
    before = [p.stat().st_mtime_ns for p in paths]
    with patch.object(scan, "remote", wraps=scan.remote) as network:
        tick()
        assert network.call_count == 1 and network.call_args.args[0]["action"] == "watch_many"
    assert [p.stat().st_mtime_ns for p in paths] == before and len(sent) == 2
    incoming = scan.updates(running + ["rm-" + uuid.uuid4().hex])
    assert len(incoming) == 9 and "error" in incoming[-1] and all("error" not in r for r in incoming[:-1])
    with patch.object(scan, "remote", return_value={"items": list(reversed(snapshot))}):
        fail(lambda: scan.updates(running))
    assert not json.loads((scan.DIR / "pending.json").read_text())
    latencies = {"serial": [], "batch": []}
    for n in range(3):
        for name in ["serial", "batch"] if n % 2 == 0 else ["batch", "serial"]:
            start = time.monotonic()
            rows = scan.updates(running) if name == "batch" else [scan.updates([k])[0] for k in running]
            latencies[name].append(round(1000 * (time.monotonic() - start), 2))
            assert [r["id"] for r in rows] == [r["id"] for r in snapshot]
            assert all(r["status"] == "running" for r in rows)
    print(
        json.dumps(
            {
                "case": "gemini-batch",
                "link": link,
                "active": 8,
                "sshCallsPerScan": int(link == "ssh"),
                "noChangeWrites": 0,
                "newWake": 0,
                "durationsMs": latencies,
                "mediansMs": {name: statistics.median(v) for name, v in latencies.items()},
            }
        ),
        flush=True,
    )


def legacy_transfer(home):
    """Exercise the older, individually granted Tasks path against a real local worker."""
    project = home / "projects/relay-offline"
    project.mkdir(parents=True)
    plugin = home / ".gemini/config/plugins/codex-relay"
    plugin.parent.mkdir(parents=True)
    plugin.symlink_to(REPO, target_is_directory=True)
    folder = home / ".local/share/gemini-arch-bridge"
    shutil.copytree(home / "stage/bridge", folder)
    folder.chmod(0o700)
    task = command(
        home / ".local/bin/relay",
        "dispatch",
        "--json",
        "--wait",
        "--mode",
        "read",
        "BLOCK legacy approval",
        env=env(home),
        cwd=project,
    )
    assert task["status"] == "blocked"
    storage = home / ".local/state/codex-relay-cli"
    db = sqlite3.connect((storage / "tasks.sqlite").as_uri() + "?mode=ro", uri=True)
    try:
        (source,) = db.execute(
            "SELECT json_extract(body,'$.origin') FROM tasks WHERE id=?", (task["id"],)
        ).fetchone()
    finally:
        db.close()
    grant = dict(source=source, origin=str(uuid.uuid4()), ids=[task["id"]], root=str(project))
    (folder / "relay-grant.json").write_text(json.dumps(grant))
    suffix = hashlib.sha256(str(storage).encode()).hexdigest()[:12]
    local = dict(env(home), CODEX_RELAY_SOCKET_DIR=f"/tmp/codex-relay-cli-{os.getuid()}-{suffix}")

    def call(action, ok=True, **args):
        req = dict(project="offline", action="relay_" + action, **args)
        out = command(
            NODE,
            folder / "relay-tasks.mjs",
            "transfer-" + action.replace("_", "-"),
            env=local,
            cwd=project,
            input=json.dumps(req),
        )
        assert out["status"] == ("completed" if ok else "rejected"), out.get("error")
        return out.get("relay")

    target = task["id"]
    assert call("adopt")["tasks"][0]["id"] == target
    assert call("adopt")["tasks"][0]["id"] == target
    call("inspect", ok=False, target=str(uuid.uuid4()))
    notice = task["noticeId"]
    call("inspect", target=target, acknowledge=True, expectedNotice=notice)
    call("accept", ok=False, target=target, expectedNotice=notice, note="not ready")
    call("recover", ok=False, target=target, expectedNotice=str(uuid.uuid4()))
    call("ask_user", target=target, expectedNotice=notice, note="Which fixture?")
    waiting = call("inspect", target=target)
    assert waiting["status"] == "waiting_user"
    call("resume", target=target, expectedNotice=waiting["noticeId"], note="QUICK GEMINI_ARCHIVE verify")
    latest = await_state(lambda: call("inspect", target=target), "review", False)
    call("accept", ok=False, target=target, expectedNotice=notice, note="old event")
    review = call("inspect", target=target, expectedNotice=latest["noticeId"], review=True)
    assert review["threadId"] == task["threadId"]
    page = call("inspect", target=target, filesKey=review["filesKey"], filesOffset=512)
    assert len(page["changedFiles"]) == 25 and page["nextOffset"] is None
    reply = call("inspect", target=target, replyKey=review["result"]["replyKey"], replyOffset=0)
    assert reply["text"] and reply["nextOffset"] > 0
    final = call("accept", target=target, expectedNotice=latest["noticeId"], note="Verified fixture pages")
    assert final["status"] == "done"
    return dict(case="granted-transfer", status=final["status"], originalThread=True, files=537)


def media_roundtrip(home, transport):
    """Exercise the Mac queue and the actual SSH stream, using a disposable Linux folder."""
    stage = home / "stage/mac"
    agent = load(stage / "sd_agent.py")
    client = load(stage / "Tasks/arch_sd.py")
    for folder in [agent.base / "wake-state", client.ROOT / "in", client.ROOT / "out"]:
        folder.mkdir(parents=True, exist_ok=True)
    agent.ssh = transport

    def call(action, *, content=None, dest=None, **params):
        with ThreadPoolExecutor(1) as executor:
            source = None if content is None else io.BytesIO(content)
            result = executor.submit(client.send, dict(action=action, **params), source=source, dest=dest)
            incoming = poll(lambda: next((agent.root / "in").glob("*.json"), None))
            agent.process(incoming)
            return result.result(timeout=15)

    mounts = call("drives")
    assert len(mounts) == 1 and mounts[0]["name"] == "CARD"
    drive = dict(drive="CARD", mountId=mounts[0]["mountId"])
    call("mkdir", path="transfer", **drive)
    entry = dict(drive, path="transfer/往返-📦.dat")
    blob = os.urandom(2 * 1024 * 1024 + 13)
    expected = hashlib.sha256(blob).hexdigest()
    value = call("put", content=blob, **entry)
    assert value["version"] == call("stat", **entry)["version"]
    fail(lambda: call("put", content=b"overwrite", **entry))
    fail(lambda: call("put", content=b"changed", replace="stale", **entry))
    fail(lambda: call("put", content=b"changed", **dict(entry, mountId="expired")))
    output = home / "downloaded"
    assert call("get", dest=output, **entry)["bytes"] == len(blob)
    assert hashlib.sha256(output.read_bytes()).hexdigest() == expected
    assert not any(agent.root.glob("*.up")) and not any(agent.root.glob("*.down"))
    return dict(case="media-ssh", link="ssh", inventory="fixture", verified=True, bytes=len(blob), rejected=3)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--serve", action="store_true")
    p.add_argument(
        "--native",
        action="store_true",
        help="Use signed-in Codex on the executing host in disposable read-only projects",
    )
    p.add_argument("--ssh")
    p.add_argument("--peer")
    opt = p.parse_args()
    with sandbox(opt.native and not opt.ssh) as home:
        if opt.serve:
            fixture = sys.platform == "linux" and not opt.native
            if fixture:
                media_server(home / "mounts", home / "stage")
            print(
                json.dumps(
                    {
                        "home": str(home),
                        "mediaFixture": fixture,
                        "expected": (home / "RelayDemo/verify.txt").read_text().strip()
                        if opt.native
                        else None,
                        "build": json.loads((home / "stage/manifest.json").read_text())["buildId"],
                    }
                ),
                flush=True,
            )
            if select.select([sys.stdin], [], [], 600)[0]:
                sys.stdin.readline()
            return
        if not opt.ssh or not opt.native:
            print(json.dumps(arch_mcp(home, opt.native)), flush=True)
        if not opt.native:
            print(json.dumps(web(home)), flush=True)
            print(json.dumps(legacy_transfer(home)), flush=True)
        if opt.ssh:
            with remote(opt.ssh, opt.peer, opt.native) as (transport, expected, media):
                mac(home, transport, "ssh", expected)
                if media:
                    print(json.dumps(media_roundtrip(home, media)), flush=True)
        elif not opt.native:
            mac(
                home,
                ["/usr/bin/env", "HOME=" + str(home), *PY, str(home / "stage/bridge/mac-relay.py")],
                "local",
            )


if __name__ == "__main__":
    main()
