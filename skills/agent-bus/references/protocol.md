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

1. **Hook registration (`SessionStart`, `UserPromptSubmit`, `PreInvocation`, `Stop`)**: walks up to 5 parent hops via single-PID `ps -o ppid=,lstart=,comm= -p <pid>` under `LC_ALL=C` to skip transient shells (`/bin/sh`, `zsh`, `bash`) and record the owning CLI PID plus its `lstart` timestamp (`procStart`).
2. **Session listing (`list`)**: checks `process.kill(pid, 0)` in sub-millisecond time with zero `ps` calls. Dead entries (`ESRCH`) have their `peer.json`, `wakeup.json`, and `listener.json` removed immediately.
3. **Delivery check (`send` / `deliver-stdin`)**: verifies both `process.kill(pid, 0)` and single-PID `ps -o lstart= -p <pid>` against `peer.procStart` before writing to disk or connecting to a Unix socket. If `ps` fails transiently while the PID is alive, delivery fails closed without deleting metadata; if `lstart` mismatches, stale files are removed and misdelivery to the recycled PID is prevented.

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
- `sender_check="unverified"`: neither local-PID ownership nor `--from-host` SSH attribution was established.
- **Race-free wakeup vs. hook claim**: `deliverLocal` attempts direct wakeup (Claude socket or `codex queue`) *before* placing a file in `inbox/`. When direct wakeup transmits the payload (`wake.ok === true`, or an unconfirmed write into a live Claude socket with no refusal), the message is written directly to `archive/` so a concurrent or earlier ordinary user prompt cannot claim and double-inject it (`claude-socket-unconfirmed` still reports `wake.ok: false` so callers treat delivery as unconfirmed). Only when direct wakeup is unavailable, errors before write, or is explicitly refused/held is the message written to `inbox/`, where hooks stage files into `claiming/`, emit stdout, record `seen/<msgId>.json`, and finalize into `archive/`.

## 4. Hook Output Contracts by Client

| Client | `inbox` (`UserPromptSubmit` / `PreInvocation`) | `turn-end` (`Stop`) | Direct Idle Wakeup |
|---|---|---|---|
| Claude Code | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | JSON lines over `CLAUDE_CODE_MESSAGING_SOCKET` (`auth` + `user`) |
| Codex CLI | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | `codex queue --thread <sessionId> --message <envelope>` |
| Antigravity CLI (`agy`) | `{"injectSteps":[{"userMessage":"..."}]}` | `{"decision":"continue","reason":"..."}` | `agent-bus.mjs watch` exits `0` on `inbox/` arrival |
