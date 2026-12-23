#!/usr/bin/python3
"""One file request for a mounted removable volume owned by the current Arch user."""

import ctypes
import hashlib
import json
import os
import pwd
import re
import stat
import subprocess
import sys
import uuid
from pathlib import Path

os.umask(0o077)
ROOT = Path("/run/media") / pwd.getpwuid(os.getuid()).pw_name
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def check(ok, msg):
    if not ok:
        raise ValueError(msg)


def output(data):
    print(json.dumps(data, ensure_ascii=True), flush=True)


def mountid(fd):
    return re.search(r"mnt_id:\s*(\d+)", Path("/proc/self/fdinfo/" + str(fd)).read_text()).group(1)


def drives():
    disks = json.loads(
        subprocess.check_output(
            ["/usr/bin/lsblk", "-blJ", "-o", "PATH,SIZE,RM,RO,TYPE,PKNAME,TRAN,FSTYPE,MAJ:MIN,MOUNTPOINT"]
        )
    )["blockdevices"]
    result = {}
    for disk in disks:
        if not disk["mountpoint"] or not disk["rm"] or disk["type"] not in ("part", "disk"):
            continue
        p = Path(disk["mountpoint"])
        if p.parent != ROOT or p.resolve() != p or not p.is_mount():
            continue
        fd = os.open(p, DIR)
        try:
            dev = os.fstat(fd).st_dev
            if disk["maj:min"] != f"{os.major(dev)}:{os.minor(dev)}":
                continue
            if not os.access(p, os.R_OK):
                continue
            capacity = os.fstatvfs(fd)
            result[p.name] = dict(
                name=p.name,
                availableBytes=capacity.f_bavail * capacity.f_frsize,
                size=disk["size"],
                fs=disk["fstype"],
                mountId=mountid(fd),
                writable=not disk["ro"] and os.access(p, os.W_OK),
            )
        finally:
            os.close(fd)
    return result


def meta(s):
    typ = "file" if stat.S_ISREG(s.st_mode) else "directory" if stat.S_ISDIR(s.st_mode) else "other"
    return {
        "type": typ,
        "size": s.st_size,
        "version": f"{s.st_dev:x}-{s.st_ino:x}-{s.st_size:x}-{s.st_mtime_ns:x}-{s.st_ctime_ns:x}",
    }


def parts(s):
    check(type(s) is str and len(s) < 4096 and not any(ord(c) < 32 for c in s), "Bad path")
    v = s.rstrip("/").split("/") if s else []
    check(all(x not in ("", ".", "..") for x in v), "Relative card path required")
    return v


def info(fd, n):
    return meta(os.stat(n, dir_fd=fd, follow_symlinks=False))


def run(q):
    a = q["action"]
    vol = drives()
    if a == "drives":
        output(list(vol.values()))
        return
    name = q["drive"]
    check(name in vol, "Card is not mounted")
    d = vol[name]
    ps = parts(q.get("path", ""))
    if a in ("put", "mkdir"):
        check(
            d["writable"] and q.get("mountId") == d["mountId"], "Card changed or read-only. Refresh drives."
        )
    fd = os.open(ROOT / name, DIR)
    check(mountid(fd) == d["mountId"], "Card changed")
    for sub in ps if a == "ls" else ps[:-1]:
        nxt = os.open(sub, DIR, dir_fd=fd)
        os.close(fd)
        fd = nxt
        check(mountid(fd) == d["mountId"], "Nested mount refused")
    if a == "ls":
        names = sorted(os.listdir(fd))
        pos = q.get("offset", 0)
        check(type(pos) is int and pos >= 0, "Invalid offset")
        items = [dict(name=n, **info(fd, n)) for n in names[pos : pos + 200]]
        output(dict(drive=name, items=items, nextOffset=pos + 200 if len(names) > pos + 200 else None))
        return
    check(ps, "File name required")
    n = ps[-1]
    if a == "mkdir":
        os.mkdir(n, 0o700, dir_fd=fd)
        output(info(fd, n))
        return
    if a == "stat":
        output(info(fd, n))
        return
    if a in ("get", "read"):
        f = os.open(n, FILE, dir_fd=fd)
        s = os.fstat(f)
        check(stat.S_ISREG(s.st_mode) and mountid(f) == d["mountId"], "Regular card file required")
        start = q.get("offset", 0)
        length = q.get("length")
        check(type(start) is int and 0 <= start <= s.st_size, "Invalid offset")
        if length is None:
            length = s.st_size - start
        check(type(length) is int and length >= 0, "Invalid length")
        length = min(length, s.st_size - start)
        os.lseek(f, start, 0)
        output(dict(**meta(s), bytes=length, offset=start))
        while length:
            block = os.read(f, min(1048576, length))
            check(block, "Short read")
            sys.stdout.buffer.write(block)
            length -= len(block)
        return
    check(a == "put", "Unsupported action")
    length = q["size"]
    check(type(length) is int and length >= 0, "Bad length")

    def validate():
        try:
            prev = info(fd, n)
        except FileNotFoundError:
            check(not q.get("replace"), "Replacement target missing")
            return False
        check(
            prev["type"] == "file" and prev["version"] == q.get("replace"),
            "File exists or changed. Check stat and authorized --replace version.",
        )
        return True

    validate()
    tmp = ".gemini-" + uuid.uuid4().hex + ".part"
    f = os.open(tmp, os.O_WRONLY | os.O_NOFOLLOW | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
    try:
        digest = hashlib.sha256()
        with os.fdopen(f, "wb") as w:
            while length:
                b = sys.stdin.buffer.read(min(length, 1048576))
                check(b, "Short upload")
                w.write(b)
                digest.update(b)
                length -= len(b)
            check(digest.hexdigest() == q["sha256"], "Incomplete transfer")
            w.flush()
            os.fsync(w.fileno())
        if validate():
            os.replace(tmp, n, src_dir_fd=fd, dst_dir_fd=fd)
        else:
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.renameat2(fd, os.fsencode(tmp), fd, os.fsencode(n), 1) != 0:
                err = ctypes.get_errno()
                raise OSError(err, os.strerror(err))
        os.fsync(fd)
        output(dict(**info(fd, n), sha256=digest.hexdigest()))
    finally:
        try:
            os.unlink(tmp, dir_fd=fd)
        except FileNotFoundError:
            pass


if __name__ == "__main__":
    try:
        run(json.loads(sys.stdin.buffer.readline(32769)))
    except Exception as e:
        output({"error": str(e)[:350]})
