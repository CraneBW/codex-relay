"""Two independent native Relay tasks exchange a fresh value only via relay_peer."""
import json
import secrets
import shutil
import time

import probe


def run():
    cli = shutil.which("codex")
    if not cli:
        raise RuntimeError("codex CLI required")
    probe.ENV["CODEX_RELAY_CODEX"] = cli
    worker = probe.start_worker()
    client = None
    try:
        client = probe.MCP()
        marker = "PEER-" + secrets.token_hex(7)
        common = dict(mode="read", channel="team-test", difficulty="standard")
        receiver = client.scoped("relay_dispatch", dict(common, requestKey="receive", title="收件测试",
            goal="只测试通信。立即调用 relay_peer 的 wait，从 after=0 等到一条 PEER- 开头的消息，每次等 20 秒，最多 3 次。"
                 "收到后用 relay_peer 的 send，to 填对方 sender，text 填 ACK- 加收到的完整原文。"
                 "在 evidence 写入收到的完整原文。禁止读取文件、执行命令、联网、调用其他工具。"))
        sender = client.scoped("relay_dispatch", dict(common, requestKey="send", title="发件测试",
            goal=f"只测试通信。立即用 relay_peer 的 send 广播一条消息，text 恰为 {marker}，不传 to。"
                 "然后用 relay_peer 的 wait 从 after=0 等对方回复，每次等 20 秒，最多 3 次。"
                 "在 evidence 写收到的完整确认。禁止读取文件、执行命令、联网、调用其他工具。"))
        tasks = [receiver["id"], sender["id"]]
        def settled():
            rows = [client.inspect(task) for task in tasks]
            return rows if all(row["status"] in ("review", "blocked") for row in rows) else None
        start = time.monotonic()
        rows = probe.until(settled, timeout=165)
        transcript = client.scoped("relay_inspect", {"id":tasks[0],"messagesAfter":0})
        items = transcript["messages"]
        assert [m["text"] for m in items] == [marker, "ACK-" + marker], (transcript, [r.get("result") for r in rows])
        assert [m["recipient"] for m in items] == [None, tasks[1]]
        assert [m["sender"] for m in items] == tasks[::-1]
        assert all(r["status"] == "review" and m in r["result"]["evidence"]
                   for r, m in zip(rows,[marker, "ACK-" + marker])), [r.get("result") for r in rows]
        assert len(set(r["threadId"] for r in rows)) == 2
        # A new app-server process must restore the same dynamic tool on resume.
        resume_marker = "RESUME-" + secrets.token_hex(7)
        cursor = transcript["nextAfter"]
        before = len(probe.messages())
        client.control(tasks[1],"resume",f"只用 relay_peer 的 send 广播 {resume_marker}，只发此字符串一次。"
                       "本轮不用等待回信。禁止执行其他工具。",resumeIntent="followup",expectedNotice=rows[1]["noticeId"])
        probe.notice(tasks[1],before,timeout=120)
        resumed = client.inspect(tasks[1])
        assert resumed["threadId"] == rows[1]["threadId"] and resumed["status"] == "review",resumed.get("result")
        new = client.scoped("relay_inspect",dict(id=tasks[0],messagesAfter=cursor))
        assert [m["text"] for m in new["messages"]] == [resume_marker], (new, resumed.get("result"))
        for task in tasks:
            assert client.accept(task, "已核对随机消息、定向回信和双方回执。")["status"] == "done"
        return dict(ok=True, mode="native", threads=2, messages=len(items)+1, acknowledged=True, resumed=True,
                    seconds=round(time.monotonic()-start, 2))
    finally:
        if client:
            client.close()
        worker.terminate()
        worker.wait(timeout=30)


if __name__ == "__main__":
    print(json.dumps(run()))
