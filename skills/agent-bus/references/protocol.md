# agent-bus Protocol and Storage Reference

## 1. Directory Layout (`~/.agent-bus/`)

Override the root directory with `AGENT_BUS_HOME` when testing or isolating environments. All directories use mode `0700` and all JSON files are written atomically via temporary `0600` files and `rename`.

```text
~/.agent-bus/
├── hosts.json                        # Optional SSH remote host mapping
└── peers/
    └── <agent>-<sessionId>/
        ├── peer.json                 # Public session metadata returned by `list`
        ├── wakeup.json               # Local-only secret (Claude socket path + auth token)
        ├── listener.json             # Active `watch` PID for Antigravity CLI
        ├── inbox/
        │   └── m-<ts36>-<hex8>.json  # Unread message files
        └── archive/
            └── m-<ts36>-<hex8>.json  # Claimed messages (capped at latest 100 files)
```

### Secret Separation (`peer.json` vs `wakeup.json`)

`peer.json` stores `{ id, agent, sessionId, pid, procStart, cwd, host, hasSocket, updatedAt }` and never stores `socketPath` or `socketToken`. Claude Code's `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` are stored exclusively in `wakeup.json` (`0600`), so neither local `list` nor cross-host SSH `list` exposes socket credentials.

## 2. Liveness and PID-Reuse Protection

1. **Hook registration (`SessionStart`, `UserPromptSubmit`, `PreInvocation`, `Stop`)**: walks up to 5 parent hops via single-PID `ps -o ppid=,lstart=,comm= -p <pid>` to skip transient shells (`/bin/sh`, `zsh`, `bash`) and record the owning CLI PID plus its `lstart` timestamp (`procStart`).
2. **Session listing (`list`)**: checks `process.kill(pid, 0)` in sub-millisecond time with zero `ps` calls. Dead entries (`ESRCH`) have their `peer.json`, `wakeup.json`, and `listener.json` removed immediately.
3. **Delivery check (`send` / `deliver-stdin`)**: verifies both `process.kill(pid, 0)` and single-PID `ps -o lstart= -p <pid>` against `peer.procStart` before writing to `inbox/` or connecting to a Unix socket, preventing misdelivery when the OS recycles a PID.

## 3. Envelope Format and Deduplication

Delivered text uses the `<agent-bus-message>` envelope with an embedded `[agent-bus-id:<msgId>]` marker:

```xml
<agent-bus-message from="claude-58a84adc@mac-dev" verified="true" cwd="/Users/alice/app" sent="2026-12-04T02:35:25.062Z"> [agent-bus-id:m-mx8dfpxh-c631ce30]
Please confirm whether the v2 pagination cursor is opaque base64.
</agent-bus-message>
```

- `verified="true"` means the sender's calling process tree owned the registered local peer record `<from.id>` at send time.
- When direct wakeup injects the envelope via Claude's Unix socket or `codex queue`, the subsequent `UserPromptSubmit` hook sees `[agent-bus-id:<msgId>]` in its stdin payload and moves `inbox/<msgId>.json` to `archive/` without emitting duplicate `additionalContext`.

## 4. Hook Output Contracts by Client

| Client | `inbox` (`UserPromptSubmit` / `PreInvocation`) | `turn-end` (`Stop`) | Direct Idle Wakeup |
|---|---|---|---|
| Claude Code | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | JSON lines over `CLAUDE_CODE_MESSAGING_SOCKET` (`auth` + `user`) |
| Codex CLI | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | `codex queue --thread <sessionId> --message <envelope>` |
| Antigravity CLI (`agy`) | `{"injectSteps":[{"userMessage":"..."}]}` | `{"decision":"continue","reason":"..."}` | `agent-bus.mjs watch` exits `0` on `inbox/` arrival |
