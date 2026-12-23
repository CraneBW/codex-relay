"""Verify a real downstream Codex turn decodes Relay's shared dependency evidence."""
import json
from uuid import uuid4
from probe import MCP, ORIGIN, notice, start_worker


def main():
    worker = start_worker()
    client = None
    try:
        client = MCP()
        common = dict(mode="read", difficulty="simple", graphId="native-evidence")
        upstream = []
        codes = ["J" + uuid4().hex[:8].upper(), "Y" + uuid4().hex[:8].upper()]
        for name, key, code in (("甲", "first", codes[0]), ("乙", "second", codes[1])):
            evidence = "样本" + name + "核对完成，合成记录唯一标识码为 " + code + "。"
            target = dict(outcome="done", summary=evidence, evidence=evidence, next="")
            seen = client.scoped("relay_dispatch", dict(**common, requestKey=key, title="样本" + name,
                goal="请核实下面这条合成记录中 summary 和 evidence 逐字相同，编码首字母为大写。"
                     "核实通过时原样返回整个 JSON 对象。这是精确复制测试，任何改写都算失败。\n"
                     + json.dumps(target, ensure_ascii=False)))["id"]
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
        assert view["status"] == "review" and view["result"]["evidence"] == "+".join(codes), view["result"]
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
