"""Load the on-demand guide through the actual desktop app server in an isolated profile."""

import argparse
import asyncio
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from benchmark_native_start import AppServer


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", type=Path, required=True)
    parser.add_argument("--checkout", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--previous", type=Path)
    opts = parser.parse_args()
    app = opts.codex.resolve(strict=True)
    current = opts.checkout.resolve()
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="relay-skill-", dir="/tmp") as tmp:
        home = Path(tmp).resolve()
        profile = home / ".codex"
        cwd = home / "project"
        profile.mkdir()
        cwd.mkdir()
        env = dict(
            HOME=str(home),
            CODEX_HOME=str(profile),
            PATH=os.environ["PATH"],
            LANG="en_US.UTF-8" if sys.platform == "darwin" else "C.UTF-8",
            TMPDIR=str(home),
            XDG_CACHE_HOME=str(home / ".cache"),
            XDG_CONFIG_HOME=str(home / ".config"),
            XDG_DATA_HOME=str(home / ".local/share"),
            GIT_CONFIG_NOSYSTEM="1",
        )
        for checkout in ([opts.previous] if opts.previous else []) + [current]:
            subprocess.run(
                [
                    "node",
                    "scripts/install-codex-desktop.mjs",
                    "--plugin-only",
                    "--codex",
                    str(app),
                    "--panel",
                ],
                cwd=checkout,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=sys.stderr,
                check=True,
                timeout=60,
            )
        server = await AppServer.open(str(app), cwd, env=env, load_plugin=True)
        try:
            result = await server.call("skills/list", {"cwds": [str(cwd)], "forceReload": True})
            matches = [
                skill
                for group in result["data"]
                for skill in group["skills"]
                if skill["name"].split(":")[-1] == "codex-playbook"
            ]
            if len(matches) != 1 or not matches[0]["enabled"]:
                raise RuntimeError("Expected one enabled playbook")
            path = Path(matches[0]["path"]).resolve()
            expected = digest(current / "skills/codex-playbook/SKILL.md")
            if not path.is_relative_to(profile) or digest(path) != expected:
                raise RuntimeError("The discovered guide differs from the release")
            print(
                json.dumps(
                    dict(
                        platform=sys.platform,
                        upgrade=bool(opts.previous),
                        enabled=True,
                        copies=1,
                        sha256=expected,
                    )
                )
            )
        finally:
            await server.close()


if __name__ == "__main__":
    asyncio.run(main())
