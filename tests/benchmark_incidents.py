"""Replay Relay incidents through the existing isolated regression fixtures."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import time


ROOT = Path(__file__).resolve().parents[1]
IDLE_ACCEPTANCE_CASES = {
    "community-idle-auto-acceptance": "test_codex_desktop",
    "dsh-idle-auto-acceptance": "test_dsh",
}
CASES = {
    "ssh-backend-route": ("check_reply_routes", (), ("test_reply_route", "test_socket_paths")),
    "legacy-reply-route-upgrade": ("check_legacy_reply_route_upgrade", (), ()),
    "async-acceptance": (None, ("check_outbox", "check_grouped_outbox"), ()),
    "handoff-recovery": ("check_notice_handoff", (), ("test_handoff_hook",)),
    "account-adoption": ("check_conversation_adopt", ("check_adopt",), ("test_adoption_context",)),
    "ssh-dispatch-resume": (None, ("check_remote",), ()),
    "ssh-writer-reconnect": (None, ("check_target_coordination",), ()),
    "restart-reconciliation": ("check_resume_reconciliation", (), ()),
    "stale-runtime": ("check_stale_worker", (), ("test_runtime_health", "test_doctor")),
    "discussion-review": (None, ("check_review_prompt",), ()),
    "execution-prompt-scope": (None, ("check_execution_prompt",), ()),
    **{name: (None, (), (test,)) for name, test in IDLE_ACCEPTANCE_CASES.items()},
}


def check_live_idle_acceptance(name):
    """Check the recorded end-to-end trace for this host without starting a model."""
    trace = json.loads((ROOT / "tests/fixtures/idle-auto-acceptance.json").read_text(encoding="utf-8"))[name]
    dispatch = trace["dispatch"]
    review = trace["review"]
    accept = trace["accept"]
    task = trace["task"]
    assert dispatch["tool"] == "relay_dispatch" and dispatch["turn"] == 1
    assert trace["humanMessagesByTurn"] == [1, 0], "review must start without a second user prompt"
    assert trace["originalConversation"] == trace["awakenedConversation"]
    assert review["tool"] == "relay_inspect" and review["review"] is True and review["turn"] == 2
    assert accept["tool"] == "relay_control" and accept["action"] == "accept" and accept["turn"] == 2
    assert dispatch["task"] == review["task"] == accept["task"] == task["id"]
    assert review["notice"] == accept["notice"] == task["notice"] == task["reviewedNotice"]
    assert task["delivery"] == "sent" and task["status"] == "done"
    assert trace["execution"]["verified"] == ["os", "cwd", "marker"]
    assert (dispatch["ms"] <= trace["idleMs"] < trace["wakeMs"]
            <= review["ms"] <= accept["ms"] <= task["doneMs"])


def run_case(name):
    import regress

    isolated_check, mcp_checks, node_tests = CASES[name]
    if node_tests:
        subprocess.run(["node", "--test", *(f"tests/{test}.mjs" for test in node_tests)],
                       cwd=ROOT, check=True)
    if name in IDLE_ACCEPTANCE_CASES:
        check_live_idle_acceptance(name)
    if isolated_check:
        getattr(regress, isolated_check)()
    if not mcp_checks:
        return

    if name == "async-acceptance":
        regress.ENV.update(CODEX_RELAY_MAX_CONCURRENT="2", CODEX_RELAY_NOTICE_MAX_ATTEMPTS="2")
    if name in ("discussion-review", "execution-prompt-scope"):
        regress.REVIEW_READS.touch()
    worker = regress.start_worker()
    client = None
    try:
        client = regress.MCP()
        for check in mcp_checks:
            getattr(regress, check)(client)
    finally:
        if client is not None:
            client.close()
        worker.terminate()
        worker.wait(timeout=12)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cases", nargs="*", metavar="CASE", help=" ".join(CASES))
    parser.add_argument("--run-case", choices=CASES, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.run_case:
        run_case(args.run_case)
        return 0
    for name in args.cases:
        if name not in CASES:
            parser.error("unknown case " + name)

    results = {}
    for name in dict.fromkeys(args.cases or CASES):
        started = time.monotonic()
        result = subprocess.run([sys.executable, "-B", __file__, "--run-case", name],
                                cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        elapsed = round((time.monotonic() - started) * 1000)
        passed = result.returncode == 0
        results[name] = {"passed": passed, "elapsedMs": elapsed}
        print(f"{'PASS' if passed else 'FAIL'} {name} ({elapsed} ms)", flush=True)
        if not passed:
            print(result.stdout, end="", flush=True)
    print(json.dumps(results, indent=2), flush=True)
    return 0 if all(result["passed"] for result in results.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
