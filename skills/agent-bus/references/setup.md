# agent-bus Setup Guide

## 1. Prerequisites

- **Node.js 20 or later** on `PATH` (standard library only; no `npm install` needed).
- One or more supported CLIs installed: **Claude Code**, **Codex CLI**, **Antigravity CLI (`agy`)**.
- For multi-machine messaging: SSH public-key connectivity between hosts (a private mesh network such as Tailscale `100.64.0.0/10` is recommended).

## 2. Single-Machine Installation

Run the installer from the installed skill directory (for example `~/.agents/skills/agent-bus`):

```bash
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs install
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs status
```

What `install` configures idempotently while keeping existing hooks intact:

1. **Claude Code** (`~/.claude/settings.json`): adds `SessionStart`, `UserPromptSubmit`, and `Stop` hooks, and sets `"crossSessionInbound": "accept"` if unset so Unix socket wakeups are accepted immediately.
2. **Codex CLI** (`~/.codex/hooks.json`): adds `SessionStart`, `UserPromptSubmit`, and `Stop` hooks. On the next interactive Codex TUI launch, approve the updated hook prompt once if Codex asks to trust the new entries.
3. **Antigravity CLI** (`~/.gemini/config/hooks.json`): adds an `"agent-bus"` group with `SessionStart`, `PreInvocation`, and `Stop` hooks.

Restart already-running CLI sessions once so their `SessionStart` hook registers them under `~/.agent-bus/peers/`.

To install for a subset of clients or remove hooks cleanly:

```bash
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs install --clients claude,codex
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs uninstall
```

## 3. Multi-Machine Setup Over Restricted SSH

`agent-bus` avoids running a network bridge daemon. Instead, cross-host `list` and `send` execute a single `ssh` call using a dedicated Ed25519 key locked down with OpenSSH `authorized_keys` forced commands (`ssh-endpoint.sh`), which permits **only** `list` and `deliver <peerId>`.

### Step 3.1: Harden Incoming `sshd` (Recommended on macOS and Linux)

Restrict incoming SSH to public-key authentication and your private network range (for example Tailscale `100.64.0.0/10`) in `/etc/ssh/sshd_config.d/05-tailscale-only.conf`:

```sshconfig
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
AllowUsers alice@100.64.0.0/10
```

> **macOS note**: Using `AllowUsers <user>@100.64.0.0/10` is more reliable across reboots than `ListenAddress <tailscale-ip>`, because `launchd` binds port 22 before the Tailscale interface comes up. On a Mac where Remote Login has never been enabled before, generate host keys first with `sudo /usr/bin/ssh-keygen -A`, validate with `sudo /usr/sbin/sshd -t`, and enable Remote Login.

### Step 3.2: Create Dedicated Bus Keys and `~/.ssh/config` Entries

On **Host A** (`mac-dev`), create a key dedicated to reaching **Host B** (`linux-box`), keeping your normal interactive SSH key separate:

```bash
ssh-keygen -t ed25519 -N "" -C "agent-bus-mac-to-linux" -f ~/.ssh/id_ed25519_linux_bus
```

Add an alias in Host A's `~/.ssh/config`:

```sshconfig
Host linux-box-bus
  HostName 100.64.0.20
  User alice
  Port 22
  IdentityFile ~/.ssh/id_ed25519_linux_bus
  IdentitiesOnly yes
```

On **Host B** (`linux-box`), append Host A's `.pub` key to `~/.ssh/authorized_keys` with `from=` and `command=` restrictions:

```text
from="100.64.0.0/10",command="/home/alice/.agents/skills/agent-bus/references/scripts/ssh-endpoint.sh --from-host mac-dev",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA... agent-bus-mac-to-linux
```

 passing `--from-host mac-dev` ensures Host B stamps `from.host = "mac-dev"` on every delivered message regardless of what the caller claims. Repeat symmetrically in the reverse direction (`linux-box` to `mac-dev`).

### Step 3.3: Register Remote Aliases in `~/.agent-bus/hosts.json`

On **Host A** (`mac-dev`):

```json
{
  "self": "mac-dev",
  "remotes": {
    "linux-box": { "ssh": "linux-box-bus" }
  }
}
```

On **Host B** (`linux-box`):

```json
{
  "self": "linux-box",
  "remotes": {
    "mac-dev": { "ssh": "mac-dev-bus" }
  }
}
```

Set permissions to `0600` (`chmod 600 ~/.agent-bus/hosts.json`) and verify end-to-end:

```bash
# Must return JSON peer list
ssh linux-box-bus list

# Must be rejected with exit code 2
ssh linux-box-bus "uname -a"

# Must show remote linux-box as reachable
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs status
```

## 4. Running Inside Orca (Structured Chats, Terminals, and Paired Servers)

No extra installation steps are needed when sessions run inside Orca:

1. **No `watch` process in Orca structured chats (`ORCA_STRUCTURED_SESSION=1`)**: end your turn normally so Orca marks the chat `state: "done"` and keeps interactive chat input immediately responsive. When another session (local or over SSH) runs `agent-bus send`, `agent-bus` saves the message to `inbox/` and triggers `orca agent send` with a short wake nudge so the hook injects `<agent-bus-message>` once.
2. **CLI resolution**: `agent-bus` uses `AGENT_BUS_ORCA_BIN`, `wakeup.json`'s recorded `cliCommand`, `ORCA_CLI_COMMAND`, `orca-dev` (when `ORCA_DEV_REPO_ROOT` is set), `/Applications/Orca.app/Contents/Resources/bin/orca` on macOS, or `orca-ide` on Linux/WSL2 (never bare `orca` on Linux, to avoid the GNOME screen reader).
3. **Orca-native listing and paired servers**: inside Orca (or with `--orca`), `agent-bus list` merges local and paired Orca sessions (from `hostScope.omittedHostSelectors`, such as `--environment wsl`) alongside registered local and SSH peers. You can message Orca sessions directly with `--to orca_session_id:<id>[@env]` or `--to term_<handle>[@env]` even without SSH `hosts.json`, or force Orca delivery to a registered peer with `--transport orca`.
4. **Opting out**: set `AGENT_BUS_DISABLE_ORCA=1` (or pass `--no-orca` to `list` / `--transport native` to `send`) to bypass Orca CLI calls completely.
