"""Verify a real downstream Codex turn decodes Relay's shared dependency evidence."""
import json
from probe import MCP, ORIGIN, notice, start_worker


def main():
    worker = start_worker()
    client = None
    try:
        client = MCP()
        common = dict(mode="read", difficulty="simple", graphId="native-evidence")
        upstream = []
        for name, key, code in (("甲", "first", "J17"), ("乙", "second", "Y29")):
            evidence = ("合成夹具中的样本" + name + "已复核。它的唯一标识码为 " + code
                        + "。这是基准数据，队列内后续任务会逐字读取这条标识。")
            seen = client.scoped("relay_dispatch", dict(**common, requestKey=key, title="样本" + name,
                goal="任务是原样交付这一条合成记录。请把圆括号中的全文逐字同时填进 summary 和 evidence，"
                     "括号本身不必重复。outcome 填 done，next 留空。（" + evidence + "）"))["id"]
            upstream.append((seen, evidence))
        for identifier, evidence in upstream:
            notice(identifier, timeout=160)
            result = client.inspect(identifier)["result"]
            assert result["summary"] == result["evidence"] == evidence, result
            assert client.accept(identifier, evidence, ORIGIN)["status"] == "done"
        task = client.scoped("relay_dispatch", dict(**common, requestKey="join", title="汇总标识码",
            dependsOn=[identifier for identifier, _ in upstream],
            goal="只使用已验收上游的证据。提取样本甲和乙的标识码，按甲乙顺序用一个加号连接。"
                 "把连接后的值原样写进 evidence。请依据提供的记录核实后完成。"))["id"]
        notice(task, timeout=160)
        view = client.inspect(task)
        assert view["status"] == "review" and view["result"]["evidence"] == "J17+Y29", view["result"]
        assert client.accept(task, "分别核对两个上游提取值和连接顺序。")["status"] == "done"
        print(json.dumps({"upstreams":len(upstream), "evidence":view["result"]["evidence"],
            "session":view["threadId"], "usage":view["usage"], "status":"done"}, ensure_ascii=False))
    finally:
        if client:
            client.close()
        worker.terminate()
        worker.wait(timeout=12)


if __name__ == "__main__":
    main()
