#!/usr/bin/python3
"""Gemini direct file operations on mounted Arch cards. No Relay, no local socket."""

import argparse
import hashlib
import json
import os
import shutil
import stat
import sys
import time
import uuid
from pathlib import Path

os.umask(0o077)
ROOT = Path(__file__).resolve().parent / ".arch-media"


def open_r(p):
    h = os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")
    if not stat.S_ISREG(os.fstat(h.fileno()).st_mode):
        h.close()
        raise ValueError("Expected regular file")
    return h


def send(q, source=None, dest=None):
    i = uuid.uuid4().hex
    for d in [ROOT, ROOT / "in", ROOT / "out"]:
        if not stat.S_ISDIR(d.lstat().st_mode):
            raise ValueError("Invalid media queue")
    up = ROOT / (i + ".up")
    down = ROOT / (i + ".down")
    if source:
        h = hashlib.sha256()
        with up.open("xb") as f:
            for b in iter(lambda: source.read(1024 * 1024), b""):
                f.write(b)
                h.update(b)
            q.update(size=f.tell(), sha256=h.hexdigest())
    msg = ROOT / (i + ".req")
    q["expires"] = time.time() + 60
    with msg.open("x") as f:
        json.dump(q, f)
    msg.rename(ROOT / "in" / (i + ".json"))
    answer = ROOT / "out" / (i + ".json")
    deadline = time.monotonic() + 600
    while not answer.exists():
        if time.monotonic() > deadline:
            raise TimeoutError("Check status before repeating")
        time.sleep(0.2)
    with open_r(answer) as f:
        result = json.load(f)
    answer.unlink()
    if "error" in result:
        raise ValueError(result["error"])
    if q["action"] in ("get", "read"):
        try:
            with open_r(down) as f:
                if os.fstat(f.fileno()).st_size != result["bytes"]:
                    raise ValueError("Short read")
                if dest:
                    with open(dest, "xb") as out:
                        shutil.copyfileobj(f, out, 1024 * 1024)
                else:
                    shutil.copyfileobj(f, sys.stdout.buffer, 1024 * 1024)
        finally:
            down.unlink(missing_ok=True)
    return result


def main():
    ap = argparse.ArgumentParser(
        description=__doc__,
        epilog="drives | ls DRIVE [PATH] | stat DRIVE PATH | read DRIVE PATH [--offset B --length B] | get DRIVE PATH LOCAL | put DRIVE PATH LOCAL (or - for stdin) | mkdir DRIVE PATH. Card paths are relative. Use --replace VERSION only for explicitly authorized overwrites.",
    )
    ap.add_argument("action", choices=["drives", "ls", "stat", "read", "get", "put", "mkdir"])
    ap.add_argument("drive", nargs="?")
    ap.add_argument("path", nargs="?", default="")
    ap.add_argument("local", nargs="?")
    ap.add_argument("--offset", type=int, default=0)
    ap.add_argument("--length", type=int)
    ap.add_argument("--replace")
    a = ap.parse_args()
    if a.action != "drives" and not a.drive:
        ap.error("Need mount name from drives")
    if a.action in ("put", "get") and not a.local:
        ap.error("Need local file path")
    if a.action == "read" and a.length is None:
        a.length = 65536
    q = vars(a).copy()
    q.pop("local")
    if a.action in ("put", "mkdir"):
        volumes = send({"action": "drives"})
        d = next((v for v in volumes if v["name"] == a.drive), None)
        if not d or not d["writable"]:
            ap.error("No writable card at this mount")
        q["mountId"] = d["mountId"]
    if a.action == "put":
        with sys.stdin.buffer if a.local == "-" else open_r(a.local) as src:
            r = send(q, src)
    else:
        r = send(q, dest=a.local if a.action == "get" else None)
    if a.action != "read":
        print(json.dumps(r, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        sys.exit(str(e))
