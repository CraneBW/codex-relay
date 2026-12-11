"""Measure native Codex request sections with an isolated loopback Responses fixture."""
import argparse
from collections import defaultdict
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shlex
import shutil
import subprocess
from threading import Thread

import probe


MARKER = "RELAY_WIRE_FIXTURE_19"
RESULT = {"outcome": "done", "summary": "已核对", "evidence": MARKER, "next": ""}
REQUEST_LIMIT = 16 * 1024 * 1024


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def tool_sources(request):
    yield from request.get("tools") or []
    for item in request.get("input", []):
        if item.get("type") == "additional_tools":
            yield from item.get("tools") or []


def measure_request(request, raw_bytes, encoding):
    def section(text):
        counts = {"bytes": len(text.encode())}
        if encoding:
            counts["estimatedTokens"] = len(encoding.encode_ordinary(text))
        return counts

    def digest(value):
        return hashlib.sha256(compact(value).encode()).hexdigest()[:16]

    inputs = defaultdict(list)
    for item in request.get("input", []):
        inputs[item.get("role", item.get("type", "other"))].append(item)
    tools = request.get("tools") or []
    visible = list(tool_sources(request))
    return {
        "model": request.get("model"),
        "wireBodyBytes": raw_bytes,
        "baseInstructions": section(request.get("instructions") or ""),
        "tools": section(compact(tools)),
        "toolCount": len(tools),
        "toolSources": [{"type": tool.get("type"), "name": tool.get("name"),
                         "children": [item.get("name") for item in tool.get("tools") or []]} for tool in visible],
        "input": {role: {**section(compact(items)), "items": len(items)} for role, items in inputs.items()},
        "inputSections": [{"role": item.get("role"), "type": item.get("type"),
                           "kinds": (item.get("internal_chat_message_metadata_passthrough") or {}).get("content_item_kinds"),
                           **section(compact(item))} for item in request.get("input", [])],
        "textFormat": section(compact(request.get("text") or {})),
        "prefixFingerprints": {
            "developer": digest([{key: value for key, value in item.items() if key != "id"}
                                 for item in inputs.get("developer", [])]),
            "tools": digest(tools),
            "cacheKey": digest(request.get("prompt_cache_key")),
        },
    }


def fixture_item(request, workspace):
    final = {"type": "message", "role": "assistant", "id": "fixture-final",
             "content": [{"type": "output_text", "text": compact(RESULT)}]}
    snapshot = compact([{"path": "input.txt", "text": MARKER + "\n"}])
    for item in request.get("input", []):
        if item.get("type") in {"function_call_output", "custom_tool_call_output"} and MARKER in compact(item.get("output")):
            return final, "tool-output"
        if item.get("role") == "user" and any(part.get("type") == "input_text" and
                part.get("text", "").rpartition("\n")[2] == snapshot for part in item.get("content", [])):
            return final, "input-snapshot"
    args = compact({"cmd": "cat input.txt", "workdir": str(workspace)})

    for source in tool_sources(request):
        for tool in source.get("tools", [source]):
            if tool.get("name") == "exec_command":
                item = {"type": "function_call", "call_id": "fixture-read", "name": "exec_command",
                        "arguments": args}
            elif tool.get("name") == "exec":
                item = {"type": "custom_tool_call", "call_id": "fixture-read", "name": "exec",
                        "input": f"text(await tools.exec_command({args}));"}
            else:
                continue
            if source.get("type") == "namespace":
                item["namespace"] = source["name"]
            return item, "read-required"
    kinds = [(tool.get("type"), tool.get("name"), [item.get("name") for item in tool.get("tools") or []])
             for tool in tool_sources(request)]
    raise ValueError(f"Expected the native exec_command tool, got {kinds}")


