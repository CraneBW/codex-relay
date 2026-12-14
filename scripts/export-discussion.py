"""Export complete Astra answers from a local Codex rollout without starting Relay."""
import argparse
import json
import os
from pathlib import Path
import re
from uuid import UUID


def source_path(source):
    path = Path(source).expanduser()
    if path.is_file():
        return path
    thread = str(UUID(source))
    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    paths = [p for folder in ("sessions", "archived_sessions")
             for p in (home / folder).rglob(f"rollout-*-{thread}.jsonl")]
    if len(paths) != 1:
        raise ValueError("未找到唯一的本机原生记录，请提供执行机上的 Codex JSONL 路径。")
    return paths[0]


def answers(path):
    marker = None
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            if not line.strip():
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError:
                if line.endswith("\n"):
                    raise
                break  # A live writer may still be appending its last record.
            if item.get("type") != "response_item":
                continue
            msg = item.get("payload", {})
            if msg.get("type") != "message":
                continue
            if msg.get("role") == "user":
                marker = next((m[1] for part in msg.get("content", [])
                               if (m := re.match(r"^\[codex-relay:([a-f0-9-]{36})\](?:\n|$)", part.get("text", "")))), None)
            elif marker and msg.get("role") == "assistant" and msg.get("phase") in (None, "final_answer"):
                content = "".join(p["text"] for p in msg["content"] if p.get("type") == "output_text")
                try:
                    result = json.loads(content)
                except json.JSONDecodeError:
                    continue
                keys = ("summary", "evidence", "disagreement", "next")
                if isinstance(result, dict) and result.get("outcome") in ("done", "blocked") and all(
                        isinstance(result.get(k), str) for k in keys):
                    yield marker, result
                    marker = None


def main():
    parser = argparse.ArgumentParser(description="把指定 Codex 原生讨论记录中的 Astra 回复导出为 Markdown。")
    parser.add_argument("source", help="Codex 原生 threadId 或 JSONL 路径")
    parser.add_argument("-o", "--output", type=Path, help="新建文件路径，默认位于当前目录")
    args = parser.parse_args()
    try:
        src = source_path(args.source)
        replies = list(answers(src))
        if not replies:
            raise ValueError("记录里没有可完整解析的 Relay 讨论回复。")
        output = args.output or Path(f"{src.stem}-astra.md")
        fields = (("summary", "结论"), ("evidence", "证据"), ("disagreement", "分歧与限制"), ("next", "下一步"))
        with open(output, "x", encoding="utf-8", opener=lambda name, flags: os.open(name, flags, 0o600)) as f:
            for i, (key, result) in enumerate(replies, 1):
                f.write(f"# Astra · 第 {i} 轮\n\n{key} · {result['outcome']}\n\n")
                for field, label in fields:
                    if result[field]:
                        f.write(f"## {label}\n\n{result[field]}\n\n")
        print(f"已导出 {len(replies)} 轮回复至 {output.resolve()}")
    except (OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
