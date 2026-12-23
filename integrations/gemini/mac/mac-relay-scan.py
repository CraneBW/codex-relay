#!/usr/bin/python3
"""File bridge for opt-in Mac Gemini Relay jobs, separate from legacy requests."""

import datetime
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

OFFLINE = "__OFFLINE_ALIAS__"
os.umask(0o077)
ROOT = Path(__file__).resolve().parent
DIR = ROOT / "wake-state"
TASKS = ROOT / "Tasks"
IN = TASKS / "auto-inbox"
OUT = TASKS / "auto-results"
KEY = re.compile("rm-[a-f0-9]{16,32}")
EVENT = re.compile("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
CONTRACT = json.loads((ROOT / "relay_contract.json").read_text())
ACTIVE = tuple(CONTRACT["active"]) + ("pending", "resuming", "recovering", "merging", "cancelling")
PAGES = {"read": "replyKey", "files": "filesKey"}
READY = ("blocked", "review")
SSH = [
    "/usr/bin/ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=5",
    "-o",
    "ServerAliveInterval=5",
    "arch",
    'exec /usr/bin/python3 "$HOME/.local/share/gemini-arch-bridge/mac-relay.py"',
]


def log(action, k, **kwargs):
    with open(DIR / "events.jsonl", "a") as f:
        f.write(
            json.dumps(
                dict(
                    at=datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
                    action=action,
                    key=k,
                    **kwargs,
                ),
                ensure_ascii=False,
            )
            + "\n"
        )


def write(p, data):
    raw = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()
    if p.is_symlink():
        raise ValueError("Invalid receipt path")
    if p.is_file() and p.stat().st_size == len(raw) and p.read_bytes() == raw:
        return
    fd, n = tempfile.mkstemp(dir=p.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        os.replace(n, p)
    finally:
        if os.path.exists(n):
            os.unlink(n)


def read(p):
    with os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        info = os.fstat(f.fileno())
        limit = CONTRACT["inboxBytes"]
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError("Invalid request file")
        data = f.read(limit + 1)
        if len(data) > limit:
            raise ValueError("Oversized request")
        return data


def validate(name, d):
    k, a = d["key"], d["action"]
    if not KEY.fullmatch(k):
        raise ValueError("Bad key")
    if a == "dispatch":
        if name != k:
            raise ValueError("Invalid dispatch")
        perms = {"action", "key", "text", "project"}
        if d.get("workspaceBinding") is True:
            perms.add("workspaceBinding")
        if d["project"] == OFFLINE and d.get("mode") in ("read", "write"):
            perms.add("mode")
        elif d["project"] != "demo":
            raise ValueError("Missing mode or project")
        if set(d) != perms:
            raise ValueError("Invalid fields")
    elif a in PAGES:
        expected = k + "-page-" + str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps(d, sort_keys=True)))
        if (
            name != expected
            or set(d) != {"action", "key", PAGES[a], "offset"}
            or type(d["offset"]) is not int
            or d["offset"] < 0
        ):
            raise ValueError("Bad page")
    elif a == "recover":
        if (
            not EVENT.fullmatch(d["notice"])
            or name != k + "-" + d["notice"] + "-recover"
            or set(d) != {"action", "key", "notice"}
        ):
            raise ValueError("Event mismatch")
    elif a in ("accept", "followup", "ask_user"):
        if (
            not EVENT.fullmatch(d["notice"])
            or name != k + "-" + d["notice"] + ("-ask" if a == "ask_user" else "")
            or set(d) != {"action", "key", "notice", "text"}
        ):
            raise ValueError("Event mismatch")
    else:
        raise ValueError("Unregistered action")
    if (
        a not in PAGES
        and a != "recover"
        and (
            not isinstance(d["text"], str)
            or not d["text"].strip()
            or "\0" in d["text"]
            or len(d["text"].encode("utf-16-le")) // 2 > CONTRACT["limits"][a]
        )
    ):
        raise ValueError("Invalid text")
    return k, a


def remote(d):
    raw = json.dumps(d, ensure_ascii=False, separators=(",", ":")).encode()
    r = subprocess.run(SSH, input=raw, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=35)
    if r.returncode:
        raise OSError("SSH failed " + str(r.returncode))
    try:
        out = json.loads(r.stdout)
    except ValueError as exc:
        raise OSError("Incomplete SSH reply") from exc
    if not isinstance(out, dict):
        raise OSError("Invalid SSH reply")
    if out.get("retryable"):
        raise OSError("Remote service temporarily unavailable")
    if "error" in out:
        raise ValueError(out["error"])
    return out


