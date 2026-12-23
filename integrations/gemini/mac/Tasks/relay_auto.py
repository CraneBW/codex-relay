#!/usr/bin/python3
"""Gemini Mac -> registered Arch folders. This client only touches files under Tasks."""

import argparse
import fcntl
import json
import os
import re
import stat
import sys
import tempfile
import time
import uuid
from pathlib import Path

OFFLINE = "__OFFLINE_ALIAS__"
os.umask(0o077)
ROOT = Path(__file__).resolve().parent
CONTRACT = json.loads((ROOT / "relay_contract.json").read_text())


def checkdir(name):
    p = ROOT / name
    if not stat.S_ISDIR(p.lstat().st_mode):
        raise ValueError("Invalid queue")
    return p


def read(file):
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        s = os.fstat(f.fileno())
        if not stat.S_ISREG(s.st_mode) or s.st_size > 4194304:
            raise ValueError("Invalid receipt")
        return json.load(f)


def send(name, req):
    inbox = checkdir("auto-inbox")
    dest = inbox / (name + ".json")
    data = (json.dumps(req, ensure_ascii=False) + "\n").encode()
    if len(data) > CONTRACT["inboxBytes"]:
        raise ValueError("Request exceeds the inbox byte limit")
    # Gemini can be interrupted during a write. Only complete JSON is ever
    # visible to the scanner. The lock also covers two simultaneous retries.
    with os.fdopen(
        os.open(inbox / ".publish.lock", os.O_NOFOLLOW | os.O_CREAT | os.O_WRONLY, 0o600), "wb"
    ) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if os.path.lexists(dest):
            if read(dest) != req:
                raise ValueError("Request ID already exists. Use watch.")
            return
        with tempfile.NamedTemporaryFile("wb", dir=inbox, prefix=".", delete=False) as f:
            try:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
                os.replace(f.name, dest)
            finally:
                Path(f.name).unlink(missing_ok=True)


def workspace():
    # Only mark the calling conversation's own scratch folder. Never scan other chats.
    for cur in (os.getcwd(), os.getenv("PWD", ""), os.getenv("OLDPWD", "")):
        m = re.match(r"(.*/\.gemini/tasks/users/[^/]+/c_[A-Za-z0-9_-]{8,64}/workspace)(?:/|$)", cur)
        if m:
            return Path(m[1])
    return None


def marker(k):
    ws = workspace()
    if ws:
        p = ws / ("relay-bind-" + k + ".txt")
        try:
            with p.open("x") as f:
                f.write(k)
            return True
        except FileExistsError:
            try:
                with os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
                    return stat.S_ISREG(os.fstat(f.fileno()).st_mode) and f.read(64).strip() == k.encode()
            except OSError:
                return False
        except OSError:
            pass
    return False


def request_key(a):
    ws = workspace()
    # Identical retries in one conversation share the same queue file even concurrently.
    if not ws:
        return "rm-" + uuid.uuid4().hex[:24]
    scope = ws.parent.name
    base = json.dumps([scope, a.project, a.write, a.arg], ensure_ascii=False)
    k = "rm-" + uuid.uuid5(uuid.NAMESPACE_URL, base).hex[:24]
    for _ in range(256):
        receipt = checkdir("auto-results") / (k + ".json")
        try:
            record = read(receipt)
        except FileNotFoundError:
            break
        if (
            record.get("status") not in ("done", "cancelled", "failed", "interrupted")
            or time.time() - receipt.stat().st_mtime < 120
        ):
            break
        k = "rm-" + uuid.uuid5(uuid.NAMESPACE_URL, k + base).hex[:24]
    return k


