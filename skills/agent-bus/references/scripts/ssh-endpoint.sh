#!/bin/sh
# Forced-command SSH endpoint for agent-bus.
# Configure in ~/.ssh/authorized_keys:
#   from="100.64.0.0/10",command="/path/to/ssh-endpoint.sh --from-host <alias>",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty <pubkey>
set -eu

export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/Applications/Orca.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

FROM_HOST=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --from-host)
      if [ "$#" -lt 2 ]; then
        echo '{"ok":false,"error":"ssh-endpoint: missing value for --from-host"}' >&2
        exit 2
      fi
      FROM_HOST="$2"
      shift 2
      ;;
    --from-host=*)
      FROM_HOST="${1#--from-host=}"
      shift 1
      ;;
    *)
      echo '{"ok":false,"error":"ssh-endpoint: unknown endpoint argument"}' >&2
      exit 2
      ;;
  esac
done

if [ -n "$FROM_HOST" ]; then
  case "$FROM_HOST" in
    *[!a-zA-Z0-9._-]*|-*|*..*)
      echo '{"ok":false,"error":"ssh-endpoint: invalid --from-host alias"}' >&2
      exit 2
      ;;
  esac
fi

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
CMD="${SSH_ORIGINAL_COMMAND:-}"

case "$CMD" in
  list)
    exec node "$SCRIPT_DIR/agent-bus.mjs" list --local --json
    ;;
  "deliver "*)
    PEER_ID="${CMD#deliver }"
    case "$PEER_ID" in
      *[!a-zA-Z0-9._-]*|""|-*|*..*)
        echo '{"ok":false,"error":"ssh-endpoint: invalid peer id"}' >&2
        exit 2
        ;;
    esac
    if [ -n "$FROM_HOST" ]; then
      exec node "$SCRIPT_DIR/agent-bus.mjs" deliver-stdin "$PEER_ID" --from-host "$FROM_HOST"
    fi
    exec node "$SCRIPT_DIR/agent-bus.mjs" deliver-stdin "$PEER_ID"
    ;;
  *)
    echo '{"ok":false,"error":"ssh-endpoint: forbidden command (only list and deliver are allowed)"}' >&2
    exit 2
    ;;
esac