def updates(keys):
    if len(keys) == 1:
        return [dict(remote({"action": "watch", "key": keys[0]}), key=keys[0])]
    try:
        receipt = remote({"action": "watch_many", "keys": keys})
    except ValueError as exc:
        # Upgrade window with an older Arch endpoint. Only replay reads.
        if str(exc) not in ("'key'", "Unsupported action"):
            raise
        fallback = []
        for key in keys:
            try:
                fallback.append(dict(remote({"action": "watch", "key": key}), key=key))
            except (ValueError, OSError, subprocess.TimeoutExpired) as e:
                fallback.append({"key": key, "error": str(e)})
        return fallback
    items = receipt.get("items")
    if (
        not isinstance(items, list)
        or len(items) != len(keys)
        or any(not isinstance(row, dict) or row.get("key") != key for key, row in zip(keys, items))
    ):
        raise ValueError("Batch binding mismatch")
    return items


def bind(k):
    path = DIR / (k + ".chat")
    if path.exists():
        return
    users = Path.home() / ".gemini/tasks/users"
    markers = []
    for p in users.glob("*/c_*/workspace/relay-bind-" + k + ".txt"):
        chat = p.parent.parent.name
        if not re.fullmatch("c_[A-Za-z0-9_-]{8,64}", chat):
            continue
        try:
            if p.resolve() != p or p.stat().st_uid != os.getuid() or read(p).strip() != k.encode():
                continue
        except OSError:
            continue
        markers.append((chat, p))
    if len(markers) != 1:
        return
    chat, p = markers[0]
    try:
        with path.open("x") as f:
            f.write("sidebar.conversation." + chat)
    except FileExistsError:
        return
    log("workspace_bind", k, chat=chat)
    try:
        p.unlink()
    except OSError:
        pass


def launch_wake():
    app = Path.home() / "Applications/Gemini Relay Wake.app"
    if not app.is_dir():
        raise ValueError("Missing Gemini Relay Wake.app")
    subprocess.run(["/usr/bin/open", "-gj", str(app)], check=True, timeout=7)


