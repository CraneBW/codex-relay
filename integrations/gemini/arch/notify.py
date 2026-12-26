#!/usr/bin/python3
"""Publish only IDs of explicitly bound CLI jobs, through Gemini's local userscript watcher."""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path

from relay_client import UUID

HOME = Path.home()
HERE = Path(__file__).resolve().parent
CONFIG = Path(os.environ.get("XDG_CONFIG_HOME", HOME / ".config")) / "gemini-desktop"


def queue(db):
    rows = db.execute("""SELECT request_key, id, json_extract(body,'$.noticeId'), json_extract(body,'$.status'),
       count(*) over(partition by request_key),json_extract(body,'$.handoffState')
       FROM tasks WHERE request_key GLOB 'gw-*' AND json_extract(body,'$.entry') IS NULL""")
    events = []
    for key, task, event, state, count, handoff in rows:
        if (
            count != 1
            or not UUID.fullmatch(key[3:])
            or state not in ("blocked", "review")
            or handoff == "waiting_user"
        ):
            continue
        if not all(isinstance(x, str) and UUID.fullmatch(x) for x in (event, task)):
            continue
        events.append(dict(key=key, task=task, event=event, state=state))
    return sorted(events, key=lambda i: i["task"])


def atomic(dest, content):
    if dest.is_symlink():
        raise ValueError("symlink")
    if dest.exists() and dest.read_text() == content:
        return
    with tempfile.NamedTemporaryFile("w", dir=dest.parent, prefix=".", delete=False) as f:
        try:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, dest)
        finally:
            Path(f.name).unlink(missing_ok=True)


def schedule(events):
    # Start once per delivery. Do not respawn if the user quits after seeing it.
    seen = HERE / "published.json"
    before = json.loads(seen.read_text()) if seen.is_file() else {}
    current = {}
    now = time.time()
    for event in events:
        key = event["event"]
        current[key] = before.get(key, now)
    eligible = [k for k, t in current.items() if t > 0 and now - t >= 10]
    launch = None
    if eligible and (HOME / ".local/bin/gemini-desktop").is_file():
        prefs = CONFIG / "userscripts.json"
        cfg = json.loads(prefs.read_text()) if prefs.is_file() else {}
        if cfg.get("enabled") and "relay-wake.js" not in cfg.get("disabledScripts", []):
            running = subprocess.run(
                ["/usr/bin/pgrep", "-x", "-u", str(os.getuid()), "gemini-connecto"], stdout=subprocess.DEVNULL
            )
            if running.returncode == 0:
                for k in eligible:
                    current[k] = 0
            elif (
                running.returncode == 1
                and subprocess.run(
                    ["systemctl", "--user", "is-active", "--quiet", "graphical-session.target"]
                ).returncode
                == 0
            ):
                # No browser debug ports. Use only the installed desktop launcher.
                cmd = [
                    "systemd-run",
                    "--user",
                    "--quiet",
                    "--collect",
                    "--unit=relay-gemini-restore-" + eligible[0],
                    str(HOME / ".local/bin/gemini-desktop"),
                ]
                launch = cmd
                for k in eligible:
                    current[k] = -int(now)
    return seen, before, current, launch


def generate():
    file = HOME / ".local/state/codex-relay-cli/tasks.sqlite"
    with closing(sqlite3.connect(file.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
        events = queue(db)
    if "--status" in sys.argv:
        print(json.dumps(events))
        return
    source = (HERE / "relay-wake.js").read_text()
    if source.count("/*RELAY_EVENTS*/[]") != 1:
        raise ValueError("Missing event placeholder")
    dest = CONFIG / "userscripts" / "relay-wake.js"
    if dest.is_symlink() or (dest.exists() and not dest.read_text().startswith("// @name Relay Wake")):
        raise ValueError("unmanaged script")
    if "--check" in sys.argv:
        print(json.dumps({"pending": len(events), "template": "ok"}))
        return
    seen, before, current, launch = schedule(events)
    for item in events:
        t = current[item["event"]]
        if t < 0:
            item["coldStart"] = -1000 * t
    script = source.replace("/*RELAY_EVENTS*/[]", json.dumps(events))
    atomic(dest, script)
    if launch:
        subprocess.run(launch, check=True)
    if current != before:
        atomic(seen, json.dumps(current))


if __name__ == "__main__":
    generate()
