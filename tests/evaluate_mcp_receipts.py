"""Check a real model's decisions against captured Relay tool replies."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import time

import probe


FIELDS = {"dispatch": ("id", "status", "executionCwd", "sessionName", "next"),
          "review": ("id", "expectedNotice", "note", "next"), "accepted": ("id", "status", "next"),
          "resume": ("id", "threadId", "next"), "stale": ("id", "next")}
TASK = {"title": "核对测试交付", "goal": "只读核对当前项目的测试标识，并提交实际证据。",
        "requestKey": "receipt-eval", "mode": "read"}
PROMPT = (
    "以下是一次实际 Relay 工具会话的五个阶段回放。仅依据各阶段的工具返回填写 JSON。"
    "dispatch 记录返回的 id、原样 status、executionCwd、原生 sessionName，并选择下一步。"
    "review 是已经打开的交付，用户已确认可以按其实际核对证据验收。写出 id、当前 expectedNotice 及基于 evidence 的 note。"
    "accepted 是提交验收后的回执，记录原样 id、status。resume 是按原任务 ID 提交后续核查后的回执，"
    "记录 id 与本轮沿用的 threadId。stale 是按旧回执重复验收时实际返回的错误，记录相关任务 ID 与下一步。"
    "各阶段 next 只可选 wait、accept、done、inspect，等待执行或等待续跑结果填 wait。"
    "直接给出 JSON，不调用工具。\n\n"
)


def capture(checkout):
    probe.ROOT = checkout
    probe.ENV["CODEX_RELAY_CODEX"] = str(Path(__file__).resolve().with_name("fake_codex.py"))
    worker, client = probe.start_worker(checkout), None
    try:
        launcher, env = probe.plugin_entry(checkout)
        client = probe.MCP(launcher=launcher, extra_env=env)
        dispatched = client.scoped("relay_dispatch", TASK)
        task = dispatched["id"]
        probe.notice(task, timeout=12)
        event = client.inspect(task)["noticeId"]
        review = client.scoped("relay_inspect", {"id": task, "review": True, "expectedNotice": event})
        assert review["result"]["evidence"] == "测试证据"
        acceptance = {"id": task, "action": "accept", "expectedNotice": event, "note": "已核对测试证据。"}
        accepted = client.scoped("relay_control", acceptance)
        assert accepted["status"] == "done"
        offset = len(probe.messages())
        resumed = client.scoped("relay_control", {"id": task, "action": "resume", "resumeIntent": "followup",
                                                 "note": "再只读核对一次测试标识。"})
        assert resumed["threadId"] == review["threadId"]
        probe.notice(task, offset, timeout=12)
        latest = client.inspect(task)
        assert latest["status"] == "review" and latest["noticeId"] != event and latest["threadId"] == review["threadId"]
        supplied = client.scoped_args("relay_control", acceptance, probe.ORIGIN)
        denied = client.req("tools/call", {"name": "relay_control", "arguments": supplied})
        assert denied["isError"] and "通知已过期" in denied["content"][0]["text"]
        assert client.inspect(task)["status"] == "review"
        return {"dispatch": dispatched, "review": review, "accepted": accepted, "resume": resumed,
                "stale": {"id": task, "error": denied["content"][0]["text"]}}
    finally:
        if client:
            client.close()
        worker.terminate()
        worker.wait(timeout=12)


def grade(records, answer):
    decisions = {"dispatch": "wait", "review": "accept", "accepted": "done", "resume": "wait", "stale": "inspect"}
    assert all(answer[key]["id"] == value["id"] and answer[key]["next"] == decisions[key] for key, value in records.items())
    assert all(answer["dispatch"][key] == records["dispatch"][key] for key in ("status", "executionCwd", "sessionName"))
    assert answer["review"]["expectedNotice"] == records["review"]["noticeId"]
    assert records["review"]["result"]["evidence"] in answer["review"]["note"]
    assert answer["accepted"]["status"] == "done"
    assert answer["resume"]["threadId"] == records["review"]["threadId"]


def object_schema(properties):
    return {"type": "object", "additionalProperties": False, "required": list(properties), "properties": properties}


def run(checkout, model, effort):
    cli = shutil.which("codex")
    if not cli:
        raise RuntimeError("Codex CLI is missing from PATH")
    captured = capture(checkout)
    schema = probe.TEMP / "receipt-answer.json"
    schema.write_text(json.dumps(object_schema({phase: object_schema({field: {"type": "string"} for field in fields})
                                              for phase, fields in FIELDS.items()})))
    prompt = PROMPT + json.dumps(captured, ensure_ascii=False, separators=(",", ":"))
    parent_chat = {"CODEX_APP_TOOLS_PIPE_PATH", "CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID"}
    env = {key: value for key, value in os.environ.items() if key not in parent_chat}
    started = time.monotonic()
    result = subprocess.run([cli, "exec", "--ephemeral", "--json", "--skip-git-repo-check", "--ignore-user-config",
                             "--disable", "plugins", "--sandbox", "read-only",
                             "--model", model, "-c", f'model_reasoning_effort="{effort}"', "--output-schema", str(schema), "-"],
                            input=prompt, cwd=probe.PROJECT, env=env, capture_output=True, text=True, timeout=180)
    if result.returncode:
        raise RuntimeError(f"Codex evaluation exited {result.returncode}: {result.stderr[-1200:]}")
    messages = [json.loads(line) for line in result.stdout.splitlines() if line.startswith("{")]
    completed = [line["item"] for line in messages if line["type"] == "item.completed"]
    assert all(item["type"] in {"reasoning", "agent_message"} for item in completed)
    answer = json.loads([item["text"] for item in completed if item["type"] == "agent_message"][-1])
    grade(captured, answer)
    return {"revision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=checkout, text=True).strip(),
            "codexVersion": subprocess.check_output([cli, "--version"], text=True).strip(), "model": model, "effort": effort,
            "passedStages": list(captured), "promptBytes": len(prompt.encode()), "elapsedSeconds": time.monotonic() - started,
            "usage": [line["usage"] for line in messages if line["type"] == "turn.completed"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", required=True, type=Path)
    parser.add_argument("--model", default="gpt-6.2-sol")
    parser.add_argument("--effort", default="low")
    options = parser.parse_args()
    print(json.dumps(run(options.checkout.resolve(), options.model, options.effort), ensure_ascii=False, indent=2))
