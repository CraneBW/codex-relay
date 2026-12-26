"""Shared Gemini binding and CLI contract. Adapters select roots and authorize modes."""

import json
import re
import sqlite3
import subprocess
from contextlib import closing
from pathlib import Path
from typing import NamedTuple

CONTRACT = json.loads(Path(__file__).with_name("relay_contract.json").read_text())
UUID = re.compile("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
ACTIVE = frozenset(CONTRACT["active"])
PAGES = {"read": "replyKey", "files": "filesKey"}
CHANGES = {"followup", "accept", "ask_user", "recover"}
TEXT_LIMITS = CONTRACT["limits"]
TERMINAL = Path.home() / ".local/bin/relay"
DATA = Path.home() / ".local/state/codex-relay-cli/tasks.sqlite"


class Task(NamedTuple):
    id: str
    cwd: str
    notice: str
    status: str
    mode: str
    thread: str


def require(ok, message):
    if not ok:
        raise ValueError(message)


def lookup(keys, db_path=DATA):
    """Indexed, read-only snapshot. A duplicate key is never resolved by row order."""
    require(1 <= len(keys) <= CONTRACT["batch"], "Bad batch length")
    marks = ",".join("?" for _ in keys)
    with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True, timeout=3)) as db:
        rows = db.execute(
            """SELECT request_key,id,json_extract(body,'$.cwd'),
            json_extract(body,'$.noticeId'),json_extract(body,'$.status'),
            json_extract(body,'$.mode'),json_extract(body,'$.threadId')
            FROM tasks WHERE request_key IN ("""
            + marks
            + ") AND json_extract(body,'$.entry') IS NULL",
            keys,
        )
        bound = {}
        for key, *fields in rows:
            bound[key] = Task(*fields) if key not in bound else None
        return bound


def unique(bound, key):
    require(key not in bound or bound[key] is not None, "Ambiguous task key")
    return bound.get(key)


def text_body(action, text):
    require(
        isinstance(text, str)
        and "\0" not in text
        and text.strip()
        and len(text.encode("utf-16-le")) // 2 <= TEXT_LIMITS[action],
        "Invalid or oversized text",
    )
    return text


def page_args(req):
    field = PAGES[req["action"]]
    key, offset = req.get(field), req.get("offset", 0)
    require(
        isinstance(key, str)
        and 0 < len(key) <= 200
        and "\0" not in key
        and type(offset) is int
        and 0 <= offset < 2**53,
        "Invalid page",
    )
    if field == "filesKey":
        require(UUID.fullmatch(key), "Use current filesKey")
    return ["--key", key, "--offset", str(offset)]


def build(req, key, task):
    """Use the worker's persisted dispatch fingerprint, including on a retry."""
    action = req["action"]
    if action == "dispatch":
        mode = req.get("mode", "read")
        require(mode in ("read", "write") and (not task or mode == task.mode), "Mode mismatch")
        cmd = ["gemini", "--key", key, "--timeout", "0", "--mode", mode]
        if "worktree" in req:
            require(type(req["worktree"]) is bool and (not req["worktree"] or mode == "write"), "Worktree requires write")
            if req["worktree"]:
                cmd.append("--worktree")
        if "channel" in req:
            channel = req["channel"]
            require(isinstance(channel, str) and re.fullmatch(r"web-[0-9a-f]{64}", channel), "Unbound channel")
            cmd.extend(["--channel", channel])
        for field, values in [("model", CONTRACT["models"]), ("effort", CONTRACT["efforts"])]:
            if field in req:
                require(req[field] in values, "Unsupported " + field)
                cmd.extend(["--" + field, req[field]])
        return cmd + ["--", text_body(action, req.get("text"))]
    require(task, "Missing task")
    if action == "watch":
        return ["gemini", "--watch", task.id, "--timeout", "0"]
    if action == "messages":
        after = req.get("after", 0)
        require(type(after) is int and 0 <= after < 2**53, "Invalid message cursor")
        return ["messages", task.id, "--after", str(after)]
    if action in PAGES:
        return [action, task.id, *page_args(req)]
    require(action in CHANGES, "Unsupported action")
    require(
        task.status in ("blocked", "review", "waiting_user")
        and task.notice
        and task.notice == req.get("notice"),
        "Stale notice",
    )
    if action == "recover":
        require(task.status == "blocked", "Only a blocked task can be recovered")
        return ["recover", task.id, "--notice", task.notice]
    if action == "accept":
        require(task.status == "review", "Review required")
    cmd = (
        ["gemini", "--follow-up", task.id, "--timeout", "0"]
        if action == "followup"
        else [action.replace("_", "-"), task.id]
    )
    return cmd + ["--notice", task.notice, "--", text_body(action, req.get("text"))]


def invoke(root, req, key, task):
    if task:
        require(task.cwd == str(root), "Wrong project")
    cmd = build(req, key, task)
    # stdin keeps long and multiline task text out of the process argument list.
    stdin = None
    if len(cmd) >= 2 and cmd[-2] == "--":
        stdin, cmd[-1] = cmd[-1], "-"
    p = subprocess.run(
        [str(TERMINAL), cmd[0], "--json", *cmd[1:]],
        cwd=root,
        input=stdin if stdin is not None else "",
        capture_output=True,
        timeout=24,
        encoding="utf8",
    )
    if p.returncode:
        raise ValueError((p.stderr or p.stdout)[:400])
    out = json.loads(p.stdout)
    if req["action"] == "dispatch":
        accepted = unique(lookup([key]), key)
        require(
            accepted
            and accepted.id == out.get("id")
            and accepted.cwd == str(root)
            and accepted.mode == req.get("mode", "read"),
            "Unconfirmed binding. Check original key.",
        )
    if task:
        require(out.get("id") == task.id, "Task mismatch")
    if req["action"] in PAGES:
        field = PAGES[req["action"]]
        require(out.get(field) == req[field], "Page key mismatch")
        out.pop("replyFile", None)
    return out


def page_hints(out):
    pages = []
    if out.get("filesKey"):
        pages.append({"action": "files", "filesKey": out["filesKey"], "offset": 0})
    for key in (
        (out.get("result") or {}).get("replyKey"),
        out.get("diffReplyKey"),
        (out.get("worktreeReviewDelta") or {}).get("diffReplyKey"),
    ):
        if key:
            pages.append({"action": "read", "replyKey": key, "offset": 0})
    if pages:
        out["readPages"] = pages
    return out
