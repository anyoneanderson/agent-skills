# agent-bus プロトコル・保存仕様リファレンス

## 1. ディレクトリ構成（`~/.agent-bus/`）

テストや環境分離では環境変数 `AGENT_BUS_HOME` でルートディレクトリを変更できます。すべてのディレクトリは権限 `0700`、すべての JSON ファイルは権限 `0600` の一時ファイル作成とリネームで原子的に書き込まれます。

```text
~/.agent-bus/
├── hosts.json                        # リモート SSH 接続先マップ（単一マシン運用では不要）
└── peers/
    └── <agent>-<sessionId>/
        ├── peer.json                 # `list` が返す公開セッション情報
        ├── wakeup.json               # ローカル専用の秘密情報（Claude ソケットパス・トークン）
        ├── listener.json             # Antigravity CLI 向け `watch` の稼働 PID
        ├── inbox/
        │   └── m-<ts36>-<hex8>.json  # 未読メッセージ
        └── archive/
            └── m-<ts36>-<hex8>.json  # 回収済みメッセージ（最新100件を超えた古い順から削除）
```

### 秘密情報の分離（`peer.json` と `wakeup.json`）

`peer.json` には `{ id, agent, sessionId, pid, procStart, cwd, host, hasSocket, updatedAt }` だけを記録し、`socketPath` と `socketToken` は一切含めません。Claude Code の `CLAUDE_CODE_MESSAGING_SOCKET` と `CLAUDE_CODE_MESSAGING_TOKEN` は `wakeup.json`（権限 `0600`）にのみ保存されるため、ローカルの `list` でも SSH 越しの `list` でもトークンが外部へ出ません。

## 2. 生存確認と PID 再利用への保護

1. **フック登録時（`SessionStart`、`UserPromptSubmit`、`PreInvocation`、`Stop`）**：`LC_ALL=C` を固定した単一 PID 指定の `ps -o ppid=,lstart=,comm= -p <pid>` で最大5段まで親をたどり、短命なシェル（`/bin/sh`、`zsh`、`bash`）を飛び越えて CLI 本体の PID と開始時刻（`procStart`）を記録します。
2. **一覧取得時（`list`）**：`ps` を呼ばず `process.kill(pid, 0)` のみで判定し、消滅済み（`ESRCH`）のエントリは `peer.json`・`wakeup.json`・`listener.json` を即座に削除します。
3. **配送時（`send` / `deliver-stdin`）**：`process.kill(pid, 0)` に加えて単一 PID 指定の `ps -o lstart= -p <pid>` で `peer.procStart` との一致を確認してから保存とソケット通信を行います。PID が生存中なのに `ps` が一時失敗した場合は設定を消さずに配送を拒否し、開始時刻が不一致だった場合は再利用された別プロセスと判定して古い設定を削除し誤配送を防ぎます。

## 3. エンベロープ形式・サイズ上限・競合しない配送手順

シリアライズ後のメッセージ JSON（ローカル保存および SSH 標準入力転送）の上限は **512 KiB**（`524,288` バイト）であり、送信前に検査します。

配送される本文は、`[agent-bus-id:<msgId>]` マーカーを含む `<agent-bus-message>` 形式で包まれます。

```xml
<agent-bus-message from="claude-58a84adc@mac-dev" sender_check="local-pid" cwd="/Users/alice/app" sent="2026-12-04T02:35:25.062Z"> [agent-bus-id:m-mx8dfpxh-c631ce30]
v2 のページネーションカーソルが不透明な base64 文字列かどうか確認してください。
</agent-bus-message>
```

- `sender_check="local-pid"`：同一マシン上の送信であり、呼び出しプロセスツリーが登録済みローカルピア `<from.id>` の所有 PID と一致したことを示します。
- `sender_check="ssh-host-key"`：受信側の `ssh-endpoint.sh --from-host <alias>` がリモート OS アカウントの通信鍵を認証して `<from.host>` を確定させたことを示します（同一リモート OS アカウント内のどのセッションが送ったかまでは証明しません）。
- `sender_check="unverified"`：ローカル PID 照合も `--from-host` によるホスト鍵属性付与も行われていない状態です。
- **通常プロンプトとの競合防止**：`deliverLocal` は `inbox/` にファイルを置く前に即時復帰（Claude の Unix ソケットまたは `codex queue`）を試みます。ソケットへの書き込みが成立した場合（`wake.ok === true`、および拒否応答なしでソケットへ送信済みとなった `claude-socket-unconfirmed`）や `codex queue` が成功した場合は直接 `archive/` へ記録し、`inbox/` へ二重配置しないことで遅延到着時の二重注入を防ぎます（`claude-socket-unconfirmed` は `wake.ok: false` を返すため、送信側は未確認として扱えます）。ソケット未接続・書き込み前エラー・明示拒否（`refused` / `held`）または `codex queue` 失敗時のみ `inbox/` へ保存し、次回フックが `claiming/` への退避・標準出力フラッシュ確認・`seen/` 記録を経て `archive/` へ移します。

## 4. CLI 別のフック出力と即時復帰方式

| CLI | `inbox`（`UserPromptSubmit` / `PreInvocation`） | `turn-end`（`Stop`） | 待機中の即時復帰方式 |
|---|---|---|---|
| Claude Code | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | `CLAUDE_CODE_MESSAGING_SOCKET` へ `auth` 行と `user` 行の JSON を送信 |
| Codex CLI | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | `codex queue --thread <sessionId> --message <envelope>` を実行 |
| Antigravity CLI（`agy`） | `{"injectSteps":[{"userMessage":"..."}}` | `{"decision":"continue","reason":"..."}` | `inbox/` 到着で `agent-bus.mjs watch` が終了コード `0` で終了 |
