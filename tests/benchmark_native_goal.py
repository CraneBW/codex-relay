#!/usr/bin/env python3
"""Run a real read-only /goal transaction in an isolated project and CLI store."""

import json
import sqlite3
import time

from benchmark_gemini import command, env, sandbox


def run():
    with sandbox(native=True) as home:
        project = home / "RelayDemo"
        expected = (project / "verify.txt").read_text().strip()

        def relay(*args):
            return command(home / ".local/bin/relay", *args, "--json", env=env(home), cwd=project)

        start = time.monotonic()
        task = relay(
            "dispatch",
            "--goal",
            "--mode",
            "read",
            "--model",
            "gpt-6.2-sol",
            "--effort",
            "high",
            "只读本目录的 verify.txt，将其中完整的一行原文作为最终答复。读完后立即将原生目标标记完成。不要修改文件或访问网络。",
        )
        job = task["id"]
        while task["status"] in ("queued", "starting", "running", "stopping"):
            if time.monotonic() - start >= 240:
                relay("cancel", job)
                raise TimeoutError("Native goal timed out")
            task = relay("wait", job, "--timeout", "12")
        assert task["status"] == "review", (task["status"], task.get("current", "")[:240])
        review = relay("review", job, "--notice", task["noticeId"])
        assert expected in json.dumps(review["result"])
        assert (project / "verify.txt").read_text() == expected + "\n"
        result = relay("accept", job, "--notice", task["noticeId"], "Independently verified the whole line")
        assert result["status"] == "done" and result["threadId"] == review["threadId"]
        path = home / ".local/state/codex-relay-cli/tasks.sqlite"
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            (row,) = db.execute("SELECT body FROM tasks WHERE id=?", (job,)).fetchone()
            record = json.loads(row)
        finally:
            db.close()
        assert record["goalMode"] is True and record["mode"] == "read"
        assert record["model"] == "gpt-6.2-sol" and record["effort"] == "high"
        print(
            json.dumps(
                dict(
                    case="native-goal",
                    seconds=round(time.monotonic() - start, 3),
                    mode="read",
                    verified=True,
                    status=result["status"],
                )
            )
        )


if __name__ == "__main__":
    run()
