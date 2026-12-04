#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
chmod +x "$SCRIPT_DIR/../agent-bus.mjs" "$SCRIPT_DIR/../ssh-endpoint.sh"
exec node --test "$SCRIPT_DIR/test-agent-bus.mjs"
