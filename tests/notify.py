#!/usr/bin/env python3
import json, os, re, sys, time
from pathlib import Path
root=Path(os.environ["RELAY_FIXTURE"])
command, target, *args = sys.argv[1:]


def record(filename, packet):
    with (root / filename).open("a") as f:
        f.write(json.dumps(packet, ensure_ascii=False) + "\n")


if command == "get-conversation-metadata":
    record("metadata-queries.jsonl", target)
    path = root / "metadata.json"
    if not path.exists() or (metadata := json.loads(path.read_text()).get(target)) is None:
        sys.exit("对话不存在")
    print(json.dumps({"response": {"conversationMetadata": {"metadata": metadata, "staticConfig": "x" * 500_000}}}))
elif command == "send-message":
    record("delivery-attempts.jsonl", sys.argv[1:])
    tasks = re.findall(r"^id ([0-9a-f-]{36}) · expectedNotice [0-9a-f-]{36}$", args[0], re.MULTILINE)
    held = [root / f"hold-delivery-{key}" for key in (target, *tasks)]
    # Release is signalled by test teardown or the marker owner. Notices owns the transport timeout.
    while any(marker.exists() for marker in held):
        time.sleep(.02)
    if (root / f"dead-{target}").exists():
        sys.exit("目标子代理已退出")
    if (root / f"offline-{target}").exists():
        sys.exit("目标对话不可达")
    if (root / "offline").exists():
        sys.exit(2)
    if os.environ.get("RELAY_BENCH_WORKER"):
        record("delivery-clock.jsonl", [time.clock_gettime_ns(time.CLOCK_MONOTONIC), sys.argv[1:]])
    record("deliveries.jsonl", sys.argv[1:])
    if route := os.environ.get("CODEX_RELAY_REPLY_ROUTE"):
        record("routed-deliveries.jsonl", [route, target, args[0]])
else:
    sys.exit("不支持的 agentapi 命令")
