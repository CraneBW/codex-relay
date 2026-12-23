"""Local development only. JSON Lines on stdio, one fixed read-only fixture. No listener."""

import json
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parent
LIB = Path.home() / ".local/share/relay-gemini-web"
sys.path.insert(0, str(LIB))

from relay_web import Session, Terminal  # noqa: E402


def main():
    selected = BASE / "fixture"
    selected.mkdir(exist_ok=True, mode=0o700)
    state = Path.home() / ".local/state/relay-gemini-web/extension-development"
    session = Session(state, "arch:local-development:read-only", Terminal(lambda: (selected, False)))
    for line in sys.stdin.buffer:
        try:
            if len(line) > 409600:
                raise ValueError("Request too large")
            reply = session.handle(json.loads(line))
        except (ValueError, UnicodeError, RecursionError):
            reply = {"id": None, "v": 1, "ok": False, "error": "invalid_or_stale"}
        print(json.dumps(reply, allow_nan=False, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
