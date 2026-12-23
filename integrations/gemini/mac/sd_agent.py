#!/usr/bin/python3
"""Transfer a single file by request between the connected Tasks folder and removable Arch media."""

import fcntl
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import time
from pathlib import Path

os.umask(0o077)
base = Path(__file__).resolve().parent
root = base / "Tasks" / ".arch-media"
ssh = [
    "/usr/bin/ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=6",
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=3",
    "arch",
    'exec /usr/bin/python3 "$HOME/.local/share/gemini-arch-bridge/media_files.py"',
]


def safe(p):
    f = os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")
    if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
        f.close()
        raise ValueError("Not a regular file")
    return f


def reply(p, d):
    fd, name = tempfile.mkstemp(dir=root)
    with os.fdopen(fd, "w") as f:
        json.dump(d, f)
    os.replace(name, p)


def process(inbox):
    i = inbox.stem
    receipt = root / "out" / (i + ".json")
    if not re.fullmatch("[a-f0-9]{32}", i) or os.path.lexists(receipt):
        return
    q = {}
    try:
        with safe(inbox) as source:
            request = json.loads(source.read(16001))
            if not isinstance(request, dict):
                raise ValueError("Invalid media request")
            q = request
        if q["action"] not in ("drives", "ls", "stat", "read", "get", "put", "mkdir"):
            raise ValueError("Unsupported action")
        if q.get("expires", 0) < time.time():
            raise ValueError("Request expired")
        # Use a stream for file bytes. No terminal or model has access to the SSH command.
        with tempfile.TemporaryFile(dir=base / "wake-state") as result:
            with subprocess.Popen(
                ssh, stdin=subprocess.PIPE, stdout=result, stderr=subprocess.DEVNULL
            ) as proc:
                try:
                    proc.stdin.write((json.dumps(q, ensure_ascii=True) + "\n").encode())
                    if q["action"] == "put":
                        with safe(root / (i + ".up")) as src:
                            shutil.copyfileobj(src, proc.stdin, 1024 * 1024)
                    proc.stdin.close()
                except BrokenPipeError:
                    pass
                try:
                    code = proc.wait(timeout=600)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    raise ValueError("Transfer timeout. Check remote file.")
            if code:
                raise ValueError("Arch transport interrupted. Check remote state.")
            result.seek(0)
            h = json.loads(result.readline())
            if q["action"] in ("get", "read") and "error" not in h:
                if os.fstat(result.fileno()).st_size - result.tell() != h["bytes"]:
                    raise ValueError("Incomplete read")
                fd, name = tempfile.mkstemp(dir=root)
                with os.fdopen(fd, "wb") as dst:
                    shutil.copyfileobj(result, dst, 1024 * 1024)
                os.replace(name, root / (i + ".down"))
        reply(receipt, h)
    except Exception as e:
        h = {"error": str(e)[:320]}
        reply(receipt, h)
    with open(base / "wake-state/media.jsonl", "a") as f:
        f.write(
            json.dumps(
                dict(
                    at=int(time.time()),
                    action=q.get("action"),
                    drive=q.get("drive"),
                    bytes=h.get("bytes", h.get("size")) if isinstance(h, dict) else None,
                    ok="error" not in h,
                )
            )
            + "\n"
        )
    # Only this bridge's temporary inputs, after a durable reply.
    inbox.unlink(missing_ok=True)
    (root / (i + ".up")).unlink(missing_ok=True)


if __name__ == "__main__":
    for p in [base / "Tasks", root, root / "in", root / "out"]:
        if not stat.S_ISDIR(p.lstat().st_mode) or p.resolve() != p:
            raise SystemExit("Invalid queue")
    with open(base / "wake-state/media.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit()
        for f in sorted((root / "in").glob("*.json")):
            process(f)
