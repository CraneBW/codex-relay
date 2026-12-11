"""Measure Relay's configured Antigravity context and its live MCP tool schemas."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

import probe


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def schema_contract(schema):
    if isinstance(schema, list):
        return [schema_contract(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    return {
        key: ({name: schema_contract(value) for name, value in child.items()}
              if key in ("properties", "$defs", "definitions") else schema_contract(child))
        for key, child in schema.items() if key not in ("description", "title", "examples")
    }


def context(checkout):
    root = checkout.resolve()
    config = json.loads((root / "mcp_config.json").read_text())
    eager = config["mcpServers"]["relay"]["tools"]
    rule = (root / "rules/AGENTS.md").read_text()
    skill = (root / "skills/codex-playbook/SKILL.md").read_text()
    header = skill.split("---", 2)[1]
    catalog = "\n".join(line for line in header.splitlines() if line.startswith(("name: ", "description: ")))
    assert "name: codex-playbook" in catalog and "description: " in catalog
    previous = probe.ROOT
    probe.ROOT = root
    try:
        client = probe.MCP()
        try:
            tools = client.req("tools/list", {})["tools"]
        finally:
            client.close()
    finally:
        probe.ROOT = previous
    declared = {tool["name"] for tool in tools}
    assert {name for name, option in eager.items() if option.get("eager")} <= declared
    return rule, catalog, skill, tools, [tool for tool in tools if eager.get(tool["name"], {}).get("eager")]


def measure(checkout, encoder):
    root = checkout.resolve()
    rule, catalog, skill, tools, eager = context(root)

    def size(text):
        values = {"bytes": len(text.encode())}
        if encoder:
            values["estimatedTokens"] = len(encoder.encode_ordinary(text))
        return values

    descriptions = [{"name": tool["name"], "description": tool["description"], "parameters": tool["inputSchema"]}
                    for tool in eager]
    initial = "\n".join((rule, catalog, compact(descriptions)))
    contract = [{
        "name": tool["name"], "input": schema_contract(tool["inputSchema"]),
        "annotations": tool.get("annotations"), "meta": tool.get("_meta"),
    } for tool in tools]
    contract_hash = hashlib.sha256(json.dumps(contract, sort_keys=True).encode()).hexdigest()
    return {
        "revision": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip(),
        "estimateEncoding": encoder.name if encoder else None,
        "alwaysOnRule": size(rule),
        "skillCatalog": size(catalog),
        "skillOnDemand": size(skill),
        "mcpToolList": size(compact({"tools": tools})),
        "configuredEagerTools": {tool["name"]: size(compact(tool)) for tool in eager},
        "advertisedToolContractSha256": contract_hash,
        "sessionContextEstimate": size(initial),
        "contextWithExplicitPlaybookEstimate": size(initial + "\n" + skill),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", required=True, type=Path)
    parser.add_argument("--encoding", help="Optional tiktoken tokenizer for an input-size estimate")
    options = parser.parse_args()
    tokenizer = None
    if options.encoding:
        import tiktoken
        tokenizer = tiktoken.get_encoding(options.encoding)
    print(json.dumps(measure(options.checkout, tokenizer), ensure_ascii=False, indent=2))
