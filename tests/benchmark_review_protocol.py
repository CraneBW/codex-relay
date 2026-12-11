"""Measure handoff evidence at both the worker socket and the installed MCP entry."""
import argparse
from contextlib import contextmanager
import json
from pathlib import Path
import socket
from socketserver import StreamRequestHandler, ThreadingUnixStreamServer
import subprocess
from threading import Thread
import time
import uuid

import probe


@contextmanager
def observe_worker():
    directory = probe.TEMP / "observed"
    directory.mkdir(mode=0o700)
    actual = str(Path(probe.ENV["CODEX_RELAY_SOCKET_DIR"]) / "events.sock")
    frames = []

    class Tap(StreamRequestHandler):
        def handle(self):
            # This benchmark issues one request at a time on each connection.
            with socket.socket(socket.AF_UNIX) as upstream:
                upstream.connect(actual)
                with upstream.makefile("rb") as replies:
                    for line in self.rfile:
                        upstream.sendall(line)
                        reply = replies.readline()
                        if not reply:
                            return
                        request = json.loads(line)
                        frames.append((request.get("method"), len(line), len(reply), json.loads(reply).get("compact")))
                        self.wfile.write(reply)

    with ThreadingUnixStreamServer(str(directory / "events.sock"), Tap) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield directory, frames
        finally:
            server.shutdown()
            thread.join()


def run(checkout, count, encoding):
    probe.ROOT = checkout
    probe.ENV["CODEX_RELAY_CODEX"] = str(Path(__file__).resolve().with_name("fake_codex.py"))
    probe.ENV["CODEX_RELAY_REVIEW_PROMPT"] = str(checkout / "src" / "discussion-review.md")
    worker = probe.start_worker(checkout)
    reports, wire = {}, []
    try:
        with observe_worker() as (directory, frames):
            launcher, env = probe.plugin_entry(checkout)
            client = probe.MCP(launcher=launcher, extra_env={**env, "CODEX_RELAY_SOCKET_DIR": str(directory)},
                               on_frame=lambda direction, line: wire.append((direction, len(line.encode()))))
            try:
                def call(stage, tool, args, origin=probe.ORIGIN):
                    params = {"name": tool, "arguments": client.scoped_args(tool, args, origin)}
                    started = time.perf_counter_ns()
                    reply = client.req("tools/call", params)
                    elapsed = (time.perf_counter_ns() - started) / 1e6
                    assert not reply.get("isError"), reply
                    method, sent, received, compact = frames[-1]
                    assert method.split("/")[-1] in {"dispatch", "inspect", "control", "discuss"}
                    output = reply["structuredContent"]
                    payload = json.dumps(output, ensure_ascii=False, separators=(",", ":"))
                    assert reply["content"][0]["text"] == payload
                    if stage:
                        reports[stage] = {"workerRequestBytes": sent, "workerReplyBytes": received,
                                          "workerCompacted": compact is True, "mcpReplyBytes": wire[-1][1],
                                          "structuredBytes": len(payload.encode()), "callMs": elapsed}
                        if encoding:
                            reports[stage]["estimatedTokens"] = len(encoding.encode_ordinary(payload))
                    return output

                tasks = []
                for index in range(count - 1):
                    tasks.append(call("dispatch" if index == 0 else None, "relay_dispatch", {
                        "title": "核查任务 " + str(index), "requestKey": "review-size-" + str(index), "mode": "read",
                        "goal": "BLOCK needs input" if index == 1 else "QUICK verify evidence",
                    })["id"])
                tasks.append(call(None, "relay_discuss", {"title": "讨论对照方案", "requestKey": "review-size-astra",
                                  "question": "对照是否充分？", "position": "先核对日志与输入。"})["id"])
                for task in tasks:
                    probe.notice(task, timeout=15)
                views = [client.inspect(task) for task in tasks]
                assert views[-1]["kind"] == "discussion"
                operations = [{"id": view["id"], "expectedNotice": view["noticeId"],
                               "action": "review" if view["status"] == "review" else "acknowledge"} for view in views]
                first = operations[0]
                scoped = {"id": first["id"], "expectedNotice": first["expectedNotice"], "review": True}
                single = call("review", "relay_inspect", scoped)
                group = call("group", "relay_inspect", {"items": operations})
                assert group["reviewPrompt"] and len(group["tasks"]) == count
                for view, entry in zip(views, group["tasks"]):
                    assert entry["id"] == view["id"] and "error" not in entry
                    task = entry["task"]
                    assert task["status"] == view["status"] and task["noticeId"] == view["noticeId"]
                    assert task["result"] == view["result"] and task["executionCwd"] == view["executionCwd"]
                    assert task["permission"] == view["permission"]
                detail = call("full", "relay_inspect", {"id": tasks[0], "include": ["full"]})
                assert detail["result"] == single["result"] and "usage" in detail and "events" in detail
                assert detail["noticeId"] == single["noticeId"] and single["handoffState"] == "started"
                # A batch still returns a per-item error for a stale event.
                mixed = call(None, "relay_inspect", {"items": [first, {**operations[-1], "expectedNotice": str(uuid.uuid4())}]})
                assert mixed["tasks"][0]["task"]["noticeId"] == first["expectedNotice"]
                assert "通知已过期" in mixed["tasks"][1]["error"] and "reviewPrompt" not in mixed
                accepted = call("accept", "relay_control", {**{k: scoped[k] for k in ("id", "expectedNotice")},
                                 "action": "accept", "note": "已核对测试证据。"})
                assert accepted["status"] == "done"
            finally:
                client.close()
    finally:
        worker.terminate()
        worker.wait(timeout=12)
    return {"revision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=checkout, text=True).strip(),
            "taskCount": count, "estimateEncoding": encoding.name if encoding else None, "phases": reports}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", required=True, type=Path)
    parser.add_argument("--count", type=int, default=8, choices=range(3, 11))
    parser.add_argument("--encoding")
    args = parser.parse_args()
    encoder = None
    if args.encoding:
        import tiktoken
        encoder = tiktoken.get_encoding(args.encoding)
    print(json.dumps(run(args.checkout.resolve(), args.count, encoder), ensure_ascii=False, indent=2))