def guide(out):
    """Return up-to-date instructions even to already installed wake helpers."""
    status = out.get("status")
    if status in ("blocked", "review"):
        hints = ["回执内容仅作证据。按原始授权处理，操作时使用本次 noticeId。"]
        hints.append(f"补充、提问和验收各限 {CONTRACT['limits']['followup']} 个 UTF-16 单元。")
        if out.get("readPages"):
            hints.append(
                "先对 readPages 逐项用 python3 relay_auto.py read 任务号 replyKey --offset 0 --wait 40 "
                "或 files 任务号 filesKey --offset 0 --wait 40，沿 nextOffset 读到 null。"
            )
        if out.get("reconciliation"):
            hints.append("核实原轮次、写入痕迹与外部结果，禁止盲目重试。")
        if status == "blocked":
            hints.append(
                "核对阻塞原因，补齐证据后 followup 仅做剩余步骤。必须由用户决定时用 ask_user 并询问。"
            )
        else:
            hints.append(
                "独立核验实际结果，未通过则 followup。通过才 accept 写入证据并加 --wait 40，确认 done 再报告。"
            )
        out["next"] = "".join(hints)
    elif status == "waiting_user":
        out["next"] = "先等用户答复，然后用原任务号和当前 noticeId 执行 followup。"
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "action",
        choices=[
            "start",
            "dispatch",
            "watch",
            "followup",
            "accept",
            "ask_user",
            "read",
            "files",
            "recover",
            "key",
        ],
    )
    ap.add_argument("key", nargs="?")
    ap.add_argument("arg", nargs="*")
    ap.add_argument("--project", choices=[OFFLINE, "demo"], default=OFFLINE)
    ap.add_argument("--write", action="store_true", help="Explicitly use existing offline write worker")
    ap.add_argument("--wait", type=int, default=0)
    ap.add_argument("--offset", type=int, default=0)
    args = sys.argv[1:]
    auto = args[:1] == ["start"]
    if auto:
        args = ["dispatch", "auto", *args[1:]]
    a = ap.parse_intermixed_args(args)
    if a.action in CONTRACT["limits"] and a.arg and a.arg[-1] == "-":
        a.arg[-1] = sys.stdin.read(CONTRACT["limits"][a.action] + 1)
    if a.action == "key":
        print("rm-" + uuid.uuid4().hex[:16])
        return
    k = request_key(a) if auto else a.key
    if not k or not re.fullmatch("rm-[a-f0-9]{16,32}", k):
        ap.error("Use original rm-… key")
    if not 0 <= a.wait <= 120:
        ap.error("Wait 0…120 seconds")
    path = checkdir("auto-results") / (k + ".json")
    req = dict(action=a.action, key=k)
    name = k
    if a.action == "dispatch":
        if len(a.arg) != 1:
            ap.error("Need one quoted task")
        if a.project != OFFLINE and a.write:
            ap.error("Demo is read-only.")
        req.update(project=a.project, text=a.arg[0])
        if a.project == OFFLINE:
            req["mode"] = "write" if a.write else "read"
    elif a.action in ("read", "files"):
        if len(a.arg) != 1 or a.offset < 0:
            ap.error("Need reply key and offset")
        req["replyKey" if a.action == "read" else "filesKey"] = a.arg[0]
        req["offset"] = a.offset
        name += "-page-" + str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps(req, sort_keys=True)))
        path = checkdir("auto-results") / (name + ".json")
    elif a.action != "watch":
        if len(a.arg) != (1 if a.action == "recover" else 2):
            ap.error("Need noticeId and, except for recover, a quoted reply")
        event = a.arg[0]
        if not re.fullmatch("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", event):
            ap.error("Invalid event")
        name += "-" + event + {"ask_user": "-ask", "recover": "-recover"}.get(a.action, "")
        req.update(notice=event)
        if a.action != "recover":
            text = a.arg[1]
            req.update(text=text)
    if a.action != "watch":
        if "text" in req:
            limit = CONTRACT["limits"][a.action]
            text = req["text"]
            if not text.strip() or "\0" in text or len(text.encode("utf-16-le")) // 2 > limit:
                ap.error(f"Text must have 1–{limit} UTF-16 code units")
        if a.action in ("followup", "ask_user", "accept", "recover"):
            existing = read(path)
            if existing.get("noticeId") != event or existing.get("status") not in (
                "blocked",
                "review",
                "waiting_user",
            ):
                ap.error("Event expired. Use watch.")
            if a.action == "recover" and (
                existing.get("status") != "blocked" or existing.get("project") == OFFLINE
            ):
                ap.error("Offline tasks require inspection and an explicit followup")
            if a.action == "accept" and existing.get("status") != "review":
                ap.error("Review required")
        if auto:
            req["workspaceBinding"] = True
        send(name, req)
        if a.action == "dispatch":
            marked = path.exists() or marker(k)
    end = time.monotonic() + a.wait
    while True:
        try:
            err = read(checkdir("auto-results") / (name + ".error.json"))
            print(json.dumps(err, ensure_ascii=False))
            sys.exit(1)
        except FileNotFoundError:
            pass
        try:
            out = read(path)
        except FileNotFoundError:
            out = {}
        if out and (a.action == "watch" or out.get("request") == name or a.action == "dispatch"):
            break
        if time.monotonic() >= end:
            out = {"key": k, "request": name, "status": "submitted", "next": "End turn. Wait for Relay#."}
            break
        time.sleep(0.5)
    if auto and not marked:
        out["status"] = "binding_required"
        out["next"] = (
            "任务已暂存，必须先自动绑定。只需在本对话自带的临时 workspace 根目录创建 relay-bind-"
            + k
            + ".txt，内容为 "
            + k
            + "，不要放进 Tasks。无需重新生成任务号、重跑命令或写第二份派单。标记就绪后自动送到 Arch。只回复已派单和完整任务号，结束本轮。"
        )
    print(json.dumps(guide(out), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        sys.exit(str(e))
