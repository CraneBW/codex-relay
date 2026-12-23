#!/usr/bin/python3
"""Mac file inbox endpoint. Bind each key to one project, backend and mode."""

import fcntl
import json
import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

import mac_write
import relay_client as relay
from relay_client import require

os.umask(0o077)
OFFLINE = "__OFFLINE_ALIAS__"
DEMO = Path.home() / json.loads(Path(__file__).with_name("profile.json").read_bytes())["demo"]
KEY = re.compile("rm-[a-f0-9]{16,32}")
PREFIX = "mac-gemini-"
RECEIPT = set(
    """id status threadId noticeId mode model effort result current diff diffReplyKey diffTruncated
    filesKey changedFilesPreview changedFilesTotal changedFiles fileTotals reconciliation readPages""".split()
)
FIELDS = {
    "dispatch": {"text", "project", "mode"},
    "watch": set(),
    "followup": {"text", "notice"},
    "ask_user": {"text", "notice"},
    "accept": {"text", "notice"},
    "recover": {"notice"},
    "read": {"replyKey", "offset"},
    "files": {"filesKey", "offset"},
}


def valid(key):
    return isinstance(key, str) and KEY.fullmatch(key)


def terminal(req, row, fast=False, status_only=False):
    key = PREFIX + req["key"]
    require(DEMO.resolve(strict=True) == DEMO and DEMO.is_dir(), "Unknown root")
    if row:
        require(row.mode == "read" and row.cwd == str(DEMO), "Scope mismatch")
        # A read-only snapshot suffices for pending work. Actions and all
        # actionable receipts still go through the owner-checked Relay API.
        if status_only or (fast and row.status in relay.ACTIVE):
            return {
                "id": row.id,
                "status": row.status,
                "mode": row.mode,
                "threadId": row.thread,
                "noticeId": row.notice,
            }
    if req["action"] == "dispatch":
        require(req.get("project") == "demo" and "mode" not in req, "Demo is read-only")
        req = dict(req, mode="read", model=relay.CONTRACT["sol"])
    out = relay.invoke(DEMO, req, key, row)
    if req["action"] in relay.PAGES:
        return out
    return {k: v for k, v in relay.page_hints(out).items() if k in RECEIPT and v is not None}


def dispatch_or_control(req):
    action = req["action"]
    key = req["key"]
    require(valid(key) and action in FIELDS, "Bad key or action")
    require(not set(req) - {"action", "key"} - FIELDS[action], "Unexpected fields")
    if "text" in FIELDS[action]:
        relay.text_body(action, req.get("text"))
    if action in relay.PAGES:
        relay.page_args(req)
    # Mutations from a lost SSH response and a simultaneous retry must agree on
    # the same generation. Separate keys never wait for a slow unrelated job.
    registry = mac_write.REG
    registry.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (registry / (key + ".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if (registry / (key + ".json")).exists():
            return mac_write.run(req)
        binding = PREFIX + key
        row = relay.unique(relay.lookup([binding]), binding)
        if action == "dispatch" and req.get("project") == OFFLINE:
            require(not row, "Key already bound")
            return mac_write.run(req)
        return terminal(req, row)


def failure(exc):
    return {
        "retryable": isinstance(exc, (OSError, subprocess.TimeoutExpired, sqlite3.OperationalError)),
        "error": str(exc)[:400],
    }


def watch_many(req):
    keys = req.get("keys")
    require(
        set(req) == {"action", "keys"}
        and isinstance(keys, list)
        and 1 <= len(keys) <= relay.CONTRACT["batch"]
        and all(map(valid, keys))
        and len(set(keys)) == len(keys),
        "Bad watch batch",
    )
    direct = [PREFIX + k for k in keys if not (mac_write.REG / (k + ".json")).exists()]
    try:
        bound = relay.lookup(direct) if direct else {}
    except (OSError, sqlite3.OperationalError) as e:
        bound = None
        reason = failure(e)
    items = []
    for key in keys:
        query = {"key": key, "action": "watch"}
        try:
            if PREFIX + key not in direct:
                with (mac_write.REG / (key + ".lock")).open("a") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    packet = mac_write.run(query)
                    if req["action"] == "status_many":
                        packet = {k: packet.get(k) for k in ("id", "status", "mode", "threadId", "noticeId")}
            elif bound is None:
                packet = reason
            else:
                packet = terminal(
                    query,
                    relay.unique(bound, PREFIX + key),
                    fast=True,
                    status_only=req["action"] == "status_many",
                )
        except Exception as exc:
            packet = failure(exc)
        items.append(dict(packet, key=key))
    return {"items": items}


def handle(req):
    require(isinstance(req, dict), "Invalid request")
    return watch_many(req) if req.get("action") in ("watch_many", "status_many") else dispatch_or_control(req)


if __name__ == "__main__":
    try:
        limit = relay.CONTRACT["inboxBytes"]
        raw = sys.stdin.buffer.read(limit + 1)
        require(len(raw) <= limit, "Too long")
        print(json.dumps(handle(json.loads(raw)), ensure_ascii=False))
    except Exception as exc:
        print(json.dumps(failure(exc), ensure_ascii=False))
