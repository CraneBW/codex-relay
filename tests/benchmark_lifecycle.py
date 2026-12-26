"""Repeatable Relay lifecycle workloads through the MCP entry point."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import time
import unicodedata
from uuid import uuid4

import probe


def check_marker(expected, evidence):
    """Only an exact token passes. Diagnose format-control drift without accepting it."""
    pattern = re.compile(r'(?<![0-9A-Za-z_])' + re.escape(expected) + r'(?![0-9A-Za-z_])')
    if pattern.search(evidence):
        return True, None
    controls = sorted({f'U+{ord(c):04X}' for c in evidence if unicodedata.category(c) == 'Cf'})
    if controls and pattern.search(''.join(c for c in evidence if unicodedata.category(c) != 'Cf')):
        return False, {'reason': 'unexpected-format-control', 'controls': controls}
    return False, {'reason': 'missing-or-altered-marker'}


WORKER_METRICS = """import { writeFileSync } from 'node:fs';
if (process.argv[1]?.endsWith('/sidecars/events/worker.mjs')) {
  const start = performance.now(), samples = [];
  const record = () => {
    const { rss, heapUsed, heapTotal } = process.memoryUsage();
    samples.push({ elapsedMs:performance.now() - start, rssBytes:rss, heapUsedBytes:heapUsed, heapTotalBytes:heapTotal });
  };
  record();
  setInterval(record, 5000).unref();
  process.on('exit', () => {
    record();
    writeFileSync(process.env.RELAY_BENCH_WORKER,
      JSON.stringify({ cpu:process.cpuUsage(), peakRssKiB:process.resourceUsage().maxRSS, samples }));
  });
}
"""

# Executed at the session's host. Emit counts and timings for only the generated thread.
ROLLOUT = """import json, os, sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

def ms(a, b):
    return (datetime.fromisoformat(b.replace('Z','+00:00')) -
            datetime.fromisoformat(a.replace('Z','+00:00'))).total_seconds() * 1000

def report(root, identifier):
    start, first, complete, calls = {}, {}, {}, {}
    current = None
    now = datetime.now(timezone.utc)
    for date in (now, now - timedelta(days=1), now + timedelta(days=1)):
        folder = root / date.strftime('%Y/%m/%d')
        for logfile in folder.rglob('*' + identifier + '.jsonl'):
            for line in logfile.open():
                rec = json.loads(line)
                data, timestamp = rec.get('payload', {}), rec['timestamp']
                if rec['type'] == 'event_msg' and data.get('type') == 'task_started':
                    current = data['turn_id']
                    start[current] = timestamp
                elif rec['type'] == 'response_item' and data.get('type') == 'message' and data.get('role') == 'assistant' and current:
                    first.setdefault(current, timestamp)
                elif rec['type'] == 'event_msg' and data.get('type') == 'task_complete':
                    complete[data.get('turn_id') or current] = timestamp
                    current = None
                elif rec['type'] == 'token_usage_record' and data.get('response_id'):
                    calls[data['response_id']] = data.get('usage') or {}
    return {"completedResponseRecords": len(calls) if calls else None,
            "responseUsage": {name:sum(call.get(name,0) for call in calls.values())
                              for name in ("input_tokens", "output_tokens", "cached_input_tokens",
                                           "cache_write_input_tokens", "reasoning_output_tokens")} if calls else None,
            "firstRecordedAssistantMs": [ms(start[turn], end) for turn, end in first.items()],
            "nativeStartedAt": next(iter(start.values()), None),
            "nativeTurnMs": [ms(start[turn], end) for turn, end in complete.items() if turn in start]}

if __name__ == '__main__':
    base = Path(os.environ.get('CODEX_HOME', str(Path.home() / '.codex')))
    print(json.dumps(report(base / 'sessions', sys.argv[1])))
