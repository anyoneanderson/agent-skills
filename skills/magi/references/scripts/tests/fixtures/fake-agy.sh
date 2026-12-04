#!/usr/bin/env bash
# fake-agy.sh — stands in for the `agy` CLI so `agy-sage.sh` can be tested
# without a live account or network. Copied to `<case dir>/bin/agy`.
#
# Environment controls:
#   FAKE_AGY_ARGV_FILE     where to record received argv (one per line)
#   FAKE_AGY_STDIN_FILE    where to record received stdin verbatim
#   FAKE_AGY_MODE          ok (default) | structured | error-status | empty-response | exit-fail

set -uo pipefail

[ -z "${FAKE_AGY_ARGV_FILE:-}" ] || printf '%s\n' "$@" > "$FAKE_AGY_ARGV_FILE"
stdin_body="$(cat)"
[ -z "${FAKE_AGY_STDIN_FILE:-}" ] || printf '%s' "$stdin_body" > "$FAKE_AGY_STDIN_FILE"

case "${FAKE_AGY_MODE:-ok}" in
  exit-fail)
    printf '{"event":"result","result":{"conversation_id":"fake-cid","status":"ERROR","response":"","error":"fake agy hard failure"}}\n'
    exit 5
    ;;
  error-status)
    printf '{"event":"init","conversation_id":"fake-cid","init":{"permission_mode":"request-review"}}\n'
    printf '{"event":"result","result":{"conversation_id":"fake-cid","status":"ERROR","response":"","error":"fake agy envelope error"}}\n'
    exit 0
    ;;
  empty-response)
    printf '{"event":"init","conversation_id":"fake-cid","init":{"permission_mode":"request-review"}}\n'
    printf '{"event":"result","result":{"conversation_id":"fake-cid","status":"SUCCESS","response":"   \n"}}\n'
    exit 0
    ;;
  structured)
    printf '%s\n' '{"event":"init","conversation_id":"fake-cid","init":{"permission_mode":"request-review"}}'
    jq -nc '{
      event: "result",
      result: {
        conversation_id: "fake-cid",
        status: "SUCCESS",
        response: "{\"draft\":true}\n{\"position\":\"TOML\",\"rationale\":\"schema validated\",\"confidence\":\"high\"}\n",
        structured_output: {position: "TOML", rationale: "schema validated", confidence: "high"}
      }
    }'
    exit 0
    ;;
  *)
    prompt_content="$(printf '%s' "$stdin_body" | jq -r '.message.content // empty' 2>/dev/null || true)"
    printf '{"event":"init","conversation_id":"fake-cid","init":{"permission_mode":"request-review"}}\n'
    jq -nc --arg resp "fake agy answer: ${prompt_content}" \
      '{event:"result",result:{conversation_id:"fake-cid",status:"SUCCESS",response:($resp + "\n")}}'
    exit 0
    ;;
esac