def serve(workspace, encoding, requests, errors):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *args):
            return

        def respond(self, body, content_type):
            data = body.encode()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path.split("?")[0] == "/v1/models":
                self.respond('{"object":"list","data":[]}', "application/json")
            elif self.path.split("?")[0] == "/v1/responses":
                self.send_error(426, "Use HTTP streaming in the benchmark")
            else:
                self.send_error(404)

        def do_POST(self):
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if self.path.split("?")[0] != "/v1/responses" or not 0 < length <= REQUEST_LIMIT:
                    raise ValueError("Unexpected fixture HTTP request")
                request = json.loads(self.rfile.read(length))
                item, evidence_source = fixture_item(request, workspace)
                requests.append({**measure_request(request, length, encoding), "fixtureEvidenceSource": evidence_source})
                response_id = "fixture-response-" + str(len(requests))
                events = [
                    {"type": "response.created", "response": {"id": response_id}},
                    {"type": "response.output_item.done", "item": item},
                    {"type": "response.completed", "response": {"id": response_id,
                        "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}},
                ]
                self.respond("".join(f"event: {event['type']}\ndata: {compact(event)}\n\n" for event in events),
                             "text/event-stream")
            except (KeyError, ValueError) as error:
                errors.append(str(error))
                self.send_error(400)

    return ThreadingHTTPServer(("127.0.0.1", 0), Handler)


def run(checkout, model, count, encoding, disable_cli_feature, builtin_provider, input_snapshots,
        followups=0, input_bytes=0):
    checkout = checkout.resolve()
    probe.ROOT = checkout
    cli = shutil.which("codex")
    if not cli:
        raise RuntimeError("Codex CLI is missing from PATH")
    home = probe.TEMP / "isolated-codex"
    home.mkdir()
    content = MARKER + "\n"
    if input_bytes > len(content):
        line = "fixture diagnostic output\n"
        content += (line * (input_bytes // len(line) + 1))[:input_bytes - len(content)]
    (probe.PROJECT / "input.txt").write_text(content)
    requests, errors = [], []
    with serve(probe.PROJECT, encoding, requests, errors) as server:
        endpoint = f"http://127.0.0.1:{server.server_port}/v1"
        if builtin_provider:
            provider = f'model_provider = "openai"\nopenai_base_url = "{endpoint}"\n'
        else:
            provider = (
                'model_provider = "wire_fixture"\n\n[model_providers.wire_fixture]\n'
                f'name = "Relay wire fixture"\nbase_url = "{endpoint}"\n'
                'wire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n'
            )
        (home / "config.toml").write_text(provider)
        if disable_cli_feature:
            wrapper = probe.TEMP / "codex-wire"
            flags = [item for flag in disable_cli_feature for item in ("--disable", flag)]
            wrapper.write_text("#!/bin/sh\nexec " + shlex.quote(cli) + ' "$@" ' + shlex.join(flags) + "\n")
            wrapper.chmod(0o700)
            probe.ENV["CODEX_RELAY_CODEX"] = str(wrapper)
        else:
            probe.ENV["CODEX_RELAY_CODEX"] = cli
        probe.ENV.update(CODEX_HOME=str(home), NO_PROXY="127.0.0.1,localhost")
        for key in ("OPENAI_API_KEY", "OPENAI_BASE_URL"):
            probe.ENV.pop(key, None)
        if builtin_provider:
            probe.ENV["OPENAI_API_KEY"] = "relay-wire-local-test-key"
        listener = Thread(target=server.serve_forever, daemon=True)
        listener.start()
        worker, client = None, None
        try:
            worker = probe.start_worker(checkout)
            client = probe.MCP()
            for i in range(count):
                inputs = {"inputFiles": ["input.txt"]} if input_snapshots else {}
                task = client.scoped("relay_dispatch", {"requestKey": f"wire-{i}", "title": "检查基准标识",
                    "goal": "只读 input.txt，将原样标识放在 evidence。", "mode": "read", "model": model,
                    "effort": "low", **inputs})
                probe.notice(task["id"], timeout=25)
                detail = client.inspect(task["id"])
                if detail["status"] != "review" or detail["result"].get("evidence") != MARKER:
                    raise AssertionError((detail["result"], errors))
                assert client.accept(task["id"])["status"] == "done"
                for _ in range(followups):
                    start = len(probe.messages())
                    client.control(task["id"], "resume", "复核原有标识和已读取的证据。", resumeIntent="followup")
                    probe.notice(task["id"], start, timeout=25)
                    resumed = client.inspect(task["id"])
                    assert resumed["threadId"] == detail["threadId"] and resumed["status"] == "review"
                    assert resumed["result"]["evidence"] == MARKER, resumed
                    assert client.accept(task["id"])["status"] == "done"
        finally:
            if client:
                client.close()
            if worker:
                worker.terminate()
                worker.wait(timeout=12)
            server.shutdown()
            listener.join(timeout=2)
    first_sources = ["input-snapshot"] if input_snapshots else ["read-required", "tool-output"]
    reused_evidence = "input-snapshot" if input_snapshots else "tool-output"
    expected_sources = (first_sources + [reused_evidence] * followups) * count
    sources = [request["fixtureEvidenceSource"] for request in requests]
    assert not errors and sources == expected_sources, (sources, errors)
    return {"revision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=checkout, text=True).strip(),
            "codexVersion": subprocess.check_output([cli, "--version"], text=True).strip(),
            "completedTasks": count, "disabledFeatures": disable_cli_feature, "builtinProvider": builtin_provider,
            "inputSnapshots": input_snapshots, "estimateEncoding": encoding.name if encoding else None,
            "requests": requests}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, required=True)
    parser.add_argument("--model", default="gpt-6.2-sol")
    parser.add_argument("--count", type=int, default=2)
    parser.add_argument("--encoding", help="Optional tiktoken encoding for estimates")
    parser.add_argument("--disable-cli-feature", action="append", default=[])
    parser.add_argument("--builtin-provider", action="store_true", help="Use the OpenAI provider with a fixture endpoint")
    parser.add_argument("--input-snapshots", action="store_true", help="Declare the same fixture input as a read-only snapshot")
    args = parser.parse_args()
    if args.count < 1:
        parser.error("count must be positive")
    encoder = None
    if args.encoding:
        import tiktoken
        encoder = tiktoken.get_encoding(args.encoding)
    print(json.dumps(run(args.checkout, args.model, args.count, encoder, args.disable_cli_feature, args.builtin_provider,
                         args.input_snapshots),
                     ensure_ascii=False, indent=2))
