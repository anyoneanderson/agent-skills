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

1. **フック登録時（`SessionStart`、`UserPromptSubmit`、`PreInvocation`、`Stop`）**：単一 PID 指定の `ps -o ppid=,lstart=,comm= -p <pid>` で最大5段まで親をたどり、短命なシェル（`/bin/sh`、`zsh`、`bash`）を飛び越えて CLI 本体の PID と開始時刻（`procStart`）を記録します。
2. **一覧取得時（`list`）**：`ps` を呼ばず `process.kill(pid, 0)` のみで判定し、消滅済み（`ESRCH`）のエントリは `peer.json`・`wakeup.json`・`listener.json` を即座に削除します。
3. **配送時（`send` / `deliver-stdin`）**：`process.kill(pid, 0)` に加えて単一 PID 指定の `ps -o lstart= -p <pid>` で `peer.procStart` との一致を確認してから `inbox/` 保存とソケット通信を行うため、OS によって同じ PID が別プロセスへ再利用されていても誤配送しません。

## 3. エンベロープ形式と二重注入防止

配送される本文は、`[agent-bus-id:<msgId>]` マーカーを含む `<agent-bus-message>` 形式で包まれます。

```xml
<agent-bus-message from="claude-58a84adc@mac-dev" verified="true" cwd="/Users/alice/app" sent="2026-12-04T02:35:25.062Z"> [agent-bus-id:m-mx8dfpxh-c631ce30]
v2 のページネーションカーソルが不透明な base64 文字列かどうか確認してください。
</agent-bus-message>
```

- `verified="true"` は、送信実行時の呼び出しプロセスツリーがローカルの登録済みピア `<from.id>` の所有 PID と一致したことを示します。
- Claude の Unix ソケットや `codex queue` による即時復帰で本文がプロンプトとして渡された場合、直後に走る `UserPromptSubmit` フックは標準入力内の `[agent-bus-id:<msgId>]` を検出して `inbox/<msgId>.json` を `archive/` へ移動するだけで終了し、`additionalContext` への二重出力を行いません。

## 4. CLI 別のフック出力と即時復帰方式

| CLI | `inbox`（`UserPromptSubmit` / `PreInvocation`） | `turn-end`（`Stop`） | 待機中の即時復帰方式 |
|---|---|---|---|
| Claude Code | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | `CLAUDE_CODE_MESSAGING_SOCKET` へ `auth` 行と `user` 行の JSON を送信 |
| Codex CLI | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | `codex queue --thread <sessionId> --message <envelope>` を実行 |
| Antigravity CLI（`agy`） | `{"injectSteps":[{"userMessage":"..."}}` | `{"decision":"continue","reason":"..."}` | `inbox/` 到着で `agent-bus.mjs watch` が終了コード `0` で終了 |
