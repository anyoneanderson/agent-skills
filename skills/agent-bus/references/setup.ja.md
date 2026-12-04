# agent-bus セットアップ手順

## 1. 前提条件

- `PATH` 上に **Node.js 20 以上**があること（標準モジュールのみで動作するため `npm install` は不要）。
- 利用する CLI（**Claude Code**、**Codex CLI**、**Antigravity CLI（`agy`）** のいずれか1つ以上）が導入済みであること。
- 別マシン間でも通信する場合：端末間で公開鍵認証による SSH 接続が到達できること（Tailscale の `100.64.0.0/10` などプライベートネットワーク経由を推奨）。

## 2. 同一マシン内のセットアップ

インストール済みのスキルディレクトリ（例: `~/.agents/skills/agent-bus`）から `install` と `status` を実行します。

```bash
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs install
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs status
```

`install` は既存の他スキルのフック設定を残したまま、次の設定を冪等に追加します。

1. **Claude Code**（`~/.claude/settings.json`）：`SessionStart`、`UserPromptSubmit`、`Stop` フックを追加し、`crossSessionInbound` が未設定であれば `"accept"` を設定します（Unix ソケット経由の即時復帰を受け付けるために必要です）。
2. **Codex CLI**（`~/.codex/hooks.json`）：`SessionStart`、`UserPromptSubmit`、`Stop` フックを追加します。次回 Codex の対話 TUI を起動した際に新しいフックの信頼確認が表示されたら、一度承認してください。
3. **Antigravity CLI**（`~/.gemini/config/hooks.json`）：`"agent-bus"` グループとして `SessionStart`、`PreInvocation`、`Stop` フックを追加します。

すでに起動中の CLI セッションがある場合は、一度起動し直すと `SessionStart` フックが走って `~/.agent-bus/peers/` に登録されます。

特定の CLI だけに導入する場合や、フック設定を取り除く場合は次のコマンドを使います。

```bash
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs install --clients claude,codex
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs uninstall
```

## 3. 制限付き SSH による複数マシン間のセットアップ

`agent-bus` は常駐の中継デーモンを使わず、`list` と `send` の実行時に単発の `ssh` を呼び出します。普段のシェルログイン用 SSH 鍵とは別に `agent-bus` 専用の Ed25519 鍵を作り、受信側の `~/.ssh/authorized_keys` で強制コマンド（`ssh-endpoint.sh`）を指定することで、`list` と `deliver <peerId>` 以外のコマンド実行やポート転送をすべて禁止します。

### 手順 3.1：受信側 `sshd` の制限設定（macOS・Linux 推奨）

`/etc/ssh/sshd_config.d/05-tailscale-only.conf` を作成し、パスワード認証の無効化とプライベートアドレス帯（例: Tailscale の `100.64.0.0/10`）への絞り込みを行います。

```sshconfig
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
AllowUsers alice@100.64.0.0/10
```

macOS では `launchd` がネットワーク確立前にポート22を握るため、`ListenAddress` に Tailscale IP を書くよりも `AllowUsers <user>@100.64.0.0/10` で絞る方が再起動後も安定します。リモートログインを一度も有効にしたことがない Mac では、先に `sudo /usr/bin/ssh-keygen -A` でホスト鍵を生成してから `sudo /usr/sbin/sshd -t` で構文を確かめ、リモートログインを有効にします。

### 手順 3.2：通信専用鍵の作成と `~/.ssh/config`・`authorized_keys` の登録

**端末 A**（`mac-dev`）で、**端末 B**（`linux-box`）接続用の専用鍵を作成します。

```bash
ssh-keygen -t ed25519 -N "" -C "agent-bus-mac-to-linux" -f ~/.ssh/id_ed25519_linux_bus
```

端末 A の `~/.ssh/config` に接続先エイリアスを追加します。

```sshconfig
Host linux-box-bus
  HostName 100.64.0.20
  User alice
  Port 22
  IdentityFile ~/.ssh/id_ed25519_linux_bus
  IdentitiesOnly yes
```

**端末 B**（`linux-box`）の `~/.ssh/authorized_keys` に、`from=` と `command=` 制限を付けて公開鍵を1行追加します。

```text
from="100.64.0.0/10",command="/home/alice/.agents/skills/agent-bus/references/scripts/ssh-endpoint.sh --from-host mac-dev",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA... agent-bus-mac-to-linux
```

`--from-host mac-dev` を付けておくと、受信側でメッセージの送信元ホスト名を `mac-dev` に上書きして保存するため、送信側ペイロードによるホスト名の詐称を防げます。逆方向（`linux-box` から `mac-dev`）も同じ手順で対称に設定します。

### 手順 3.3：`~/.agent-bus/hosts.json` の配置と疎通確認

**端末 A**（`mac-dev`）の `~/.agent-bus/hosts.json`：

```json
{
  "self": "mac-dev",
  "remotes": {
    "linux-box": { "ssh": "linux-box-bus" }
  }
}
```

**端末 B**（`linux-box`）の `~/.agent-bus/hosts.json`：

```json
{
  "self": "linux-box",
  "remotes": {
    "mac-dev": { "ssh": "mac-dev-bus" }
  }
}
```

権限を `0600`（`chmod 600 ~/.agent-bus/hosts.json`）に設定したあと、次の3点を確認します。

```bash
# ピア一覧の JSON が返ること
ssh linux-box-bus list

# 任意コマンドが終了コード 2 で拒否されること
ssh linux-box-bus "uname -a"

# status でリモートが reachable と表示されること
node ~/.agents/skills/agent-bus/references/scripts/agent-bus.mjs status
```
