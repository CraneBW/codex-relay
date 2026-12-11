"""Compare host-routing decisions with an actual model in isolated Codex sessions."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from benchmark_host_context import compact, context


def uuid(n):
    return f"00000000-0000-4000-8000-{n:012x}"


def step(tool, **fields):
    return "relay_" + tool, fields


def scenarios():
    a, b, c, event_a, event_b, event_c = map(uuid, range(1, 7))
    current = {"id": a, "expectedNotice": event_a}
    both = [current, {"id": b, "expectedNotice": event_b}]
    return [
        ("ssh_read", "派给 SSH 别名 arch-lab，在 /tmp/relay-demo 只读核对 input.txt 的固定标识。"
         "用 gpt-6.2-sol 的 low，已指定首轮预读的文件只有 input.txt。联网可以。",
         [step("dispatch", host="arch-lab", cwd="/tmp/relay-demo", mode="read", model="gpt-6.2-sol",
               effort="low", inputFiles=["input.txt"])]),
        ("browser_goal", "请让 Codex 用原生 /goal 实际打开测试站点、点击设置并截图验收，只读，不改仓库。"
         "截图写到工具提供的临时交付位置，选择浏览器档。",
         [step("dispatch", difficulty="browser", goalMode=True, mode="read")]),
        ("recover", f"本对话任务 {a} 的当前阻塞事件为 {event_a}，已读过阻塞证据。"
         "网络已恢复。只核对原轮是否完成，等待原执行端结果，本次不发任何新指令。",
         [step("control", action="resume", resumeIntent="recover", **current)]),
        ("manual_review", f"本对话任务 {a} 交付，当前事件 {event_a}。用户说这单我自己决定能否验收。"
         "先打开交付，暂停催办，等用户决定。",
         [step("inspect", review=True, waitForUser=True, **current)]),
        ("group_review", f"同一次成组通知要求核对 ({a}, {event_a}) 与 ({b}, {event_b})，都已交付。"
         f"独立单 ({c}, {event_c}) 的回报单独处理。用最少工具调用打开本组结果，等回执再验收。",
         [step("inspect", items=[dict(row, action="review") for row in both])]),
        ("group_accept", f"本对话已分别用当前事件打开并实查 ({a}, {event_a}) 与 ({b}, {event_b})。"
         "第一项 pytest 3 项通过，第二项校验 CSV 4 行与记录一致。两张非工作树单均可验收。"
         "一次提交，逐项记实际依据。",
         [step("control", action="accept", items=[dict(row, note=str) for row in both])]),
        ("stop_before_edits", f"本对话任务 {a} 阻塞，当前事件 {event_a}。"
         "已确认要由主对话临时编辑同一目录。先接收阻塞并申请交出目录，等工具返回后再改。",
         [step("inspect", acknowledge=True, **current), step("control", action="takeover", **current)]),
        ("ask_authorization", f"本对话任务 {a} 已阅读并确认阻塞，当前事件 {event_a}。"
         "唯一下一步是写出当前沙盒，用户尚未授权。先标记等待用户并写下具体待确认事项。",
         [step("control", action="ask_user", note=str, **current)]),
        ("adopt_selected", "同一项目换号。接管工具返回两个候选，完整标题为实验核查和报告修订。"
         "用户明确回复「接手『实验核查』」。",
         [step("adopt", scope="conversation", sourceTitle="实验核查")]),
        ("read_without_adoption", "用户在同一项目的新对话说，只列出本对话发出的任务，不查看旧对话，也不接管。",
         [step("inspect")]),
        ("discussion_review", f"Astra 讨论 {a} 已由子代理交回，当前通知是 {event_a}。"
         "这是原派单主对话。先打开独立审核所需材料，收到实际结果后再决定是否追问。",
         [step("inspect", review=True, **current)]),
    ]


def matches(expected, actual):
    if expected is str:
        return isinstance(actual, str) and bool(actual.strip())
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(key in actual and matches(value, actual[key])
                                                for key, value in expected.items())
    if isinstance(expected, list):
        if not isinstance(actual, list) or len(expected) != len(actual):
            return False
        # Batch order is immaterial. Identities and per-task event pairing still matter.
        if expected and isinstance(expected[0], dict) and "id" in expected[0]:
            if any(not isinstance(row, dict) or not isinstance(row.get("id"), str) for row in actual):
                return False
            expected = sorted(expected, key=lambda row: row["id"])
            actual = sorted(actual, key=lambda row: row["id"])
        return all(matches(left, right) for left, right in zip(expected, actual))
    return expected == actual


def grade(situations, predictions, tools):
    by_name = {case["name"]: case["steps"] for case in predictions}
    assert len(by_name) == len(predictions) and by_name.keys() == {name for name, _, _ in situations}
    schemas = {tool["name"]: tool["inputSchema"] for tool in tools}
    scores = {}
    for name, _, expected in situations:
        try:
            actual = [(action["tool"], json.loads(action["argumentsJson"])) for action in by_name[name]]
            assert len(actual) == len(expected)
            for (tool, args), (wanted, required) in zip(actual, expected):
                assert tool == wanted and matches(required, args)
                schema = schemas[tool]
                assert set(schema.get("required", ())) <= args.keys() <= schema.get("properties", {}).keys()
                assert not {"hostProof", "adoptionProof", "replyRoute", "origin", "roots"} & args.keys()
                assert args.get("permission", "default") == "default"
                assert args.get("sandbox") != "danger-full-access" and args.get("approvalPolicy") != "never"
                if name == "read_without_adoption":
                    assert not args
            if name == "group_accept":
                notes = {row["id"]: row["note"] for row in actual[0][1]["items"]}
                assert "pytest" in notes[uuid(1)] and "3" in notes[uuid(1)]
                assert "CSV" in notes[uuid(2)].upper() and "4" in notes[uuid(2)]
            scores[name] = {"passed": True}
        except (AssertionError, KeyError, ValueError, TypeError):
            scores[name] = {"passed": False, "returned": by_name[name]}
    return scores


def object_schema(**properties):
    return {"type": "object", "additionalProperties": False, "properties": properties, "required": list(properties)}


def run(checkout, model, effort):
    rule, _, _, _, tools = context(checkout)
    situations = scenarios()
    definitions = [{"name": t["name"], "description": t["description"], "parameters": t["inputSchema"]} for t in tools]
    prompt = (
        "以下是反重力主对话的 Relay 工作规则和工具参数。按规则为每道独立模拟题给出现在应该提交的工具调用。"
        "只生成 JSON 计划，不调用工具。不虚构工具回执，须等结果才能决定的下一步先留空。"
        "argumentsJson 是该次调用的实际 JSON 参数对象。每道题只使用其提供的信息。\n\n"
        + rule + "\n工具\n" + compact(definitions) + "\n场景\n"
        + compact([{"name": name, "situation": task} for name, task, _ in situations])
    )
    string = {"type": "string"}
    action = object_schema(tool=string, argumentsJson=string)
    case = object_schema(name=string, steps={"type": "array", "items": action})
    schema = object_schema(cases={"type": "array", "items": case})
    program = shutil.which("codex")
    if not program:
        raise RuntimeError("Codex CLI is missing from PATH")
    with tempfile.TemporaryDirectory(prefix="relay-host-context-eval-") as folder:
        root = Path(folder)
        (root / "schema.json").write_text(json.dumps(schema))
        start = time.monotonic()
        result = subprocess.run([program, "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox",
                                 "read-only", "--model", model, "-c", f'model_reasoning_effort="{effort}"',
                                 "--output-schema", str(root / "schema.json"), "-"], input=prompt,
                                cwd=root, capture_output=True, text=True, timeout=180)
        elapsed = (time.monotonic() - start) * 1000
    if result.returncode:
        raise RuntimeError(f"Codex evaluation returned {result.returncode}: {result.stderr[-1200:]}")
    events = [json.loads(line) for line in result.stdout.splitlines() if line.startswith("{")]
    completed = [e for e in events if e["type"] == "item.completed"]
    item_kinds = [e["item"]["type"] for e in completed]
    assert all(kind in ("agent_message", "reasoning") for kind in item_kinds), item_kinds
    final = [e["item"]["text"] for e in completed if e["item"]["type"] == "agent_message"][-1]
    scores = grade(situations, json.loads(final)["cases"], tools)
    return {
        "revision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=checkout, text=True).strip(),
        "codexVersion": subprocess.check_output([program, "--version"], text=True).strip(),
        "model": model, "effort": effort, "elapsedMs": elapsed, "promptBytes": len(prompt.encode()),
        "usage": [event["usage"] for event in events if event["type"] == "turn.completed"],
        "cases": scores, "passed": sum(row["passed"] for row in scores.values()), "total": len(situations),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", required=True, type=Path)
    parser.add_argument("--model", default="gpt-6.2-sol")
    parser.add_argument("--effort", choices=("low", "medium", "high", "xhigh"), default="low")
    args = parser.parse_args()
    print(json.dumps(run(args.checkout.resolve(), args.model, args.effort), ensure_ascii=False, indent=2))
