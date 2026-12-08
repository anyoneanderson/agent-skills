# agent-bus プロトコル・保存仕様リファレンス

## 1. ディレクトリ構成（`~/.agent-bus/`）

テストや環境分離では環境変数 `AGENT_BUS_HOME` でルートディレクトリを変更できます。すべてのディレクトリは権限 `0700`、すべての JSON ファイルは権限 `0600` の一時ファイル作成とリネームで原子的に書き込まれます。

```text
~/.agent-bus/
├── hosts.json                        # リモート SSH 接続先マップ（単一マシン運用では不要）
└── peers/
    └── <agent>-<sessionId>/
        ├── peer.json                 # `list` が返す公開セッション情報（公開 `orca` ID を含む）
        ├── wakeup.json               # ローカル専用の秘密情報・パス（Claude ソケット/トークン、Orca CLI パス）
        ├── listener.json             # Orca 外の Antigravity CLI 向け `watch` の稼働 PID
        ├── orca-wake.json            # Orca 着信合図の合流スロット（フック回収前に削除、既定 TTL 60秒）
        ├── turn-state.json           # フックが記録するターン状態（`active` / `idle`、実行中スキップ判定用）
        ├── inbox/
        │   └── m-<ts36>-<hex8>.json  # 未読メッセージ
        ├── claiming/                 # フックごとの原子的ステージング領域
        ├── seen/
        │   └── m-<ts36>-<hex8>.json  # 重複排除マーカー（最新200件を保持）
        └── archive/
            └── m-<ts36>-<hex8>.json  # 回収済みメッセージ（最新100件を超えた古い順から削除）
```

### 秘密情報の分離（`peer.json` と `wakeup.json`）

`peer.json` には `{ id, agent, sessionId, pid, procStart, cwd, host, hasSocket, orca?, updatedAt }` だけを記録し、`socketPath`、`socketToken`、`ORCA_PAIRING_CODE`、およびホスト固有の実行ファイルパス（`cliCommand`）は一切含めません。Claude Code の `CLAUDE_CODE_MESSAGING_SOCKET` / `CLAUDE_CODE_MESSAGING_TOKEN` と Orca の `cliCommand` は `wakeup.json`（権限 `0600`）にのみ保存されるため、ローカルの `list` でも SSH 越しの `list` でも資格情報やローカルパスが外部へ出ません。

## 2. 生存確認・Orca セッション紐付け・PID 再利用への保護

