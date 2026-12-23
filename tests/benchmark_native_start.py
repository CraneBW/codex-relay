"""Compare Codex App Server startup with separate and shared processes."""
import argparse
import asyncio
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time


class AppServer:
    def __init__(self, process):
        self.process = process
        self.next_id = 0
        self.pending = {}
        self.reader = asyncio.create_task(self.read())

    @classmethod
    async def open(cls, program, cwd, *, env=None, load_plugin=False):
        flags = [] if load_plugin else ["-c", "plugins.codex-relay-desktop@codex-relay-local.enabled=false"]
        proc = await asyncio.create_subprocess_exec(
            program, "app-server", "--listen", "stdio://", *flags,
            cwd=cwd, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, limit=8 << 20)
        server = cls(proc)
        try:
            await server.call("initialize", {"clientInfo":{"name":"relay_benchmark","version":"1"},
                                             "capabilities":{"experimentalApi":True}})
            await server.send({"method":"initialized"})
            return server
        except BaseException:
            await server.close()
            raise

    async def read(self):
        while line := await self.process.stdout.readline():
            try:
                frame = json.loads(line)
            except ValueError:
                continue
            if "method" in frame:
                continue
            waiter = self.pending.get(frame.get("id"))
            if waiter is None or waiter.done():
                continue
            if "error" in frame:
                waiter.set_exception(RuntimeError(frame["error"]["message"]))
            else:
                waiter.set_result(frame["result"])
        for waiter in self.pending.values():
            if not waiter.done():
                waiter.set_exception(RuntimeError("Codex App Server closed"))

    async def send(self, frame):
        self.process.stdin.write(json.dumps(frame).encode() + b"\n")
        await self.process.stdin.drain()

    async def call(self, method, params):
        self.next_id += 1
        request_id = self.next_id
        waiter = self.pending[request_id] = asyncio.get_running_loop().create_future()
        try:
            await self.send({"method":method, "id":request_id, "params":params})
            return await asyncio.wait_for(waiter, 30)
        finally:
            self.pending.pop(request_id)

    async def close(self):
        if self.process.returncode is None:
            self.process.terminate()
        await self.process.wait()
        await self.reader


async def run(program, cwd, count, shared):
    started = time.monotonic_ns()
    members = []

    async def open_server():
        server = await AppServer.open(program, cwd)
        members.append(server)
        return server

    async def start_thread(server):
        if server is None:
            server = await open_server()
        result = await server.call("thread/start", {
            "ephemeral": True, "cwd":str(cwd), "sandbox":"read-only", "approvalPolicy":"on-request",
            "config":{"model_reasoning_effort":"low"}, "model":"gpt-6-luna",
            "developerInstructions":"Review the requested fixture inside the workspace.",
        })
        return result["thread"]["id"], (time.monotonic_ns() - started) / 1e6

    try:
        owner = (await open_server()) if shared else None
        work = await asyncio.gather(*(start_thread(owner) for _ in range(count)), return_exceptions=True)
        for item in work:
            if isinstance(item, BaseException):
                raise item
        assert len({key for key, _ in work}) == count
        assert len(members) == (1 if shared else count)
        rss = subprocess.check_output(["ps", "-o", "rss=", "-p",
            ",".join(str(member.process.pid) for member in members)], text=True)
        return {"perThreadMs":[timing for _, timing in work], "peakReadyMs":max(timing for _, timing in work),
                "appServerProcesses":len(members), "combinedResidentKiBAtReady":sum(map(int, rss.split()))}
    finally:
        await asyncio.gather(*(member.close() for member in members))


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--threads", type=int, default=8)
    parser.add_argument("--rounds", type=int, default=5)
    args = parser.parse_args()
    if args.threads < 1 or args.rounds < 1:
        parser.error("threads and rounds must be positive")
    program = shutil.which("codex")
    if not program:
        parser.error("codex is missing from PATH")
    result = {"version":subprocess.check_output([program,"--version"], text=True).strip(),
              "threads":args.threads, "rounds":{"separate":[],"shared":[]}}
    with tempfile.TemporaryDirectory(prefix="relay-app-server-") as path:
        for round_index in range(args.rounds):
            for shared in ((False, True) if round_index % 2 == 0 else (True, False)):
                metrics = await run(program, Path(path), args.threads, shared)
                result["rounds"]["shared" if shared else "separate"].append(metrics)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
