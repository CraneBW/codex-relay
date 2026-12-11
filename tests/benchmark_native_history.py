"""Check recovery APIs against the installed Codex CLI with an isolated model fixture."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

from benchmark_native_start import AppServer
from benchmark_prompt_wire import MARKER, run
import probe

RECOVER = r"""
import assert from 'node:assert/strict';
import { Codex, outcome } from './src/codex.mjs';
import { findOriginalTurn } from './src/supervisor/recovery.mjs';
const [workspace, threadId, expectedId, marker, evidence] = process.argv.slice(1);
const rpc = new Codex(workspace, () => {}, () => {});
try {
  await rpc.init();
  const resumed = await rpc.request('thread/resume', { threadId, cwd:workspace,
    excludeTurns:true, sandbox:'read-only', approvalPolicy:'never' });
  assert.equal(resumed.thread.id, threadId);
  const methods = [];
  let replies = 0;
  const measured = { async request(method, args) {
    methods.push(method);
    const reply = await rpc.request(method, args);
    replies += Buffer.byteLength(JSON.stringify(reply));
    return reply;
  } };
  const start = performance.now();
  const result = await findOriginalTurn(measured, { threadId }, marker);
  const elapsedMs = performance.now() - start;
  assert.equal(result?.id, expectedId);
  assert.equal(result.status, 'completed');
  assert.equal(outcome(result.items.filter(item => item.type === 'agentMessage').at(-1)?.text)?.evidence, evidence);
  console.log(JSON.stringify({ methods, replyPayloadBytes:replies, elapsedMs, exactEvidence:true }));
} finally { await rpc.close(); }
"""


def payload_bytes(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())


async def inspect_history(program, thread_id, model):
    app = await AppServer.open(program, probe.PROJECT)
    views, item_views = {}, {}
    title = "Relay native history probe"
    try:
        for mode in ("notLoaded", "summary", "full"):
            response = await app.call("thread/turns/list", {"threadId": thread_id, "itemsView": mode,
                                      "sortDirection": "asc", "limit": 1})
            turn, = response["data"]
            assert turn["status"] == "completed" and turn.get("itemsView") == mode
            users = [part["text"] for item in turn["items"] if item["type"] == "userMessage"
                     for part in item["content"] if part["type"] == "text"]
            views[mode] = {
                "bytes": payload_bytes(response),
                "itemTypes": [item["type"] for item in turn["items"]],
                "hasRunMarker": any(text.startswith("[codex-relay:") for text in users),
            }
        assert views["summary"]["hasRunMarker"] and not views["notLoaded"]["itemTypes"]
        assert "commandExecution" in views["full"]["itemTypes"]
        for label, options in (("plain", {}), ("deferred", {"deferOutput": {"commandExecution": True, "mcpToolCall": True}})):
            response = await app.call("thread/items/list", {"threadId": thread_id, "turnId": turn["id"],
                                      "sortDirection": "asc", "limit": 100, **options})
            entries = response["data"]
            assert all(entry["turnId"] == turn["id"] for entry in entries)
            answers = [entry["item"]["text"] for entry in entries if entry["item"]["type"] == "agentMessage"]
            assert MARKER in answers[-1]
            item_views[label] = {"bytes": payload_bytes(response), "outputDeferred": [
                entry["item"]["type"] for entry in entries if entry.get("outputDeferred")]}
        assert "commandExecution" in item_views["deferred"]["outputDeferred"]

        injected = (await app.call("thread/start", {"cwd": str(probe.PROJECT), "model": model, "sandbox": "read-only",
                                                    "approvalPolicy": "never", "ephemeral": False}))["thread"]["id"]
        await app.call("thread/name/set", {"threadId": injected, "name": title})
        await app.call("thread/inject_items", {"threadId": injected, "items": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Relay test request"}]},
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Relay test evidence"}]},
        ]})
        injected_turns = (await app.call("thread/read", {"threadId": injected, "includeTurns": True}))["thread"]["turns"]
    finally:
        await app.close()
    after = await AppServer.open(program, probe.PROJECT)
    try:
        sources = ["cli", "vscode", "exec", "appServer", "unknown"]
        entries = (await after.call("thread/list", {"cwd": str(probe.PROJECT),
                                    "modelProviders": [], "sourceKinds": sources}))["data"]
        assert any(entry["id"] == thread_id for entry in entries)
        named = any(entry["id"] == injected and entry.get("name") == title for entry in entries)
        injected_rollout = any(injected in path.name for path in Path(os.environ["CODEX_HOME"]).glob("sessions/**/*.jsonl"))
    finally:
        await after.close()
    return {"views": views, "selectedTurn": item_views, "injectionWithNoNativeTurn": {
        "visibleTurns": len(injected_turns), "rolloutPresent": injected_rollout, "namedInListAfterRestart": named}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", required=True, type=Path)
    parser.add_argument("--compare-checkout", type=Path)
    parser.add_argument("--model", default="gpt-6.2-sol")
    parser.add_argument("--fixture-bytes", type=int, default=65536)
    opts = parser.parse_args()
    if not 0 <= opts.fixture_bytes <= 128 * 1024:
        parser.error("fixture-bytes must be within 128 KiB")
    program = shutil.which("codex")
    if not program:
        parser.error("Codex CLI is missing from PATH")
    opts.checkout = opts.checkout.resolve()
    sample = run(opts.checkout, opts.model, 1, None, [], True, False, followups=3, input_bytes=opts.fixture_bytes)
    home = Path(probe.ENV["CODEX_HOME"])
    rollout, = (home / "sessions").glob("**/*.jsonl")
    text = rollout.read_text()
    records = [json.loads(line) for line in text.splitlines()]
    thread_id = records[0]["payload"]["id"]
    turn_ids = [r["payload"]["turn_id"] for r in records if r["type"] == "event_msg" and
                r["payload"]["type"] == "task_started"]
    marker = re.search(r"\[codex-relay:[0-9a-f-]{36}\]", text)
    assert marker
    assert len(turn_ids) == 4 and len(set(turn_ids)) == 4, turn_ids
    os.environ["CODEX_HOME"] = str(home)
    observation = asyncio.run(inspect_history(program, thread_id, opts.model))
    observations = []
    for checkout in (opts.compare_checkout, opts.checkout):
        if checkout is None:
            continue
        revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=checkout, text=True).strip()
        recovered = subprocess.check_output([
            "node", "--disable-warning=ExperimentalWarning", "--input-type=module", "--eval", RECOVER,
            str(probe.PROJECT), thread_id, turn_ids[0], marker.group(), MARKER,
        ], cwd=checkout, env=dict(os.environ, CODEX_RELAY_CODEX=program), timeout=45)
        observations.append({"revision": revision, **json.loads(recovered)})
    print(json.dumps({"revision": sample["revision"], "codexVersion": sample["codexVersion"],
                      "fixtureBytes": (probe.PROJECT / "input.txt").stat().st_size,
                      "recoveredOlderTurn": observations, **observation}, indent=2))


if __name__ == "__main__":
    main()
