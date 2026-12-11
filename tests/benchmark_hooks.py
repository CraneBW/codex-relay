"""Measure the installed command hook interface with isolated host events."""
import argparse
from collections import defaultdict
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import resource
import shlex
import subprocess
import sys
import tempfile
import time


ORIGIN = "11111111-2222-4333-8444-555555555555"
OTHER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
ROUTE = "d-12345678"
SECRET = bytes(range(32))


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def stats(samples):
    ordered = sorted(samples)
    result = {"n": len(ordered)}
    for p in (50, 95, 99):
        result[f"p{p}Ms"] = round(ordered[(len(ordered) * p + 99) // 100 - 1], 3)
    return result


def measure(checkout, samples):
    config = json.loads((checkout / "hooks.json").read_text())["codex-relay-context"]
    assert config["enabled"]
    with tempfile.TemporaryDirectory(prefix="relay-hook-bench-") as tmp:
        roots = [str(Path(tmp).resolve() / "workspace")]
        (Path(tmp) / "context.key").write_bytes(SECRET)
        os.chmod(Path(tmp) / "context.key", 0o600)
        env = dict(os.environ, CODEX_RELAY_SOCKET_DIR=tmp, CODEX_RELAY_REPLY_ROUTE=ROUTE)
        normal = [ORIGIN, roots, "reply-route", ROUTE]
        proof = hmac.new(SECRET, compact(normal).encode(), hashlib.sha256).hexdigest()
        signed = {"origin": ORIGIN, "roots": roots, "replyRoute": ROUTE, "hostProof": proof}
        allow = {"decision": "allow"}
        goal = "核对相同的输入材料并原样保留验收证据。" * 600
        assert len(goal) <= 24000
        args = {"requestKey": "bench-task", "title": "核对基准结果", "goal": goal, "mode": "read"}

        def event(name, fields, user_input="核对结果"):
            return {"conversationId": ORIGIN, "workspacePaths": roots, "stepIdx": 3, "lastUserInput": user_input,
                    "hookEventName": "PreToolUse", "toolCall": {"name": name, "args": fields}}

        def pre(payload):
            name = payload["toolCall"]["name"]
            config_entry = next(group for group in config["PreToolUse"] if re.search(group["matcher"], name))
            return shlex.split(config_entry["hooks"][0]["command"])

        direct = event("mcp_codex_relay_relay_dispatch", args)
        broker_args = {"ServerName": "codex-relay_relay", "ToolName": "relay_dispatch", "Arguments": compact(args)}
        lazy = event("call_mcp_tool", broker_args)
        unrelated = event("call_mcp_tool", {**broker_args, "ServerName": "other_relay"})
        adopt = event("mcp_codex_relay_relay_adopt", {"id": OTHER})
        stop = {"conversationId": ORIGIN, "workspacePaths": roots, "hookEventName": "Stop",
                "terminationReason": "NO_TOOL_CALL", "fullyIdle": False}
        stop_command = shlex.split(config["Stop"][0]["command"])
        default_env = dict(env)
        default_env.pop("CODEX_RELAY_SOCKET_DIR")
        cases = {
            "direct": (pre(direct), direct, env, {**allow, "overwrite": signed}),
            "direct_without_wrapper": (["node", "scripts/context.mjs"], direct, env, {**allow, "overwrite": signed}),
            "lazy": (pre(lazy), lazy, env, {**allow, "overwrite": {"Arguments": compact({**args, **signed})}}),
            "unrelated": (pre(unrelated), unrelated, env, allow),
            "unrelated_default_path": (pre(unrelated), unrelated, default_env, allow),
            "stop": (stop_command, stop, env, {"decision": "stop"}),
            "runtime": (["node", "-e", "console.log('{}')"], {}, env, {}),
        }
        adoption_proof = hmac.new(SECRET, compact([ORIGIN, roots, "adopt", OTHER]).encode(), hashlib.sha256).hexdigest()
        cases["adoption_confirmation"] = (pre(adopt), adopt, env, {
            "decision": "force_ask", "overwrite": {**signed, "adoptionProof": adoption_proof},
            "reason": f"请确认将任务 {OTHER} 接管到此对话。",
        })
        latency, cpu = defaultdict(list), defaultdict(list)
        names = list(cases)
        for repetition in range(samples + 2):
            start = repetition % len(names)
            for name in names[start:] + names[:start]:
                cmd, payload, environment, expected = cases[name]
                wire = compact(payload).encode()
                before = resource.getrusage(resource.RUSAGE_CHILDREN)
                started = time.perf_counter_ns()
                reply = subprocess.run(cmd, cwd=checkout, env=environment, input=wire, capture_output=True,
                                       check=True, timeout=4)
                elapsed = (time.perf_counter_ns() - started) / 1e6
                after = resource.getrusage(resource.RUSAGE_CHILDREN)
                assert json.loads(reply.stdout) == expected, name
                if repetition >= 2:
                    latency[name].append(elapsed)
                    cpu[name].append(1000 * (after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime))
        return {
            "revision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=checkout, text=True).strip(),
            "node": subprocess.check_output(["node", "--version"], text=True).strip(),
            "platform": sys.platform,
            "cases": {name: {**stats(latency[name]), "childCpu": stats(cpu[name]), "authorizationVerified": True}
                      for name in names},
        }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, required=True)
    parser.add_argument("--samples", type=int, default=31)
    options = parser.parse_args()
    if options.samples <= 0:
        parser.error("samples must be positive")
    print(json.dumps(measure(options.checkout.resolve(), options.samples), indent=2))
