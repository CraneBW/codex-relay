"""Check actual first-turn HTTP inputs from the installed CLI against isolated sentinel files."""
import json
from pathlib import Path
import secrets
import shutil
import subprocess
from threading import Thread
import benchmark_prompt_wire as wire
import probe


def run():
    cli = shutil.which("codex")
    if not cli:
        raise RuntimeError("Missing native Codex CLI")
    temp = probe.TEMP
    home = temp/"profile"
    config = home/".codex"
    repo = probe.PROJECT
    cwd = repo/"nested"
    cwd.mkdir()
    subprocess.run(["git","init","--quiet",str(repo)],check=True)
    markers = []
    def sentinel():
        marker = "SENTINEL_" + secrets.token_hex(10)
        markers.append(marker)
        return marker

    for path in [config/"AGENTS.md",repo/"AGENTS.md",cwd/"AGENTS.override.md",cwd/"AGENTS.md",
                 repo/"CLAUDE.md",cwd/"GEMINI.md",config/"memories/memory_summary.md",config/"custom.md"]:
        path.parent.mkdir(parents=True,exist_ok=True)
        path.write_text(sentinel())
    for root in [config,home/".agents",repo/".agents",cwd/".agents"]:
        name = "example"+str(len(markers))
        path = root/"skills"/name/"SKILL.md"
        path.parent.mkdir(parents=True)
        path.write_text(f"---\nname: {name}\ndescription: {sentinel()}\n---\n\n{sentinel()}\n")
    (cwd/".codex").mkdir()
    (cwd/".codex/config.toml").write_text(f'developer_instructions = "{sentinel()}"\n')
    probe.ENV.update(HOME=str(home),CODEX_HOME=str(config),CODEX_SQLITE_HOME=str(config),
                     CODEX_RELAY_CODEX=cli,NO_PROXY="127.0.0.1,localhost")
    for k in ("OPENAI_API_KEY","OPENAI_BASE_URL","CODEX_THREAD_ID"):
        probe.ENV.pop(k,None)
    requests, errors, reports = [], [], []
    keys = ["EXPLICIT_READ_03","EXPLICIT_WRITE_04","EXPLICIT_DISCUSSION_05","EXPLICIT_FOLLOWUP_06"]
    def respond(request, workspace):
        body = json.dumps(request,ensure_ascii=False)
        reports.append(dict(found=[i for i,m in enumerate(markers) if m in body],
                            tasks=[i for i,k in enumerate(keys) if k in body], bytes=len(body.encode())))
        result = dict(wire.RESULT)
        if keys[2] in body:
            result.update(disagreement="")
        return (dict(type="message",role="assistant",id="fixture-final",
                     content=[dict(type="output_text",text=json.dumps(result))]),"context")
    wire.fixture_item = respond
    with wire.serve(cwd,None,requests,errors) as server:
        url = f"http://127.0.0.1:{server.server_port}/v1"
        (config/"config.toml").write_text(
            f'developer_instructions="{sentinel()}"\nmodel_instructions_file="{config}/custom.md"\n'
            'project_doc_fallback_filenames=["CLAUDE.md","GEMINI.md"]\n'
            'model_provider="wire_fixture"\n[model_providers.wire_fixture]\n'
            f'name="Relay context"\nbase_url="{url}"\nwire_api="responses"\nrequest_max_retries=0\n'
            f'[projects."{repo}"]\ntrust_level="trusted"\n')
        Thread(target=server.serve_forever,daemon=True).start()
        worker, client = probe.start_worker(), None
        try:
            client = probe.MCP()
            rows = []
            for index, mode in enumerate(["read","write","discuss"]):
                key = keys[index]
                args = dict(requestKey=key,title=key,cwd=str(cwd))
                if mode == "discuss":
                    args.update(question=key,position="Compare the supplied markers.")
                else:
                    args.update(mode=mode,goal=key)
                task = client.scoped("relay_discuss" if mode=="discuss" else "relay_dispatch",args)
                probe.notice(task["id"],timeout=30)
                item = client.inspect(task["id"])
                assert item["status"]=="review", (item.get("result"), errors)
                rows.append(item)
                if mode != "discuss":
                    assert client.accept(task["id"])["status"]=="done"
            assert len({t["threadId"] for t in rows}) == 3
            before = len(probe.messages())
            client.control(rows[0]["id"],"resume",keys[3],resumeIntent="followup")
            probe.notice(rows[0]["id"],before,timeout=30)
            after = client.inspect(rows[0]["id"])
            assert after["status"]=="review" and after["threadId"]==rows[0]["threadId"], after.get("result")
        finally:
            if client:
                client.close()
            worker.terminate()
            worker.wait(timeout=15)
            server.shutdown()
    assert not errors, errors
    assert len(reports) == 4 and all(not report["found"] for report in reports),reports
    assert [report["tasks"] for report in reports[:3]] == [[0],[1],[2]],reports
    assert reports[3]["tasks"] == [0,3],reports
    print(json.dumps(dict(ok=True,markers=len(markers),profiles=["read","write","discuss","same-thread followup"],
                          wire=reports,model="fixture",cli="native")))


if __name__ == "__main__":
    run()
