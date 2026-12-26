"""Gemini web extension boundary. Transport-neutral. No network listener.

The trusted host supplies a stable route and a bound backend, never the page.
Call handle for each envelope. This module does not start any process on import.
"""

import hashlib
import json
import os
import sqlite3
import subprocess
from contextlib import closing
from pathlib import Path

import relay_client as cli
from relay_client import require

VERSION = 1
FIELDS = {
    "hello": set(),
    "pending": {"cursor"},
    "ack": {"key", "notice"},
    "dispatch": {"key", "mode", "text", "model", "effort", "channel", "worktree"},
    "messages": {"key", "after"},
    "watch": {"key"},
    "files": {"key", "filesKey", "offset"},
    "read": {"key", "replyKey", "offset"},
    "recover": {"key", "notice"},
    "ask_user": {"key", "notice", "text"},
    "accept": {"key", "notice", "text"},
    "followup": {"key", "notice", "text"},
}
PAGE = cli.CONTRACT["batch"]


def digest(*values):
    encoded = json.dumps(values, ensure_ascii=True, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(encoded.encode()).hexdigest()


def is_key(value):
    return isinstance(value, str) and value.startswith("rw-") and cli.UUID.fullmatch(value[3:])


class Terminal:
    """The trusted native host resolves the currently selected workspace on every call."""

    def __init__(self, selected):
        self.selected = selected
        self.root = self.project()[0]
        self.scope = digest("terminal", str(self.root))

    def project(self):
        root, can_write = self.selected()
        p = Path(root)
        require(
            p.is_absolute()
            and p.is_dir()
            and p.resolve(strict=True) == p
            and p not in (Path("/"), Path.home()),
            "Invalid selection",
        )
        return p, can_write is True

    def policy(self):
        root, write = self.project()
        require(root == self.root, "Selection changed")
        return {
            "write": write,
            "models": cli.CONTRACT["models"],
            "efforts": cli.CONTRACT["efforts"],
            "persistentModel": cli.CONTRACT["persistentModel"],
            "ultraModels": cli.CONTRACT["ultraModels"],
            "limits": cli.TEXT_LIMITS,
            "actions": list(FIELDS),
            "channels": True,
            "worktrees": write,
        }

    def peek(self, keys):
        self.policy()
        rows = cli.lookup(keys)
        result = {}
        for key in keys:
            item = cli.unique(rows, key)
            if item and item.cwd == str(self.root):
                result[key] = {
                    "id": item.id,
                    "noticeId": item.notice,
                    "status": item.status,
                    "mode": item.mode,
                }
            elif item:
                raise ValueError("Invalid project")
        return result

    def execute(self, query):
        key = query["key"]
        task = cli.unique(cli.lookup([key]), key)
        require(
            (task.mode if task else query.get("mode", "read")) == "read" or self.policy()["write"],
            "Write access not granted",
        )
        out = cli.invoke(self.root, query, key, task)
        out.pop("next", None)
        if query["action"] != "messages" and query["action"] not in cli.PAGES:
            cli.page_hints(out)
        return out


class Bridge:
    """Optional broker for an existing Mac→Arch file/SSH adapter.

    'exchange' and the profile are host configuration. The page cannot change
    the registered project, transmission mechanism or fixed Sol model.
    """

    def __init__(self, exchange, project, writable, profile):
        require(project in (profile["name"], "demo"), "No project binding")
        self.exchange = exchange
        self.project = project
        self.legacy = project != "demo"
        self.writable = writable
        self.scope = digest("bridge", project, profile["root"] if self.legacy else profile["demo"])

    def policy(self):
        return {
            "write": self.legacy and self.writable() is True,
            "models": [cli.CONTRACT["sol"]],
            "efforts": [],
            "limits": cli.TEXT_LIMITS,
            "actions": [a for a in FIELDS if a != "messages" and (not self.legacy or a not in ("recover", "files"))],
            "channels": False,
            "worktrees": False,
        }

    def token(self, key):
        return "rm-" + digest(self.scope, key)[:32]

    def peek(self, keys):
        remote = [self.token(key) for key in keys]
        items = self.exchange({"action": "status_many", "keys": remote})["items"]
        require([item.get("key") for item in items] == remote, "Batch mismatch")
        found = {}
        for key, item in zip(keys, items):
            if item.get("error") == "Missing task":
                continue
            require("error" not in item and item.get("id"), "Bridge unavailable")
            found[key] = item
        return found

    def execute(self, query):
        req = dict(query, key=self.token(query["key"]))
        if req["action"] == "dispatch":
            req["project"] = self.project
            if not self.legacy:
                require(req.pop("mode") == "read", "Demo is read-only")
            req.pop("model", None)
        out = self.exchange(req)
        require("error" not in out, "Bridge request rejected")
        return out


class Session:
    """Durable owner and notice binding. No task text is kept here."""

    def __init__(self, state_dir, trusted_route, backend):
        require(isinstance(trusted_route, str) and trusted_route.strip(), "Missing host binding")
        folder = Path(state_dir)
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        meta = folder.lstat()
        require(
            folder.resolve() == folder and meta.st_uid == os.getuid() and not meta.st_mode & 0o077,
            "Private state directory required",
        )
        self.path = folder / "web.sqlite"
        self.backend = backend
        self.owner = digest(trusted_route, backend.scope)
        with closing(self.connect()) as db:
            db.executescript("""
              CREATE TABLE IF NOT EXISTS bindings(
                seq INTEGER PRIMARY KEY,key TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,
                fingerprint TEXT NOT NULL,mode TEXT NOT NULL,task TEXT,seen TEXT,acked TEXT,
                closed INTEGER NOT NULL DEFAULT 0);
              CREATE INDEX IF NOT EXISTS web_route ON bindings(owner,closed,seq);
            """)

    def connect(self):
        db = sqlite3.connect(self.path, isolation_level=None, timeout=4)
        db.row_factory = sqlite3.Row
        return db

    def handle(self, envelope):
        rid = None
        try:
            require(
                isinstance(envelope, dict) and set(envelope) == {"v", "id", "action", "params"},
                "Bad envelope",
            )
            require(type(envelope["v"]) is int and envelope["v"] == VERSION, "Unsupported version")
            candidate = envelope["id"]
            require(isinstance(candidate, str) and cli.UUID.fullmatch(candidate), "Invalid request ID")
            rid = candidate
            action = envelope["action"]
            params = envelope["params"]
            require(
                isinstance(action, str)
                and action in FIELDS
                and isinstance(params, dict)
                and not set(params) - FIELDS[action],
                "Invalid parameters",
            )
            with closing(self.connect()) as db:
                out = self.request(db, action, params)
            return {"v": VERSION, "id": rid, "ok": True, "result": out}
        except (TypeError, KeyError, ValueError, OverflowError, UnicodeError):
            return {"v": VERSION, "id": rid, "ok": False, "error": "invalid_or_stale"}
        except (OSError, sqlite3.Error, subprocess.TimeoutExpired):
            return {"v": VERSION, "id": rid, "ok": False, "error": "unavailable"}

    def pending(self, db, params):
        cursor = params.get("cursor", 0)
        require(type(cursor) is int and 0 <= cursor < 2**53, "Invalid cursor")
        rows = db.execute(
            "SELECT * FROM bindings WHERE owner=? AND closed=0 AND seq>? ORDER BY seq LIMIT ?",
            (self.owner, cursor, PAGE + 1),
        ).fetchall()
        batch = rows[:PAGE]
        current = self.backend.peek([r["key"] for r in batch]) if batch else {}
        items = []
        for row in batch:
            key = row["key"]
            item = current.get(key)
            if not item or item.get("mode") != row["mode"] or row["task"] not in (None, item.get("id")):
                continue
            if item.get("status") in ("done", "cancelled"):
                db.execute("UPDATE bindings SET closed=1 WHERE key=? AND owner=?", (key, self.owner))
                continue
            notice = item.get("noticeId")
            if (
                item.get("status") in ("blocked", "review")
                and notice
                and cli.UUID.fullmatch(notice)
                and row["acked"] != notice
            ):
                items.append({"key": key, "id": item["id"], "status": item["status"], "noticeId": notice})
        return {"items": items, "nextCursor": batch[-1]["seq"] if len(rows) > PAGE else None}

    def request(self, db, action, params):
        policy = self.backend.policy()
        require(action in policy["actions"], "Unsupported action")
        if action == "hello":
            return dict(policy, version=VERSION, batch=PAGE)
        if action == "pending":
            return self.pending(db, params)
        key = params.get("key")
        require(is_key(key), "Use the original key")
        if action in policy["limits"]:
            body = cli.text_body(action, params.get("text"))
            require(len(body.encode("utf-16-le")) // 2 <= policy["limits"][action], "Text exceeds limit")
        if action == "dispatch":
            params = dict(params)
            mode = params.setdefault("mode", "read")
            require(mode == "read" or mode == "write" and policy["write"], "Mode denied")
            if "model" in params:
                require(params["model"] in policy["models"], "Unsupported model")
            if "effort" in params:
                require(params["effort"] in policy["efforts"], "Unsupported effort")
            if "channel" in params:
                name = params["channel"]
                require(policy.get("channels") and isinstance(name,str) and name.strip() and
                        len(name.encode("utf-16-le")) // 2 <= 80 and name.isprintable(), "Unsupported channel")
                # The trusted route, never the page or model, selects the channel namespace.
                params["channel"] = "web-" + digest(self.owner, name.strip())
            if "worktree" in params:
                require(type(params["worktree"]) is bool and
                        (not params["worktree"] or mode == "write" and policy.get("worktrees")), "Unsupported worktree")
            # Reserve before sending. A lost response leaves a retrievable
            # owner record. Only the identical dispatch can complete it.
            db.execute(
                "INSERT OR IGNORE INTO bindings(key,owner,fingerprint,mode) VALUES(?,?,?,?)",
                (key, self.owner, digest(params), mode),
            )
        row = db.execute("SELECT * FROM bindings WHERE key=? AND owner=?", (key, self.owner)).fetchone()
        require(row is not None, "Unknown binding")
        if action == "dispatch":
            require(row["fingerprint"] == digest(params), "Different request")
        if row["mode"] == "write" and action in cli.CHANGES:
            require(policy["write"], "Selection is read-only")
        if action in cli.CHANGES or action == "ack":
            notice = params.get("notice")
            require(isinstance(notice, str) and cli.UUID.fullmatch(notice), "Current notice required")
            if action == "ack":
                found = self.backend.peek([key]).get(key)
                require(
                    found
                    and found.get("noticeId") == notice
                    and found.get("status") in ("blocked", "review")
                    and row["task"] in (None, found.get("id"))
                    and found.get("mode") == row["mode"],
                    "Stale ack",
                )
                db.execute("UPDATE bindings SET acked=? WHERE key=? AND owner=?", (notice, key, self.owner))
                return {"acknowledged": True, "noticeId": notice}
            require(row["seen"] == notice, "Open the current notice first")
        out = self.backend.execute(dict(params, action=action))
        require(out.get("id") and row["task"] in (None, out["id"]), "Changed task")
        if action == "messages":
            out.pop("channel",None)
        elif action not in cli.PAGES:
            require(out.get("mode") == row["mode"], "Mode mismatch")
            seen = out.get("noticeId") if action == "watch" else None
            db.execute(
                "UPDATE bindings SET task=?,seen=coalesce(?,seen),closed=? WHERE key=? AND owner=?",
                (out["id"], seen, int(out.get("status") in ("done", "cancelled")), key, self.owner),
            )
        return dict(out, key=key)