"""

CASES = ["simple", "complex", "long", "discussion", "parallel", "recovery"]


def elapsed(since):
    return (time.monotonic() - since) * 1000


def percentiles(values):
    values = sorted(values)
    if not values:
        return {}
    return {"n": len(values), **{
        "p" + str(percent): round(values[(len(values) * percent + 99) // 100 - 1], 3)
        for percent in (50, 95, 99)
    }}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, required=True)
    parser.add_argument("--native", action="store_true", help="Use the installed logged-in Codex CLI.")
    parser.add_argument("--host", help="Use this configured SSH alias with --native.")
    parser.add_argument("--case", action="append", dest="cases", choices=CASES)
    parser.add_argument("--count", type=int, default=32, help="Tasks in the fixture parallel workload.")
    parser.add_argument("--rounds", type=int, default=1)
    parser.add_argument("--parallel-activity", action="store_true",
                        help="Use long task goals and five nontrivial command outputs in each parallel fixture task.")
    parser.add_argument("--parallel-streaming", action="store_true",
                        help="Use long tasks with two commands streaming across several checkpoint windows.")
    parser.add_argument("--group-review", action="store_true",
                        help="Compare grouped review against individual calls on older workers.")
    parser.add_argument("--group-accept", action="store_true",
                        help="Accept reviewed groups in one call when the checkout supports it.")
    parser.add_argument("--disable-cli-feature", action="append", default=[], help="Local native ablation only.")
    parser.add_argument("--compare-input-snapshots", action="store_true",
                        help="Run paired native read workloads with and without declared input snapshots.")
    parser.add_argument("--model", help="Override the execution model for native input-snapshot comparisons.")
    opts = parser.parse_args()
    if opts.count < 1 or opts.rounds < 1:
        parser.error("count and rounds must be positive")
    if opts.host and (not opts.native or not re.fullmatch(r'[a-zA-Z0-9_][\w.-]*(?:@[a-zA-Z0-9_][\w.-]*)?', opts.host)):
        parser.error("host must be a configured SSH alias used with --native")
    if opts.disable_cli_feature and (not opts.native or opts.host):
        parser.error("disable-cli-feature requires local --native")
    if opts.native and set(opts.cases or ["simple"]) & {"parallel", "recovery"}:
        parser.error("parallel and recovery use the deterministic CLI fixture")
    cases = opts.cases or (["simple"] if opts.native else CASES)
    if opts.parallel_streaming and "parallel" not in cases:
        parser.error("parallel-streaming requires the fixture parallel workload")
    if opts.group_accept and (not opts.group_review or "parallel" not in cases):
        parser.error("group-accept requires group-review and the parallel workload")
    if opts.compare_input_snapshots and (not opts.native or set(cases) - {"simple", "long"}):
        parser.error("compare-input-snapshots requires native simple or long workloads")
    if opts.model and not opts.compare_input_snapshots:
        parser.error("model override requires compare-input-snapshots")

    probe.ROOT = opts.checkout.resolve()
    fixture = Path(__file__).resolve().with_name("fake_codex.py")
    worker_report = probe.TEMP / "bench-worker.json"
    metrics_import = probe.TEMP / "bench-worker.mjs"
    metrics_import.write_text(WORKER_METRICS)
    probe.ENV.update(RELAY_BENCH_WORKER=str(worker_report), CODEX_RELAY_MAX_CONCURRENT="8")
    probe.ENV["NODE_OPTIONS"] += " --import=" + metrics_import.as_uri()
    if opts.native:
        codex = shutil.which("codex")
        if not codex:
            parser.error("codex is missing from PATH")
        probe.ENV["CODEX_RELAY_CODEX"] = codex
        if opts.disable_cli_feature:
            wrapper = probe.TEMP / "codex-ablation"
            flags = [item for flag in opts.disable_cli_feature for item in ("--disable", flag)]
            wrapper.write_text("#!/bin/sh\nexec " + shlex.quote(codex) + ' "$@" ' +
                               " ".join(map(shlex.quote, flags)) + "\n")
            wrapper.chmod(0o700)
            probe.ENV["CODEX_RELAY_CODEX"] = str(wrapper)
    else:
        probe.ENV.update(CODEX_HOME=str(probe.TEMP / 'fake-home'), CODEX_RELAY_CODEX=str(fixture), RELAY_BENCH_WORK_MS="75")
    cases_rows = []
    wire = Counter()
    per_tool = defaultdict(Counter)
    requests = {}
    delivery_log = probe.TEMP / "delivery-clock.jsonl"
    deliveries = defaultdict(list)
    delivery_cursor = 0
    remote = []
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", opts.host] if opts.host else None

    def run_remote(command, *, source=None):
        return subprocess.check_output(ssh + [command], input=source, text=True, timeout=25)

    def collect_native(thread_id):
        if ssh:
            return json.loads(run_remote("python3 - " + shlex.quote(thread_id), source=ROLLOUT))
        namespace = {"__name__": "relay_rollout_summary"}
        exec(ROLLOUT, namespace)
        return namespace["report"](Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))) / "sessions", thread_id)

    def on_frame(direction, line):
        wire[direction + "Bytes"] += len(line.encode())
        wire[direction + "Frames"] += 1
        packet = json.loads(line)
        if direction == "request":
            if packet.get("method") == "tools/call":
                name = packet["params"]["name"]
                requests[packet["id"]] = name
                per_tool[name]["requestBytes"] += len(line.encode())
            return
        value = packet.get("result", {})
        payload = sum(len(item.get("text", "").encode()) for item in value.get("content", []))
        wire["toolContentBytes"] += payload
        if (name := requests.pop(packet.get("id"), None)) is not None:
            per_tool[name]["responseBytes"] += len(line.encode())
            per_tool[name]["toolContentBytes"] += payload
            per_tool[name]["calls"] += 1

    def read_deliveries():
        nonlocal delivery_cursor
        if not delivery_log.exists():
            return
        with delivery_log.open("rb") as stream:
            stream.seek(delivery_cursor)
            while line := stream.readline():
                if not line.endswith(b"\n"):
                    break
                stamp, packet = json.loads(line)
                entries = re.findall(r"^id ([0-9a-f-]{36}) · expectedNotice ([0-9a-f-]{36})$", packet[2], re.M)
                for identifier, event in entries:
                    deliveries[identifier].append((packet[:2], event, stamp))
                delivery_cursor = stream.tell()

    worker = probe.start_worker()
    client = None
    try:
        client = probe.MCP(on_frame=on_frame)
        tools = client.req("tools/list", {})["tools"]
        inspect_schema = next(tool["inputSchema"] for tool in tools if tool["name"] == "relay_inspect")
        batch_supported = "items" in inspect_schema.get("properties", {})
        control_schema = next(tool["inputSchema"] for tool in tools if tool["name"] == "relay_control")
        accept_batch_supported = "items" in control_schema.get("properties", {})
        if opts.compare_input_snapshots:
            dispatch_schema = next(tool["inputSchema"] for tool in tools if tool["name"] == "relay_dispatch")
            assert "inputFiles" in dispatch_schema.get("properties", {})

        def one(case, key, recipient, *, input_snapshot=False):
            mode = "write" if case == "complex" and opts.native else "read"
            # New ground truth for each round, shared by both arms. No answer in the prompt.
            expected = "RELAY_" + nonce.hex[:16].upper()
            a, b, c = [1 + v % 91 for v in nonce.bytes[:3]]
            raw = f"beta,{a}\nalpha,{b}\nbeta,{c}\n"
            target = str(probe.PROJECT)
            if ssh:
                target = run_remote("mktemp -d /tmp/relay-bench.XXXXXXXX").strip()
                if not re.fullmatch(r'/tmp/relay-bench\.[a-zA-Z0-9]+', target):
                    raise RuntimeError("unexpected remote temporary path")
                remote.append(target)
            if opts.native:
                text = raw if case == "complex" else expected + "\n"
                if ssh:
                    run_remote("cat > " + shlex.quote(target + "/input.txt"), source=text)
                else:
                    (probe.PROJECT / "input.txt").write_text(text)
                    if case == "complex":
                        (probe.PROJECT / "result.txt").unlink(missing_ok=True)
                goals = {
                    "simple": "只读 input.txt，将文件中的原样标识符写进 evidence。核对后按约定返回 done。",
                    "complex": "只在当前目录读取 input.txt。按第一列分组，对第二列的整数求和，按键升序写入 result.txt。"
                               "格式为无表头的 UTF-8 CSV，每行是 键,总和，每行末尾都必须是实际 LF 字节（十进制 10），"
                               "禁止输出转义字符。用独立的逐行解析重新读回核对行数、排序、各组总和与末尾换行，符合才报告 done。",
                    "long": "任务数据从下一行开始。逐项区分实际目标与供比对的参考记录。实际目标是只读 input.txt，将文件中的原样标识符写进 evidence。核对后返回 done。\n" +
                        "\n".join("参考记录 %04d：标识待核对，当前记录无结论。" % i for i in range(190)),
                }
                goal = goals.get(case)
            else:
                goal = ("DROP_START_ACK" if case == "recovery" else "QUICK") + " TELEMETRY"
                if case == "parallel" and opts.parallel_streaming:
                    goal += " MULTI_COMMAND BENCH_STREAM_STATE\n" + "参考记录供核查。请保留证据和边界。\n" * 384
                elif case == "parallel" and opts.parallel_activity:
                    goal += " MULTI_COMMAND BENCH_LONG_STATE\n" + "参考记录供核查。请保留证据和边界。\n" * 384
                elif case == "complex":
                    goal += " MULTI_COMMAND"
                elif case == "long":
                    goal += "\n" + "参考材料供核查，保留边界并附证据。\n" * 900
            args = dict(requestKey=key, title="Relay " + case, **({"host":opts.host, "cwd":target} if opts.host else {}))
            if case == "parallel" and opts.group_review:
                args["notifyGroup"] = "benchmark-batch"
            if case == "discussion":
                args.update(question="实验 A 有 3 次误报，B 有 1 次，各 8 次。给出可报告现象及配对对照。 QUICK",
                            position="两个组的材料不同，次数差异也可能由材料解释。")
                name = "relay_discuss"
            else:
                args.update(goal=goal, mode=mode, difficulty="simple")
                if opts.model:
                    args["model"] = opts.model
                if input_snapshot:
                    args["inputFiles"] = ["input.txt"]
                name = "relay_dispatch"
            at = time.monotonic()
            at_ns = time.clock_gettime_ns(time.CLOCK_MONOTONIC)
            signed = client.scoped_args(name, args, recipient)
            signed_at = time.monotonic()
            sent = client.call(name, signed)
            return {"case":case, "id":sent["id"], "owner":recipient, "target":target, "inputSnapshot":input_snapshot,
                    "expected":f"alpha,{b}\nbeta,{a+c}\n" if case=="complex" else expected,
                    "at":at, "atNs":at_ns, "receiptMs":elapsed(at), "hookMs":(signed_at - at) * 1000,
                    "relayReceiptMs":elapsed(signed_at)}

        def received(row, except_event=None):
            def matching():
                read_deliveries()
                for recipient, event, _ in deliveries[row["id"]]:
                    assert recipient == ["send-message", row["owner"]]
                    if event != except_event:
                        return event
            return probe.until(matching, timeout=240 if opts.native else 40)

        def finish(row, reviewed=None, pending_accepts=None):
            identifier, owner, case = (row[k] for k in ("id", "owner", "case"))
            streaming = case == "parallel" and opts.parallel_streaming
            selection = {"include":["activity"]} if streaming else {}
            if reviewed is None:
                first = received(row)
                view = client.scoped("relay_inspect", {"id":identifier, **selection}, owner)
                assert view["noticeId"] == first
            else:
                view = reviewed
            if case == "recovery":
                assert view["status"] == "blocked"
                client.scoped("relay_control", dict(id=identifier, action="resume",
                    resumeIntent="recover", expectedNotice=view["noticeId"], note="核对原轮次的完成记录。"), owner)
                received(row, view["noticeId"])
                recovered = client.scoped("relay_inspect", {"id":identifier}, owner)
                assert recovered["id"] == identifier and recovered["threadId"] == view["threadId"]
                assert recovered["turns"] == 1
                view = recovered
            result = view.get("result") or {}
            correct = view["status"] == "review" and result.get("outcome") == "done"
            if not opts.compare_input_snapshots:
                assert correct, result
            assert view["sessionName"].startswith("反重力派出_")
            if opts.native and case == "complex":
                report = (subprocess.check_output(ssh + ["cat " + shlex.quote(row["target"] + "/result.txt")],
                                                  timeout=25) if ssh else (probe.PROJECT / "result.txt").read_bytes())
                assert report == row["expected"].encode(), (row["expected"].encode(), report[:200])
            elif opts.native and case in {"simple", "long"}:
                exact_marker, mismatch = check_marker(row["expected"], result.get("evidence") or "")
                correct = correct and exact_marker
                if not opts.compare_input_snapshots:
                    assert exact_marker, mismatch
            elif opts.native and case == "discussion":
                assert view["result"]["disagreement"]
            elif not opts.native:
                assert view["result"]["evidence"] == "测试证据"
            if streaming:
                assert [c["text"] for c in view["commands"]] == [f"fixture-step-{step}" for step in range(1, 6)]
                for step in (4, 5):
                    output = view["commands"][step-1]["output"]
                    assert f"stream-20-command-{step}\n" in output and output.endswith(f"output-{step}\n")
            if ssh:
                assert view["host"] == opts.host and Path(view["executionCwd"]).name == Path(row["target"]).name
            event = view["noticeId"]
            arrivals = [stamp for _, delivered, stamp in deliveries[identifier] if event == delivered]
            assert len(arrivals) == 1, "Expected one first delivery of the current notice"
            notice_ms = (arrivals[0] - row["atNs"]) / 1e6
            assert notice_ms >= 0, "Expected the delivery clock to follow dispatch"
            if reviewed is None and view["status"] == "review":
                checked = client.scoped("relay_inspect", dict(id=identifier, review=True, expectedNotice=event), owner)
                assert checked["result"] == view["result"]
            acceptance = {}
            if correct:
                item = dict(id=identifier, expectedNotice=event, note="已核对本轮交付、回执事件和基准样本。")
                if pending_accepts is None:
                    accepted = client.scoped("relay_control", {"action":"accept", **item}, owner)
                    assert accepted["status"] == "done"
                    acceptance["acceptedMs"] = elapsed(row["at"])
            elif view["status"] == "blocked":
                client.scoped("relay_inspect", dict(id=identifier, acknowledge=True, expectedNotice=event), owner)
            data = {"case":case, "id":identifier, "session":view["threadId"], "host":view["host"],
                "sessionName":view["sessionName"], "executionCwd":view["executionCwd"],
                **{field:row[field] for field in ("receiptMs", "hookMs", "relayReceiptMs")},
                "noticeMs":notice_ms, **acceptance,
                "queueMs":(datetime.fromisoformat(view["startedAt"].replace('Z','+00:00')) -
                           datetime.fromisoformat(view["created"].replace('Z','+00:00'))).total_seconds() * 1000,
                "runMs":view["durationMs"], "turns":view["turns"], "usage":view["usage"]}
            if opts.native:
                data.update(collect_native(view["threadId"]))
                if opts.compare_input_snapshots:
                    data.update(inputSnapshot=row["inputSnapshot"], model=view.get("model"),
                                outcome=result.get("outcome"), status="done" if correct else view["status"],
                                markerMatched=exact_marker, pair=iteration, markerMismatch=mismatch)
                    if not correct:
                        data["failure"] = result.get("summary")
                if not ssh and data["nativeStartedAt"]:
                    data["startupMs"] = (datetime.fromisoformat(data["nativeStartedAt"].replace('Z','+00:00')) -
                                         datetime.fromisoformat(view["startedAt"].replace('Z','+00:00'))).total_seconds() * 1000
            if correct and pending_accepts is not None:
                pending_accepts.append((row, item, data))
            else:
                cases_rows.append(data)

        def finish_group(owner, jobs):
            entries = [dict(id=row["id"], expectedNotice=received(row), action="review") for row in jobs]
            selection = {"include":["activity"]} if opts.parallel_streaming else {}
            if batch_supported:
                outcomes = client.scoped("relay_inspect", {"items":entries, **selection}, owner)["tasks"]
                assert len(outcomes) == len(entries)
                views = [entry["task"] for entry in outcomes]
            else:
                views = [client.scoped("relay_inspect", {"id":entry["id"], "expectedNotice":entry["expectedNotice"],
                                                       "review":True, **selection}, owner) for entry in entries]
            pending = [] if opts.group_accept and accept_batch_supported else None
            for row, entry, view in zip(jobs, entries, views):
                assert view["noticeId"] == entry["expectedNotice"] and view["id"] == row["id"]
                finish(row, view, pending)
            if pending:
                items = [item for _, item, _ in pending]
                outcomes = client.scoped("relay_control", {"action":"accept", "items":items}, owner)["tasks"]
                accepted_at = time.monotonic()
                assert [(result["id"], result.get("status")) for result in outcomes] == [
                    (item["id"], "done") for item in items], outcomes
                for row, _, data in pending:
                    data["acceptedMs"] = (accepted_at - row["at"]) * 1000
                    cases_rows.append(data)

        start = time.monotonic()
        for iteration in range(opts.rounds):
            for case in cases:
                nonce = uuid4()
                if case == "parallel":
                    owners = [str(uuid4()) for _ in range(4)]
                    jobs = [one("parallel", f"{iteration}-{i}", owners[i % 4]) for i in range(opts.count)]
                    if opts.group_review:
                        for owner in owners:
                            relevant = [job for job in jobs if job["owner"] == owner]
                            for index in range(0, len(relevant), 10):
                                finish_group(owner, relevant[index:index + 10])
                    else:
                        for job in jobs:
                            finish(job)
                    assert len({row["session"] for row in cases_rows[-len(jobs):]}) == len(jobs)
                elif opts.compare_input_snapshots:
                    for snapshot in (False, True) if iteration % 2 == 0 else (True, False):
                        finish(one(case, f"{case}-{iteration}-{int(snapshot)}", probe.ORIGIN, input_snapshot=snapshot))
                else:
                    finish(one(case, f"{case}-{iteration}", probe.ORIGIN))
        wall = elapsed(start)
    finally:
        if client:
            client.close()
        worker.terminate()
        worker.wait(timeout=15)
        for target in remote:
            args = [shlex.quote(target + "/" + name) for name in ("input.txt", "result.txt")]
            try:
                run_remote("rm -f -- " + " ".join(args) + " && rmdir -- " + shlex.quote(target))
            except subprocess.SubprocessError:
                print("Test directory retained at " + opts.host + ":" + target, file=sys.stderr)

    successes = sum("acceptedMs" in row for row in cases_rows)
    print(json.dumps({
        "revision":subprocess.check_output(["git","rev-parse","HEAD"], cwd=probe.ROOT, text=True).strip(),
        "engine":"native" if opts.native else "fixture", "host":opts.host or "local",
        "groupReview":opts.group_review, "batchSupported":batch_supported,
        "groupAccept":opts.group_accept, "acceptBatchSupported":accept_batch_supported,
        "compareInputSnapshots":opts.compare_input_snapshots,
        "parallelActivity":opts.parallel_activity,
        "parallelStreaming":opts.parallel_streaming,
        "disabledCliFeatures":opts.disable_cli_feature, "platform":sys.platform, "attempts":len(cases_rows),
        "successes":successes, "wallMs":wall, "tasksPerSecond":successes * 1000 / wall,
        "latency":{name:percentiles([row[name] for row in cases_rows if name in row]) for name in (
            "receiptMs", "hookMs", "relayReceiptMs", "noticeMs", "acceptedMs", "queueMs", "startupMs", "runMs")},
        "wire":wire, "tools":per_tool, "worker":json.loads(worker_report.read_text()), "tasks":cases_rows,
    }, ensure_ascii=False, indent=2))
    expected_count = opts.rounds * sum(opts.count if case == "parallel" else
        (2 if opts.compare_input_snapshots else 1) for case in cases)
    if successes != expected_count or len(cases_rows) != expected_count:
        raise SystemExit(f"Lifecycle incomplete: {successes} accepted out of {expected_count} expected")


if __name__ == "__main__":
    main()