def scan(launch=launch_wake):
    for p in (DIR, TASKS, IN, OUT):
        if not stat.S_ISDIR(p.lstat().st_mode):
            raise ValueError("Invalid directory")
    path = DIR / "jobs.json"
    db = json.loads(path.read_bytes()) if path.exists() else {"jobs": {}, "requests": {}}
    jobs = db["jobs"]
    seen = db["requests"]
    touched = set()
    waiting = []

    def update(k, name, out, action):
        old = jobs.get(k, {})
        if (
            not EVENT.fullmatch(out.get("id", ""))
            or not isinstance(out.get("status"), str)
            or out.get("key", k) != k
        ):
            raise ValueError("Bad remote receipt")
        if old and old["id"] != out["id"]:
            raise ValueError("Task ID changed")
        if out["status"] in READY and not EVENT.fullmatch(out.get("noticeId", "")):
            raise ValueError("Missing notice")
        if (
            action == "watch"
            and old.get("status") in ACTIVE
            and out["status"] == old["status"]
            and (not out.get("threadId") or old.get("threadId") == out["threadId"])
            and (OUT / (k + ".json")).exists()
        ):
            return
        rec = {**out, "request": name, "key": k}
        write(OUT / (k + ".json"), rec)
        job = {f: rec.get(f) for f in ("key", "request", "id", "threadId", "status", "noticeId")}
        if old.get("fingerprint"):
            job["fingerprint"] = old["fingerprint"]
        jobs[k] = job
        if old != job or action != "watch":
            log(action, k, id=job["id"], thread=job["threadId"], status=job["status"], notice=job["noticeId"])
        touched.add(k)

    for p in sorted(IN.glob("*.json")):
        name = p.stem
        if name in seen or not re.fullmatch("rm-[a-z0-9-]{16,76}", name):
            continue
        try:
            if time.time() - p.lstat().st_mtime < 1.5:
                continue
            raw = read(p)
            d = json.loads(raw)
            k, a = validate(name, d)
            old = jobs.get(k)
            if a == "dispatch":
                if old:
                    raise ValueError("Duplicate dispatch")
                bind(k)
                chatfile = DIR / (k + ".chat")
                if not chatfile.exists():
                    # Never dispatch an orphan. Gemini sometimes stages an extra unbound
                    # command in Tasks before submitting the final, conversation-bound request.
                    if time.time() - p.lstat().st_mtime > 600:
                        raise ValueError("No originating Gemini conversation. Not dispatched.")
                    if not (DIR / (k + ".health")).exists() and not d.get("workspaceBinding"):
                        waiting.append({"key": k, "status": "binding", "noticeId": None})
                    continue
                fingerprint = hashlib.sha256(
                    json.dumps([d.get("project"), d.get("mode"), d["text"]], ensure_ascii=False).encode()
                ).hexdigest()
                if chatfile.exists():
                    origin = chatfile.read_text()
                    for other, prior in jobs.items():
                        if prior.get("status") in ("done", "cancelled", "failed", "interrupted"):
                            if (
                                prior.get("status") != "done"
                                or time.time() - (OUT / (other + ".json")).stat().st_mtime >= 120
                            ):
                                continue
                        if prior.get("fingerprint") != fingerprint:
                            continue
                        prev = DIR / (other + ".chat")
                        if prev.exists() and prev.read_text() == origin:
                            raise ValueError("Duplicate dispatch. Use watch " + other)
            elif old is None:
                raise ValueError("Missing dispatch")
            elif a not in PAGES:
                if d["notice"] != old["noticeId"] or old["status"] not in (*READY, "waiting_user"):
                    raise ValueError("Stale notice")
                if a == "accept" and old["status"] != "review":
                    raise ValueError("No review yet")
            d.pop("workspaceBinding", None)
            try:
                out = remote(d)
            except ValueError as e:
                if str(e) != "Stale notice" or not old or a in PAGES:
                    raise
                # Resume or accept may have succeeded before a dropped SSH reply.
                out = remote({"action": "watch", "key": k})
                if out.get("noticeId") == d.get("notice") and out.get("status") == old["status"]:
                    raise
            if a in PAGES:
                if out.get("id") != old["id"] or out.get(PAGES[a]) != d[PAGES[a]]:
                    raise ValueError("Bad page binding")
                write(OUT / p.name, {**out, "request": name, "key": k})
            else:
                update(k, name, out, a)
            if a == "dispatch":
                jobs[k]["fingerprint"] = fingerprint
            seen[name] = hashlib.sha256(raw).hexdigest()
            write(path, db)
        except (OSError, subprocess.TimeoutExpired) as e:
            log("retry", name, reason=str(e)[:160])
        except (ValueError, KeyError, TypeError, AttributeError) as e:
            seen[name] = "rejected"
            log("rejected", name, reason=str(e)[:220])
            write(
                OUT / (name + ".error.json"), {"request": name, "status": "rejected", "error": str(e)[:380]}
            )
            write(path, db)
    active = [k for k, job in jobs.items() if job["status"] in ACTIVE and k not in touched]
    size = CONTRACT["batch"]
    for pos in range(0, len(active), size):
        keys = active[pos : pos + size]
        try:
            items = updates(keys)
        except (OSError, ValueError, subprocess.TimeoutExpired) as e:
            log("batch_retry", keys[0], count=len(keys), reason=str(e)[:160])
            continue
        dirty = False
        for k, out in zip(keys, items):
            try:
                job = jobs[k]
                if "error" in out:
                    raise ValueError(out["error"])
                update(k, job["request"], out, "watch")
                dirty |= jobs[k] != job
            except (KeyError, TypeError, ValueError, OSError) as e:
                log("retry", k, reason=str(e)[:160])
        if dirty:
            write(path, db)
    for key, j in jobs.items():
        if j["status"] in (*ACTIVE, *READY):
            bind(key)
    pending = [
        {s: v.get(s) for s in ("key", "status", "noticeId")}
        for v in jobs.values()
        if (v["status"] in ACTIVE and not (DIR / (v["key"] + ".chat")).exists())
        or (v["status"] in READY and not (DIR / (v["key"] + "-" + v["noticeId"] + ".sent")).exists())
    ]
    pending.extend(waiting)
    q = DIR / "pending.json"
    if not q.exists() or json.loads(q.read_bytes()) != pending:
        write(q, pending)
    # No GUI process, SSH call or model invocation for idle queues.
    for j in pending:
        key = j["key"]
        bound = (DIR / (key + ".chat")).exists()
        delivered = (DIR / (key + "-" + str(j["noticeId"]) + ".sent")).exists()
        if not bound or (j["status"] in READY and not delivered):
            launch()
            break


if __name__ == "__main__":
    with open(DIR / "scan.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(0)
        scan()
