#!/bin/sh

# The host sends a JSON document. Command substitution removes trailing JSON
# whitespace. The original handler still parses every potentially relevant event.
payload=$(/bin/cat) || exit 1
case "$1" in
  ./scripts/context.mjs)
    # The matcher routes only broker calls here. Both Relay server names contain
    # "codex". Unicode escapes may spell it differently on the wire.
    case "$payload" in
      *codex*|*'\u'*) ;;
      *) printf '%s\n' '{"decision":"allow"}'; exit 0 ;;
    esac
    ;;
  ./scripts/handoff.mjs)
    # Stop invokes Relay on errors or when a NO_TOOL_CALL event has fullyIdle=true.
    case "$payload" in
      *'\u'*|*[Ee][Rr][Rr][Oo][Rr]*|*NO_TOOL_CALL*true*|*true*NO_TOOL_CALL*) ;;
      *) printf '%s\n' '{"decision":"stop"}'; exit 0 ;;
    esac
    ;;
  *) exit 2 ;;
esac

umask 077
set -- "$1"
. ./scripts/run-node.sh <<EOF
$payload
EOF
