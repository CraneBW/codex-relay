#!/bin/bash
# Existing standby timer can keep this entrypoint. It now converges with the
# Antigravity host on one service label, database lock and socket.
set -euo pipefail
uid="$(/usr/bin/id -u)"
export CODEX_RELAY_SOCKET_DIR="/tmp/codex-relay-$uid"
export CODEX_RELAY_DATA="$HOME/.gemini/antigravity/sidecar_data/codex-relay/events/data"
export CODEX_RELAY_RETENTION_DAYS=0
cd "$HOME/.gemini/config/plugins/codex-relay"
exec /usr/bin/node --disable-warning=ExperimentalWarning scripts/managed-worker.mjs start ag
