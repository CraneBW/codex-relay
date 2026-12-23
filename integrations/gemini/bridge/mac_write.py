"""Registered offline jobs. The public name is retained for old Mac inboxes."""

import json
import os
import subprocess
import tempfile
import uuid
from pathlib import Path

from bridge import read_answer, valid_text

OFFLINE = "__OFFLINE_ALIAS__"

BRIDGE = Path(__file__).with_name("bridge.py")
ROOT = Path.home() / ".local/state/gemini-arch-bridge"
REG = ROOT / "mac-wake"


def call(action, name, data=None):
    p = subprocess.run(
        ["/usr/bin/python3", str(BRIDGE), action, name],
        input=json.dumps(data, ensure_ascii=False),
        capture_output=True,
        encoding="utf8",
        timeout=18,
    )
    if p.returncode == 75:
        raise OSError("Bridge temporarily unavailable. Check original submission.")
    if p.returncode:
        raise ValueError((p.stderr or "Bridge unavailable")[-300:])
    r = json.loads(p.stdout)
    if not r or r.get("id") != name or r.get("project") != OFFLINE:
        raise ValueError("Unexpected bridge receipt")
    if r.get("status") == "rejected":
        raise ValueError(r.get("error", "Rejected"))
    return r


def uid(name):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "mac-relay-" + OFFLINE + "/" + name))


def save(path, obj):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as f:
        try:
            json.dump(obj, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def result(r):
    status = r["status"]
    if status in ("queued", "running"):
        return status
    if status == "accepted":
        return "done"
    if (
        status == "completed"
        and r.get("verification", {}).get("passed") is True
        and r.get("codex_exit_code") == 0
        and r.get("exit_code") == 0
        and not r.get("summary", "").lstrip().upper().startswith("BLOCKED")
    ):
        return "review"
    return "blocked"


def payload(k, s, r):
    mode = s.get("mode", "write")  # oldest registry entries were write-only
    if r.get("mode", "write") != mode:
        raise ValueError("Mode mismatch")
    status = result(r)
    packet = dict(
        id=uid(k),
        project=OFFLINE,
        mode=mode,
        model=r.get("model"),
        archJob=r["id"],
        threadId=r.get("codex_thread_id"),
        status=status,
        round=s["round"],
    )
    if status in ("queued", "running"):
        return packet
    packet.update(
        noticeId=uid(r["id"] + "/" + str(r.get("finished_at"))),
        verification=r.get("verification"),
        result={"summary": r.get("summary", ""), "error": r.get("error"), "exit_code": r.get("exit_code")},
    )
    if status == "done":
        packet["acceptance"] = r.get("acceptance")
    elif status == "blocked" and r["status"] in ("failed", "interrupted") and mode == "write":
        packet["reconciliation"] = {
            "reason": "Inspect the existing changes and output before continuing.",
            "job": r["id"],
            "interrupted": r["status"] == "interrupted",
        }
    if status in ("blocked", "review") and s.get("paused") == packet["noticeId"]:
        packet.update(status="waiting_user", question=s.get("question"))
    if r.get("summary_truncated", len(r.get("summary", "")) >= 12000):
        packet["result"].update(
            replyKey=packet["noticeId"], previewOnly=True, summary=r["summary"][:600] + "…"
        )
        packet["readPages"] = [{"action": "read", "replyKey": packet["noticeId"], "offset": 0}]
    return packet


def page(job, req, out):
    offset = req["offset"]
    if (
        not out.get("result", {}).get("previewOnly")
        or req["replyKey"] != out["noticeId"]
        or type(offset) is not int
        or offset < 0
    ):
        raise ValueError("Invalid page")
    data = read_answer(job, offset)
    return dict(
        id=out["id"],
        replyKey=req["replyKey"],
        text=data[:10000],
        nextOffset=offset + 10000 if len(data) > 10000 else None,
    )


def run(req):
    k = req["key"]
    action = req["action"]
    p = REG / (k + ".json")
    REG.mkdir(parents=True, exist_ok=True, mode=0o700)
    if action == "dispatch":
        if req.get("project") != OFFLINE or req.get("mode") not in ("read", "write"):
            raise ValueError("The offline project requires an explicit mode")
        if p.exists():
            s = json.loads(p.read_bytes())
            if s["initial"] != req["text"] or s.get("mode", "write") != req["mode"]:
                raise ValueError("Task ID already in use")
        else:
            s = {"round": 1, "mode": req["mode"], "initial": req["text"], "text": req["text"]}
            save(p, s)
    else:
        s = json.loads(p.read_bytes())

    def submit():
        name = "mr-" + uid(k + "/" + str(s["round"]))
        prompt = s["text"]
        suffix = "\n如需补充或授权，首行用 BLOCKED 标注原因，并暂停。禁止写入物理设备。"
        # Keep the original request fingerprint on legacy job retries. The
        # executor now always includes this instruction outside the task text.
        if len(prompt) + len(suffix) <= 3500:
            prompt += suffix
        r = call(
            "submit",
            name,
            dict(project=OFFLINE, action="dispatch", mode=s.get("mode", "write"), prompt=prompt),
        )
        s["job"] = name
        s.pop("paused", None)
        s.pop("question", None)
        save(p, s)
        return payload(k, s, r)

    if "job" not in s:
        if action != "dispatch":
            raise OSError("Submission pending. Retry the same dispatch key.")
        return submit()
    job = s["job"]
    r = call("status", job)
    out = payload(k, s, r)
    if action in ("watch", "dispatch"):
        return out
    if action == "read":
        return page(job, req, out)
    if action in ("files", "recover"):
        raise ValueError("Offline backend. Check the original receipt and use a scoped followup.")
    if out["status"] not in ("blocked", "review", "waiting_user") or req.get("notice") != out["noticeId"]:
        raise ValueError("Stale notice")
    if action == "accept":
        if out["status"] != "review" or not valid_text(req["text"], "accept"):
            raise ValueError("Review and valid acceptance evidence required")
        ack = call(
            "submit",
            "ma-" + uid(job),
            dict(
                project=OFFLINE,
                action="accept",
                target=job,
                finished_at=r["finished_at"],
                evidence=req["text"],
            ),
        )
        target = ack["target_receipt"]
        if (
            target.get("id") != job
            or target.get("status") != "accepted"
            or target.get("acceptance", {}).get("id") != ack["id"]
        ):
            raise ValueError("Unconfirmed acceptance")
        return payload(k, s, target)
    if action == "ask_user":
        s.update(paused=out["noticeId"], question=req["text"])
        save(p, s)
        return payload(k, s, r)
    if action != "followup":
        raise ValueError("Unknown operation")
    # Every legacy round has its own deterministic, project-scoped Arch unit.
    # Persist the round only after an idempotent submission of that same unit.
    s.update(round=s["round"] + 1, text=req["text"])
    return submit()
