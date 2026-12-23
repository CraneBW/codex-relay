#!/usr/bin/python3
"""Manual inbox for older project and transfer requests. Uses files in Tasks only."""

import argparse
import hashlib
import json
import os
import re
import stat
import sys
import tempfile
import time
from pathlib import Path

os.umask(0o077)
ROOT = Path(__file__).resolve().parent
OFFLINE = "__OFFLINE_ALIAS__"
FINAL = {"completed", "accepted", "failed", "interrupted", "rejected"}
CONTRACT = json.loads((ROOT / "relay_contract.json").read_text())
LIMIT = CONTRACT["inboxBytes"]
ID = re.compile("[a-z0-9][a-z0-9-]{0,54}")


def strict_json(data):
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError("JSON 字段重复")
        return obj

    obj = json.loads(data, object_pairs_hook=unique)
    if not isinstance(obj, dict):
        raise ValueError("需要 JSON 对象")
    return obj


def path_for(folder, job):
    directory = ROOT / folder
    if not ID.fullmatch(job) or not stat.S_ISDIR(directory.lstat().st_mode):
        raise ValueError("任务 ID 或目录无效")
    return directory / (job + ".json")


def read(path, limit=None):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        s = os.fstat(f.fileno())
        if not stat.S_ISREG(s.st_mode) or (limit and s.st_size > limit):
            raise ValueError("文件类型或长度错误")
        return f.read()


def submit(job, req):
    project, action = req.get("project"), req.get("action")
    if project != OFFLINE and not re.fullmatch("meeting-[0-9]{4}", str(project)):
        raise ValueError("项目未登记")
    if action not in (
        "verify",
        "dispatch",
        "accept",
        "read",
        "relay_inspect",
        "relay_adopt",
        "relay_accept",
        "relay_resume",
        "relay_recover",
        "relay_ask_user",
    ):
        raise ValueError("操作未登记")
    if action == "dispatch":
        prompt = req.get("prompt")
        if req.get("mode") not in (("read", "write") if project == OFFLINE else ("write",)):
            raise ValueError("请明确指定已授权的读写模式")
        maximum = CONTRACT["limits"]["dispatch"]
        if (
            not isinstance(prompt, str)
            or not prompt.strip()
            or "\0" in prompt
            or len(prompt.encode("utf-16-le")) // 2 > maximum
        ):
            raise ValueError(f"正文长度应为 1 到 {maximum} 个 UTF-16 代码单元")
    path = path_for("inbox", job)
    data = (json.dumps(req, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode()
    if len(data) > LIMIT:
        raise ValueError(f"请求超过 {LIMIT} 字节")
    if os.path.lexists(path_for("results", job)) and not os.path.lexists(path):
        raise ValueError("该 ID 已有历史回执，请换新 ID")
    with tempfile.NamedTemporaryFile("wb", dir=path.parent, prefix=".", delete=False) as temp:
        try:
            temp.write(data)
            temp.flush()
            os.fsync(temp.fileno())
            # Publish a complete request; two concurrent submissions never overwrite each other.
            try:
                os.link(temp.name, path)
            except FileExistsError:
                prior = read(path, LIMIT)
                if strict_json(prior) != req:
                    raise ValueError("原任务内容不同，请核对 ID")
                return prior
        finally:
            Path(temp.name).unlink(missing_ok=True)
    return data


def receipt(job, raw, wait):
    end = time.monotonic() + wait
    while True:
        try:
            record = strict_json(read(path_for("results", job)))
        except FileNotFoundError:
            record = {"id": job, "status": "submitted"}
        if record.get("id") != job or record.get("request_hash") not in (
            None,
            hashlib.sha256(raw).hexdigest(),
        ):
            raise ValueError("回执与原请求不符")
        left = end - time.monotonic()
        if record.get("status") in FINAL or left <= 0:
            if record.get("action") == "dispatch" and record.get(
                "summary_truncated", len(record.get("summary", "")) >= 12000
            ):
                record["next"] = (
                    "用 python3 relay.py read 原任务ID --offset 0 --wait 40 沿 nextOffset 读到 null，再核验。"
                )
            return record
        time.sleep(min(left, 1))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["verify", "dispatch", "submit", "status", "wait", "read"])
    parser.add_argument("id")
    parser.add_argument("text", nargs="?")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--read", action="store_true")
    modes.add_argument("--write", action="store_true")
    parser.add_argument("--wait", type=int)
    parser.add_argument("--offset", type=int)
    args = parser.parse_intermixed_args()
    wait = args.wait if args.wait is not None else (120 if args.action == "wait" else 0)
    if not 0 <= wait <= 86400:
        parser.error("等待秒数须为 0 到 86400")
    if (args.read or args.write) != (args.action == "dispatch"):
        parser.error("仅 dispatch 需要指定 --read 或 --write")
    if args.offset is not None and (args.action != "read" or args.offset < 0):
        parser.error("仅 read 支持非负 --offset")
    if args.text is not None and args.action not in ("dispatch", "submit"):
        parser.error("该操作无需正文")
    job = args.id
    if args.action in ("status", "wait", "read"):
        raw = read(path_for("inbox", job), LIMIT)
        if args.action == "read":
            original = receipt(job, raw, 0)
            if original.get("action") != "dispatch" or original.get("status") not in (
                "completed",
                "accepted",
                "failed",
            ):
                parser.error("请先取得派单原始回执")
            req = dict(
                project=original["project"],
                action="read",
                target=job,
                finished_at=original["finished_at"],
                offset=args.offset or 0,
            )
            job = "reply-" + hashlib.sha256(json.dumps(req, sort_keys=True).encode()).hexdigest()[:40]
            raw = submit(job, req)
    elif args.action == "verify":
        raw = submit(job, dict(project=OFFLINE, action="verify"))
    else:
        text = sys.stdin.read(LIMIT + 1) if args.text == "-" else args.text
        if not text:
            parser.error("请输入任务或完整 JSON")
        req = (
            strict_json(text)
            if args.action == "submit"
            else dict(project=OFFLINE, action="dispatch", mode="write" if args.write else "read", prompt=text)
        )
        raw = submit(job, req)
    result = receipt(job, raw, wait)
    print(json.dumps(result, ensure_ascii=False))
    return int(result.get("status") in ("failed", "rejected", "interrupted"))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (KeyError, ValueError, TypeError, OSError) as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)
