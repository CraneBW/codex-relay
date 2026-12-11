"""Measure MCP results from dispatch through approval using an isolated executor."""
import argparse
import json
from pathlib import Path
import subprocess

import probe


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def measure(client, tool, args, encoder, receipt_fields=()):
    params = {"name": tool, "arguments": client.scoped_args(tool, args, probe.ORIGIN)}
    reply = client.req("tools/call", params)
    assert not reply.get("isError"), reply
    body = reply["structuredContent"]
    structured = compact(body)
    text = "".join(item["text"] for item in reply["content"] if item["type"] == "text")
    result = {"structuredBytes": len(structured.encode()), "textBytes": len(text.encode()),
              "duplicatedText": text == structured, "fields": sorted(body)}
    if encoder:
        result["structuredEstimatedTokens"] = len(encoder.encode_ordinary(structured))
    if receipt_fields:
        projected = compact({key: body[key] for key in receipt_fields if body.get(key) is not None})
        result["candidateFieldProjectionBytes"] = len(projected.encode())
        if encoder:
            result["candidateFieldProjectionEstimatedTokens"] = len(encoder.encode_ordinary(projected))
    return body, result


def run(checkout, encoder, plugin_entry):
    probe.ROOT = checkout
    probe.ENV["CODEX_RELAY_CODEX"] = str(Path(__file__).resolve().with_name("fake_codex.py"))
    rows = {}
    worker, client = probe.start_worker(checkout), None
    try:
        launcher, extra_env = probe.plugin_entry(checkout) if plugin_entry else (None, None)
        client = probe.MCP(launcher=launcher, extra_env=extra_env)
        dispatch, rows["dispatch"] = measure(client, "relay_dispatch", {
            "title": "核对测试标识", "goal": "只读核查测试标识。", "requestKey": "fixture-receipt-1", "mode": "read",
        }, encoder, ("id", "status", "host", "executionCwd", "sessionName", "current"))
        assert dispatch["executionCwd"] == str(probe.PROJECT)
        assert dispatch["sessionName"].startswith("反重力派出_")
        task = dispatch["id"]
        probe.notice(task, timeout=12)
        inspected, rows["inspection"] = measure(client, "relay_inspect", {"id": task}, encoder)
        event = inspected["noticeId"]
        reviewed, rows["review"] = measure(client, "relay_inspect", {
            "id": task, "review": True, "expectedNotice": event,
        }, encoder)
        assert reviewed["result"]["evidence"] == "测试证据"
        accepted, rows["accept"] = measure(client, "relay_control", {
            "id": task, "action": "accept", "note": "核对了测试标识和交付证据。", "expectedNotice": event,
        }, encoder, ("id", "status", "noticeId", "mergeStatus", "mergeError", "current"))
        assert accepted["id"] == task and accepted["status"] == "done"
    finally:
        if client:
            client.close()
        worker.terminate()
        worker.wait(timeout=12)
    return {"revision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=checkout, text=True).strip(),
            "pluginEntry": plugin_entry, "estimateEncoding": encoder.name if encoder else None, "phases": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, required=True)
    parser.add_argument("--encoding", help="Optional tiktoken encoding for estimates")
    parser.add_argument("--plugin-entry", action="store_true", help="Use the command declared by the Antigravity plugin")
    args = parser.parse_args()
    encoder = None
    if args.encoding:
        import tiktoken
        encoder = tiktoken.get_encoding(args.encoding)
    print(json.dumps(run(args.checkout.resolve(), encoder, args.plugin_entry), ensure_ascii=False, indent=2))
