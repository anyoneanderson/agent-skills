# agent-bus Protocol and Storage Reference

## 1. Directory Layout (`~/.agent-bus/`)

Override the root directory with `AGENT_BUS_HOME` when testing or isolating environments. All directories use mode `0700` and all JSON files are written atomically via temporary `0600` files and `rename`.

```text
~/.agent-bus/
├── hosts.json                        # Optional SSH remote host mapping
└── peers/
    └── <agent>-<sessionId>/
        ├── peer.json                 # Public session metadata returned by `list` (includes public `orca` IDs)
        ├── wakeup.json               # Local-only credentials & paths (Claude socket/token, Orca CLI path)
        ├── listener.json             # Active `watch` PID for non-Orca Antigravity CLI
        ├── orca-wake.json            # Pending Orca wake coalescing slot (cleared on hook drain, 60s TTL)
        ├── turn-state.json           # Hook-tracked turn activity (`active` / `idle`) for working-state deferral
        ├── inbox/
        │   └── m-<ts36>-<hex8>.json  # Unread message files
        ├── claiming/                 # Per-hook atomic staging directory
        ├── seen/
        │   └── m-<ts36>-<hex8>.json  # Deduplication markers (capped at latest 200 files)
        └── archive/
            └── m-<ts36>-<hex8>.json  # Claimed messages (capped at latest 100 files)
```

### Secret Separation (`peer.json` vs `wakeup.json`)

`peer.json` stores `{ id, agent, sessionId, pid, procStart, cwd, host, hasSocket, orca?, updatedAt }` and never stores `socketPath`, `socketToken`, `ORCA_PAIRING_CODE`, or local executable paths (`cliCommand`). Claude Code's `CLAUDE_CODE_MESSAGING_SOCKET` / `CLAUDE_CODE_MESSAGING_TOKEN` and Orca's resolved `cliCommand` are stored exclusively in `wakeup.json` (`0600`), so neither local `list` nor cross-host SSH `list` exposes socket credentials or host-specific binary paths.

## 2. Liveness, Orca Session Binding, and PID-Reuse Protection

1. **Hook registration (`SessionStart`, `UserPromptSubmit`, `PreInvocation`, `Stop`)**: walks up to 5 parent hops via single-PID `ps -o ppid=,lstart=,comm= -p <pid>` under `LC_ALL=C` to skip transient shells (`/bin/sh`, `zsh`, `bash`) and record the owning CLI PID plus its `lstart` timestamp (`procStart`). When `ORCA_STRUCTURED_SESSION=1` or `ORCA_TERMINAL_HANDLE` is present and `peer.orca.sessionId` is not yet cached, the hook queries `orca status --json` once (`result.caller.orcaSessionId`, with a unique-match-only fallback to `orca agent list --json` on older Orca builds) and caches `{ sessionId, kind, terminalHandle?, environment? }` in `peer.json` plus `cliCommand` in `wakeup.json`.
2. **Session listing (`list`)**: checks `process.kill(pid, 0)` in sub-millisecond time with zero `ps` calls. Dead non-Orca entries (`ESRCH`) have their `peer.json`, `wakeup.json`, and `listener.json` removed immediately. For an Orca structured chat whose child CLI process exited while idle (`state: "done"`), `list` verifies against a single batched `orca agent list --json` call and keeps the peer reachable while Orca still tracks it (`pidAlive: false`). Inside Orca (or with `--orca`), `list` also merges local and paired Orca agents from `hostScope.omittedHostSelectors`, deduplicating on `orcaSessionId`.
3. **Delivery check (`send` / `deliver-stdin`)**: verifies both `process.kill(pid, 0)` and single-PID `ps -o lstart= -p <pid>` against `peer.procStart` before writing to disk or connecting to a Unix socket. If `ps` fails transiently while the PID is alive, delivery fails closed without deleting metadata. If an Orca structured chat's PID exited or was recycled, `deliverLocal` verifies the chat via `orca agent show <orcaSessionId> --json` and keeps `pidAlive: false` so it skips stale PID-bound sockets/watchers and wakes the chat safely via Orca. If Orca reports the chat closed, stale files are pruned.

