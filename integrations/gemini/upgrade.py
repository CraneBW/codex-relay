#!/usr/bin/env python3
"""Verify and prepare a Gemini adapter upgrade in a NEW private directory."""

import argparse
import ast
import hashlib
import json
import os
import re
import stat
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PROJECT_NAME = re.compile("meeting-[0-9]{4}")


def verify():
    manifest = json.loads((ROOT / "manifest.json").read_text())
    if manifest.get("format") != 1 or not manifest.get("buildId"):
        raise ValueError("Missing release identity")
    for name, item in manifest["files"].items():
        p = ROOT / name
        if (
            Path(name).is_absolute()
            or ".." in Path(name).parts
            or p.resolve() != p
            or not stat.S_ISREG(p.lstat().st_mode)
        ):
            raise ValueError("Invalid file: " + name)
        data = p.read_bytes()
        if (
            hashlib.sha256(data).hexdigest() != item["sha256"]
            or item["mode"] not in (0o600, 0o700)
            or stat.S_IMODE(p.stat().st_mode) != item["mode"]
        ):
            raise ValueError("Package mismatch: " + name)
        if p.suffix == ".py":
            compile(data, name, "exec")
    for filename in ["relay_contract.json", "relay_client.py", "media_files.py"]:
        if (ROOT / "arch" / filename).read_bytes() != (ROOT / "bridge" / filename).read_bytes():
            raise ValueError("Adapter mismatch")
    for role, name in (
        ("mac", "relay_contract.json"),
        ("mac/Tasks", "relay_contract.json"),
        ("web", "relay_contract.json"),
        ("web", "relay_client.py"),
    ):
        if (ROOT / role / name).read_bytes() != (ROOT / "arch" / name).read_bytes():
            raise ValueError(role + " adapter mismatch")
    return manifest


def legacy_binding(old):
    """Read a literal legacy mapping without importing code or project data."""
    if old.is_symlink() or not old.is_file():
        raise ValueError("Supply the installed bridge.py")
    saved = old.with_name("verification-project.json")
    if saved.exists():
        if saved.is_symlink() or not saved.is_file():
            raise ValueError("Invalid project mapping")
        data = json.loads(saved.read_bytes())
    else:
        profile = json.loads((ROOT / "bridge/profile.json").read_bytes())
        prior = old.with_name("profile.json")
        if prior.exists() and "PROFILE" in old.read_text() and json.loads(prior.read_bytes()) == profile:
            return None
        mapping = next(
            (
                node.value
                for node in ast.parse(old.read_bytes()).body
                if isinstance(node, ast.Assign)
                and len(node.targets) == 1
                and getattr(node.targets[0], "id", None) == "PROJECTS"
            ),
            None,
        )
        if not isinstance(mapping, ast.Dict):
            raise ValueError("Unknown project configuration")
        data = None
        for key, value in zip(mapping.keys, mapping.values):
            name = ast.literal_eval(key)
            if not (
                isinstance(value, ast.BinOp)
                and isinstance(value.op, ast.Div)
                and getattr(value.left, "id", None) == "HOME"
                and isinstance(value.right, ast.Constant)
            ):
                raise ValueError("Inspect the existing registration")
            if name == profile["name"] and value.right.value == profile["root"]:
                continue
            if data:
                raise ValueError("Multiple legacy mappings. Review before switching.")
            data = {"name": name, "relative": value.right.value}
    if data:
        relative = Path(data["relative"])
        if (
            not PROJECT_NAME.fullmatch(data["name"])
            or relative.is_absolute()
            or not relative.parts
            or ".." in relative.parts
            or set(data) != {"name", "relative"}
        ):
            raise ValueError("Review the legacy registration")
    return data


def prepare(manifest, role, directory, old):
    binding = legacy_binding(old) if old else None
    directory.mkdir(mode=0o700)
    target = (
        {"mac": Path("Library/Application Support/GeminiArchBridge")}
        if role == "mac"
        else {
            "bridge": Path(".local/share/gemini-arch-bridge"),
            "arch": Path(".local/share/relay-gemini-wake"),
        }
    )
    target["web"] = Path(".local/share/relay-gemini-web")
    for name, item in manifest["files"].items():
        kind, _, tail = name.partition("/")
        if kind not in target:
            continue
        folder = target[kind]
        if tail.endswith((".service", ".timer")):
            folder = Path(".config/systemd/user")
        elif tail.endswith((".skill", ".swift")):
            folder = Path("manual")
        dest = directory / folder / tail
        dest.parent.mkdir(parents=True, exist_ok=True)
        body = (ROOT / name).read_bytes()
        if hashlib.sha256(body).hexdigest() != item["sha256"]:
            raise ValueError("Package changed while staging")
        with dest.open("xb") as stream:
            stream.write(body)
        dest.chmod(item["mode"])
    if binding:
        path = directory / target["mac" if role == "mac" else "bridge"] / "verification-project.json"
        with path.open("x") as stream:
            json.dump(binding, stream)
    return {"role": role, "legacyVerification": bool(binding), "installed": False}


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", type=Path)
    parser.add_argument("--role", choices=["mac", "arch"])
    parser.add_argument("--previous-bridge", type=Path)
    a = parser.parse_args()
    m = verify()
    summary = {"buildId": m["buildId"], "files": len(m["files"])}
    if a.prepare and a.role:
        summary.update(prepare(m, a.role, a.prepare, a.previous_bridge))
    elif a.prepare or a.role or a.previous_bridge:
        parser.error("Use --prepare NEW_DIRECTORY --role mac|arch [--previous-bridge OLD_BRIDGE]")
    print(json.dumps(summary))
