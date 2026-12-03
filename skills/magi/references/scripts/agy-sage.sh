#!/usr/bin/env bash
# agy-sage.sh — run Antigravity CLI (`agy`) headlessly over stream-json,
# preserving configured MCP/extension permissions by default and blocking them
# fail-closed when `--confidential` is passed.
#
# Why a wrapper is used (parallel to codex-sage.sh):
#   1. `magi-run.sh` delivers `"input": "stdin"` prompts as raw text on stdin so
#      the question never enters argv (`ps`). `agy` reads stdin turns as NDJSON
#      (`--input-format stream-json --output-format stream-json`), so this
#      wrapper encodes stdin into a single `user` event before invoking `agy`.
#   2. With `--json-schema`, `agy` places the validated JSON object in
#      `result.structured_output` while `result.response` may concatenate an
#      earlier draft turn before schema repair. Writing `structured_output` (or
#      `response` when no schema was supplied) to `--output-last-message`
#      delivers a single clean JSON body while keeping the full NDJSON event
#      stream on stdout for the audit log.
#   3. `agy` can exit 0 even when a turn produced no usable output or reported a
#      non-SUCCESS terminal status; checking `result.status == "SUCCESS"` and a
#      non-empty answer here surfaces those runs as errors instead of silent
#      empty answers.
#
# Target: bash 3.2 (stock macOS `/bin/bash`). Requires `jq` on PATH.
# Exit codes: whatever `agy` returns | 1 = non-SUCCESS or empty result |
#             2 = wrapper precondition or invalid user settings.json.

set -euo pipefail
umask 077

err() { printf 'agy-sage: %s\n' "$*" >&2; }

CONFIDENTIAL=0
ANSWER_FILE=""
AGY_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --confidential)
      CONFIDENTIAL=1
      shift
      ;;
    --output-last-message)
      [ $# -ge 2 ] || { err "--output-last-message needs a path"; exit 2; }
      ANSWER_FILE="$2"
      shift 2
      ;;
    *)
      AGY_ARGS+=("$1")
      shift
      ;;
  esac
done

[ -n "$ANSWER_FILE" ] || {
  err "missing --output-last-message <path>"
  exit 2
}

command -v jq >/dev/null 2>&1 || {
  err "jq not found on PATH, and it is required to build stream-json input and read results"
  exit 2
}

STDIN_TMP="$(mktemp "${TMPDIR:-/tmp}/agy-sage-in.XXXXXX")"
STREAM_TMP="$(mktemp "${TMPDIR:-/tmp}/agy-sage-out.XXXXXX")"
cleanup() { rm -f "$STDIN_TMP" "$STREAM_TMP"; }
trap cleanup EXIT
trap 'cleanup; exit 143' TERM INT HUP

if ! jq -Rsc 'if length == 0 then error("empty prompt") else {event: "user", message: {content: .}} end' \
  > "$STDIN_TMP" 2>/dev/null; then
  err "prompt on stdin is empty or could not be encoded as stream-json"
  exit 2
fi

SETTINGS_JSON=""
if [ "$CONFIDENTIAL" -eq 1 ]; then
  # Deny > Ask > Allow in Antigravity CLI: denying mcp(*), command(*),
  # unsandboxed(*), write_file(*), read_file(*) and execute_url(*) overrides any
  # allow rule in ~/.gemini/antigravity-cli/settings.json and leaves only
  # built-in Web search/fetch (`search_web` and `read_url(*)`).
  SETTINGS_JSON='{"agentMode":"","allowNonWorkspaceAccess":false,"toolPermission":"request-review","permissions":{"allow":["read_url(*)"],"deny":["mcp(*)","command(*)","unsandboxed(*)","write_file(*)","read_file(*)","execute_url(*)"]}}'
else
  # Default scope preserves user-configured permissions while allowing headless
  # URL fetches (`read_url(*)`) and blocking workspace file writes (`write_file(*)`).
  USER_SETTINGS="${AGY_USER_SETTINGS_FILE:-${HOME:-}/.gemini/antigravity-cli/settings.json}"
  if [ -f "$USER_SETTINGS" ]; then
    if ! SETTINGS_JSON="$(jq -ce '
      if type != "object" then error("not object") else
        {
          agentMode: "",
          permissions: (
            (.permissions // {}) as $p
            | if ($p | type) != "object" then error("bad permissions") else
                ($p + {
                  allow: ((($p.allow // []) + ["read_url(*)"]) | unique),
                  deny:  ((($p.deny  // []) + ["write_file(*)"]) | unique)
                })
              end
          )
        }
      end' "$USER_SETTINGS" 2>/dev/null)"; then
      err "cannot parse user settings file: ${USER_SETTINGS}"
      exit 2
    fi
  else
    SETTINGS_JSON='{"agentMode":"","permissions":{"allow":["read_url(*)"],"deny":["write_file(*)"]}}'
  fi
fi

RUN_RC=0
agy --input-format stream-json --output-format stream-json \
  --disable-slash-commands --print-timeout 0s --sandbox \
  --settings "$SETTINGS_JSON" \
  "${AGY_ARGS[@]+"${AGY_ARGS[@]}"}" \
  < "$STDIN_TMP" > "$STREAM_TMP" || RUN_RC=$?

# Preserve the full stream-json event trace in <SAGE>.stdout for auditing.
cat "$STREAM_TMP"

RESULT_ERR="$(jq -nr '[inputs | select(.event == "result")] | last | .result.error // empty' "$STREAM_TMP" 2>/dev/null || true)"
if [ "$RUN_RC" -ne 0 ]; then
  [ -z "$RESULT_ERR" ] || err "$RESULT_ERR"
  exit "$RUN_RC"
fi

RESULT_STATUS="$(jq -nr '[inputs | select(.event == "result")] | last | .result.status // empty' "$STREAM_TMP" 2>/dev/null || true)"
if [ "$RESULT_STATUS" != "SUCCESS" ]; then
  if [ -n "$RESULT_ERR" ]; then
    err "$RESULT_ERR"
  else
    err "agy finished with status '${RESULT_STATUS:-missing}' instead of SUCCESS"
  fi
  exit 1
fi

ANSWER_TMP="${ANSWER_FILE}.tmp.$$"
if ! jq -nr '
  [inputs | select(.event == "result")] | last
  | if . == null then empty
    elif (.result | has("structured_output")) and .result.structured_output != null then
      (.result.structured_output | tojson)
    elif (.result.response | type) == "string" and (.result.response | gsub("\\s+"; "") | length) > 0 then
      (.result.response | sub("\n$"; ""))
    else empty end
' "$STREAM_TMP" > "$ANSWER_TMP" 2>/dev/null || [ ! -s "$ANSWER_TMP" ]; then
  rm -f "$ANSWER_TMP"
  err "agy returned SUCCESS without a usable response body"
  exit 1
fi

mv -f "$ANSWER_TMP" "$ANSWER_FILE"