## 3. Envelope Format, Wire Limit, and Race-Free Delivery

Serialized message JSON payloads (both local and over SSH) are capped at **512 KiB** (`524,288` bytes) before dispatch.

Delivered text uses the `<agent-bus-message>` envelope with an embedded `[agent-bus-id:<msgId>]` marker:

```xml
<agent-bus-message from="claude-58a84adc@mac-dev" sender_check="local-pid" cwd="/Users/alice/app" sent="2026-12-04T02:35:25.062Z"> [agent-bus-id:m-mx8dfpxh-c631ce30]
Please confirm whether the v2 pagination cursor is opaque base64.
</agent-bus-message>
```

- `sender_check="local-pid"`: the sender ran on the same machine and its calling process tree owned the registered local peer `<from.id>` at send time.
- `sender_check="ssh-host-key"`: `ssh-endpoint.sh --from-host <alias>` authenticated the remote OS account's bus key and stamped `<from.host>`, while `<from.id>` remains self-reported within that remote account.
- `sender_check="orca-paired"`: the message was delivered directly across a paired Orca runtime (`--environment` / `--on`).
- `sender_check="unverified"`: neither local-PID ownership nor `--from-host` / paired Orca attribution was established.
- **Race-free wakeup vs. hook claim**: `deliverLocal` short-circuits already-seen message IDs (`seen/<msgId>.json`) before touching any transport. Under `--transport auto`, it attempts native direct wakeup (Claude socket or `codex queue`) *before* placing a file in `inbox/`. When native direct wakeup succeeds, the message is written directly to `archive/`. For Orca structured chats / terminals (primary wakeup for Antigravity without `watch`, fallback when Claude sockets or `codex queue` fail or go unconfirmed, or `--transport orca`), `deliverLocal` writes the payload to `inbox/` (reconciling `seen/`), then prevents Orca chat queue buildup in two layers: (1) if `orca-wake.json` is already fresh (default 60s TTL, configurable via `AGENT_BUS_ORCA_WAKE_TTL_MS`), concurrent bursts coalesce into `orca-wake-coalesced` without sending extra prompts; (2) if the target chat is actively mid-turn (`orca agent show` reports `state: "working"` and `turn-state.json` is not `"idle"`), `deliverLocal` returns `orca-working-deferred` so the current turn's `PreInvocation` / `Stop` hook absorbs `inbox/` without stacking nudges in Orca's input queue (`Stop` uses a Dekker barrier — writing `"idle"` before a final `inbox/` check — so arrivals right at turn end are never stranded). Otherwise it sends one short `[agent-bus-wake]` nudge via `orca agent send` (chat) or `orca orchestration send` (terminal), and the recipient's hook clears `orca-wake.json` before staging `inbox/` into `claiming/` and injecting `<agent-bus-message>` once.
- **Direct Orca transport (`--to orca_session_id:<id>[@env]` / `term_<handle>[@env]`)**: local registered chats route through `deliverLocal(..., { transport: "orca" })`; unregistered local chats, paired-server chats, and terminals deliver the formatted `<agent-bus-message>` envelope via `orca agent send` (switching automatically to `orca orchestration send --body-file -` for terminals, payloads > 32 KiB, or `--orca-method orchestration`).

## 4. Hook Output Contracts by Client

| Client | `inbox` (`UserPromptSubmit` / `PreInvocation`) | `turn-end` (`Stop`) | Direct Idle Wakeup |
|---|---|---|---|
| Claude Code | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | Unix socket (`CLAUDE_CODE_MESSAGING_SOCKET`); fallback to `orca agent send` / `orchestration send` in Orca |
| Codex CLI | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | `codex queue --thread <sessionId> --message <envelope>`; fallback to Orca in Orca sessions |
| Antigravity CLI (`agy`) | `{"injectSteps":[{"userMessage":"..."}]}` | `{"decision":"continue","reason":"..."}` | In Orca structured chat: `orca agent send` wake nudge (no `watch`); in Orca terminal: `orca orchestration send`; outside Orca: `agent-bus.mjs watch` exits `0` on `inbox/` arrival |