1. **フック登録時（`SessionStart`、`UserPromptSubmit`、`PreInvocation`、`Stop`）**：`LC_ALL=C` を固定した単一 PID 指定の `ps -o ppid=,lstart=,comm= -p <pid>` で最大5段まで親をたどり、短命なシェル（`/bin/sh`、`zsh`、`bash`）を飛び越えて CLI 本体の PID と開始時刻（`procStart`）を記録します。`ORCA_STRUCTURED_SESSION=1` または `ORCA_TERMINAL_HANDLE` が設定されており `peer.orca.sessionId` が未記録のときのみ、`orca status --json`（`result.caller.orcaSessionId`、古い Orca では `orca agent list --json` の一意一致のみ）を1回だけ照会し、`peer.json` と `wakeup.json` へキャッシュします。
2. **一覧取得時（`list`）**：`ps` を呼ばず `process.kill(pid, 0)` のみで判定し、消滅済み（`ESRCH`）の非 Orca エントリは即座に削除します。Orca 構造化チャットでは待機中（`state: "done"`）に子 CLI プロセスが終了している場合があるため、単発の `orca agent list --json` と照合し、Orca 側で生存中であれば `pidAlive: false` として到達可能に保ちます。Orca 環境内（または `--orca` 指定時）では、ローカルおよび `hostScope.omittedHostSelectors` のペアリング済み Orca セッションも統合し、`orcaSessionId` で重複をまとめます。
3. **配送時（`send` / `deliver-stdin`）**：`process.kill(pid, 0)` と単一 PID 指定の `ps -o lstart= -p <pid>` で `peer.procStart` の一致を確認します。PID が生存中なのに `ps` が一時失敗した場合は設定を消さずに拒否します。Orca 構造化チャットの PID が終了または再利用されていた場合は、`orca agent show <orcaSessionId> --json` で Orca 側の生存を確認し、`pidAlive: false` のまま古いソケット・`watch` を触らずに Orca 経由で安全に起動します。Orca 側で閉じられていた場合は古いファイルを削除します。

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
- `sender_check="orca-paired"`：ペアリング済み Orca ランタイム（`--environment` / `--on`）経由で直接配送されたメッセージであることを示します。
- `sender_check="unverified"`：ローカル PID 照合も `--from-host` / ペアリング済み Orca による属性付与も行われていない状態です。
- **通常プロンプト・ソケット・Orca 起動の競合防止とキュー滞留抑止**：`deliverLocal` は最初に `seen/<msgId>.json` を確認し、既読済みの再送はどのトランスポートも呼ばずに `already-seen` で終えます。既定（`--transport auto`）では既存の直接復帰（Claude ソケット、`codex queue`）を先に試し、成功時は直接 `archive/` へ記録します。Orca 構造化チャット・Orca ターミナルへの起動では、`inbox/` に保存して `seen/` と照合したうえで、2 段のガードで Orca の入力キュー滞留を防ぎます。(1) 未消費の合図スロット（`orca-wake.json`、既定 TTL 60 秒、`AGENT_BUS_ORCA_WAKE_TTL_MS` で調整可）がすでに立っていれば追加の `orca agent send` を打たず `orca-wake-coalesced` に合流します。(2) 対象チャットが実行中（`orca agent show` が `state: "working"` かつ `turn-state.json` が `"idle"` ではない）なら、`orca-working-deferred` として合図送信を省略し、進行中ターンの `PreInvocation` または `Stop` フックで回収させます（`Stop` フックは `"idle"` 書き込み直後に `inbox/` を再確認するため、ターン終了際の取りこぼしも起きません）。上記以外の待機中チャットには短い着信合図（`[agent-bus-wake]`）を 1 回だけ送り、受信側フックが `orca-wake.json` を削除してから `claiming/` へ退避して `<agent-bus-message>` を 1 回だけ注入します。
- **Orca 直接トランスポート（`--to orca_session_id:<id>[@env]` / `term_<handle>[@env]`）**：ローカルに登録済みピアが一致するチャットは `deliverLocal(..., { transport: "orca" })` を通して `inbox/`・フック注入の仕組みを維持します。未登録の Orca セッション、ペアリング先ホスト、またはターミナル宛てには `<agent-bus-message>` エンベロープを `orca agent send`（ターミナル・32 KiB 超の本文・`--orca-method orchestration` 指定時は `orca orchestration send --body-file -`）で直接送ります。

## 4. CLI 別のフック出力と即時復帰方式

| CLI | `inbox`（`UserPromptSubmit` / `PreInvocation`） | `turn-end`（`Stop`） | 待機中の即時復帰方式 |
|---|---|---|---|
| Claude Code | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | `CLAUDE_CODE_MESSAGING_SOCKET` へ JSON 送信。Orca 上では失敗・未確認時に `orca agent send` / `orchestration send` へフォールバック |
| Codex CLI | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` | `{"decision":"block","reason":"..."}` | `codex queue --thread <sessionId> --message <envelope>`。Orca 上では失敗時に Orca 起動へフォールバック |
| Antigravity CLI（`agy`） | `{"injectSteps":[{"userMessage":"..."}]}` | `{"decision":"continue","reason":"..."}` | Orca 構造化チャットでは `watch` 不要で `orca agent send` 合図により自動起動。Orca ターミナルでは `orca orchestration send`。Orca 外では `agent-bus.mjs watch` が終了コード `0` で終了 |
