"""Install the Gemini adapter in the shared Arch MCP registry. Preserve both hosts' tools."""

import json
import os
import tempfile
from pathlib import Path

from notify import CONFIG, HERE, HOME, atomic


def read(p):
    if p.is_symlink():
        raise ValueError(f"Cannot atomically replace symlink {p}")
    return p.read_bytes() if p.exists() else None


def parse(raw):
    if not raw or not raw.strip():
        return {}

    def unique(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise ValueError("Duplicate JSON key: " + key)
            obj[key] = value
        return obj

    obj = json.loads(raw, object_pairs_hook=unique)
    if not isinstance(obj, dict):
        raise ValueError("Expected JSON object")
    return obj


def configure(home=HOME, config=CONFIG, here=HERE):
    os.umask(0o077)
    shared = home / ".gemini/config/mcp_config.json"
    private = config / "mcp_config.json"
    policy = config / "sandbox.json"
    before = {p: read(p) for p in [shared, private, policy]}
    settings = parse(before[policy])
    registry = parse(before[shared])
    servers = registry.setdefault("mcpServers", {})
    if not isinstance(servers, dict):
        raise ValueError("Invalid shared MCP registry")
    adapter = {"command": "/usr/bin/python3", "args": ["-B", str(here / "relay_mcp.py")]}
    modern = dict(adapter, args=adapter["args"] + ["--shared"])
    if settings.get("useAntigravityMcp", True) is False:
        local = parse(before[private]).get("mcpServers", {})
        for name, server in local.items():
            if name == "relay-gemini" and server in (adapter, modern):
                continue
            if name not in servers or server != servers[name]:
                raise ValueError(f"MCP {name} differs between hosts. No changes made.")
    old = servers.get("relay-gemini")
    if "relay-gemini" in servers and old not in (adapter, modern):
        raise ValueError("Conflicting relay-gemini registration")
    servers["relay-gemini"] = modern
    settings["useAntigravityMcp"] = True
    changes = [(p, data) for p, data in [(shared, registry), (policy, settings)] if data != parse(before[p])]
    if not changes:
        return None
    shared.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    config.mkdir(parents=True, exist_ok=True, mode=0o700)
    backup = here / "backup"
    backup.mkdir(exist_ok=True, mode=0o700)
    save = Path(tempfile.mkdtemp(prefix="mcp-", dir=backup))
    for p, n in [(policy, "sandbox.json"), (private, "local-mcp.json"), (shared, "shared-mcp.json")]:
        if before[p] is None:
            (save / (n + ".absent")).touch()
        else:
            (save / n).write_bytes(before[p])
    if any(read(p) != raw for p, raw in before.items()):
        raise RuntimeError("Configuration changed concurrently")
    written = []
    try:
        for p, data in changes:
            if read(p) != before[p]:
                raise RuntimeError("Configuration changed concurrently")
            body = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
            atomic(p, body)
            written.append((p, body.encode()))
            if parse(read(p)) != data:
                raise RuntimeError("Cannot verify " + str(p))
    except Exception:
        for p, body in reversed(written):
            if read(p) == body:
                if before[p] is None:
                    p.unlink()
                else:
                    atomic(p, before[p].decode())
        raise
    return save


if __name__ == "__main__":
    print("Shared MCP registry:", configure() or "already configured")
