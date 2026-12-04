# 賢者アダプター — 設定と導入

3つの席にどの CLI を座らせるか、`magi-run.sh` がそれをどう呼び出すか、どう差し
替えるかを説明する。英語版は [sages.md](sages.md)。

賢者の構成をスキル本体ではなく設定ファイルに置いているのは意図的である。
ヘッドレスのエージェント CLI は数ヶ月単位で登場と終了を繰り返す。Gemini CLI は
2026年6月に個人向け提供を終了したが、集約記事はその後も現役として紹介していた。
そのため `SKILL.md` の判断規則には特定の CLI 名を書かず、以下のフィールド名だけ
を参照する。

## 設定ファイルの探索順

`magi-run.sh` は、次の順で**最初に見つかった1ファイル**だけを読む。

1. `$MAGI_SAGES_FILE` — 実行ごとの上書き。変数が設定されているのにファイルが
   存在しない場合、既定へ戻らず exit 2 で停止する。明示した上書きが黙って無効に
   なるほうが、エラーで止まるより厄介だからである。
2. `./.magi/sages.json` — プロジェクトごと（カレントディレクトリ基準）。
3. `~/.magi/sages.json` — 利用者ごと。
4. `references/scripts/sages.default.json` — 同梱の既定。

読むのは1ファイルだけで、内容の合成はしない。1体だけ差し替えたい場合も、上書き
ファイルには使いたい**全賢者**を書く必要がある。

## トップレベルのフィールド

| フィールド | 型 | 意味 |
|---|---|---|
| `timeout_seconds` | 正の整数 | 賢者1体あたりの実時間の上限。既定は 600（10分）。`--timeout <秒>` は実行ごとに上書きし、有効値は `preflight.json` に記録される |
| `sages` | 配列（1〜3件） | 賢者の一覧。`summary.json` の行と結果マトリクスの行はこの順に並ぶ |

上限は3体である。`SKILL.md` の採決規則は3体（縮退時は2体）を前提に組んであるた
め、4体を書いた設定は採決方法を黙って変えるのではなく exit 2 で停止する。

2体の構成は受け付けるが、何も欠けていなくてもそれは縮退合議である。
`preflight.json` は `missing` を空のまま `available_count: 2` と報告する。
ホストは送信前にユーザーへ確認し、2体の規則（2対0で可決、1対1は討論1ラウンド
のみ）を適用する。1体の構成はこの時点でホストが中止する。1体は合議ではない。

runner は賢者ごとに別のプロセスグループを作る。有効なタイムアウトを超えると、
そのグループへ TERM を送り、短い上限付き猶予の後も残っていれば KILL を送り、終了
コード `142` を記録する。他の賢者グループは継続する。意図的にグループを離れた
子孫プロセスはこの保証の対象外である。

## 賢者ごとのフィールド

| フィールド | 必須 | 意味 |
|---|---|---|
| `name` | はい | 表示名（例: `MELCHIOR`）。実行ディレクトリのファイル名になるため、使える文字は `A-Z a-z 0-9 _ -` のみ。重複不可 |
| `cli` | はい | preflight が `command -v` で存在確認するコマンド名。欠落時に報告される名前であり、マトリクスで賢者名に併記される名前でもある |
| `command` | はい | 文字列の非空配列。シェルを介さず argv としてそのまま実行される |
| `isolation_args` | いいえ | 文字列の配列。`--confidential` のときだけ `command` の後ろへ追加する。既定のツール範囲を変えずに機密モードの制限を定義する |
| `input` | いいえ | `"stdin"` を指定すると、プロンプトファイルを標準入力へリダイレクトして渡す。省略すると `{PROMPT_FILE}` でパスを渡す。他の値は受け付けない |
| `extract` | はい | 回答本文の取り出し方。jq フィルタ / `"answer-file"` / `"raw"`（後述） |
| `schema_args` | いいえ | 文字列の配列。`--schema-file` を渡した実行のときだけ `command` の後ろに追加される |
| `notes` | いいえ | 次に設定を読む人向けの自由記述。スクリプトは無視する |

### コマンド配列のプレースホルダー

`command`、`isolation_args`、`schema_args` の配列要素ごとに置換し、シェルを
通さない。空白や `&` を含むパスが構文として再解釈されることはない。

| プレースホルダー | 置換される内容 |
|---|---|
| `{PROMPT_FILE}` | このラウンドでこの賢者へ送るプロンプトファイルの絶対パス |
| `{ANSWER_FILE}` | CLI が最終回答を書き出すことをスクリプトが期待するパス |
| `{SCHEMA}` | `--schema-file` で渡したファイルの全文 |
| `{MAGI_SCRIPTS_DIR}` | `magi-run.sh` が置かれたディレクトリの絶対パス。導入先のパスを設定に焼き付けずに、隣に同梱されたラッパーを起動するために使う |

**プロンプト本文は `command` に入れない。** コマンドライン引数は同一マシンの
全プロセスから `ps` で読めるため、問いは標準入力かファイルパスのどちらかで渡す。
旧 `{PROMPT}` プレースホルダーはこの理由で廃止され、設定の検査はそれを名指しで
拒否する。したがって各賢者は `command` に `{PROMPT_FILE}` を持つか、
`"input": "stdin"` を持つ必要がある。どちらも無い設定は、問いを届ける手段が無い
ため拒否される。

### `extract` に指定できる値

| 値 | 使う場面 | 動作 |
|---|---|---|
| jq フィルタ（例: `.result`） | CLI が stdout に JSON 封筒を出す | `jq -er` で適用する。キーが無い、`null`、結果が空のいずれも取り出し失敗として扱う |
| `"answer-file"` | CLI が最終メッセージをファイルへ書く | `{ANSWER_FILE}` を読む。`command` にこのプレースホルダーが必要。内容は変換しない |
| `"raw"` | CLI が回答をプレーンテキストで出す | stdout をそのまま複製する |

取り出しに失敗すると、CLI が exit 0 でも `status: "error"` になる。回答がホスト
の要求した JSON かどうかをスクリプトは検査しない。その検査はホストの担当であり
（CON-002）、解析できない回答はホストが縮退扱いにする（REQ-010）。

## 同梱の既定設定

```json
{
  "timeout_seconds": 600,
  "sages": [
    {
      "name": "MELCHIOR",
      "cli": "claude",
      "command": ["claude", "-p", "--output-format", "json", "--allowedTools", "WebSearch", "WebFetch"],
      "isolation_args": ["--safe-mode", "--no-chrome", "--mcp-config", "{\"mcpServers\":{}}", "--strict-mcp-config", "--tools", "WebSearch,WebFetch"],
      "input": "stdin",
      "extract": ".result"
    },
    {
      "name": "BALTHASAR",
      "cli": "codex",
      "command": ["{MAGI_SCRIPTS_DIR}/codex-sage.sh", "--sandbox", "read-only", "--output-last-message", "{ANSWER_FILE}", "-"],
      "isolation_args": ["--confidential"],
      "input": "stdin",
      "extract": "answer-file"
    },
    {
      "name": "CASPER",
      "cli": "agy",
      "command": ["{MAGI_SCRIPTS_DIR}/agy-sage.sh", "--output-last-message", "{ANSWER_FILE}"],
      "isolation_args": ["--confidential"],
      "input": "stdin",
      "extract": "answer-file",
      "schema_args": ["--json-schema", "{SCHEMA}"]
    }
  ]
}
```

実ファイルには `notes` も入っているが、ここでは省いた。知っておく価値がある点は
3つある。

- BALTHASAR は `--sandbox read-only` で起動する。意見を求めるだけならファイル
  書き込みは不要なので、サンドボックスは閉じたままにしておく。
- BALTHASAR の末尾の `-` が、`codex exec` に標準入力からプロンプトを読ませる。
  `codex` を直接ではなく同梱の `codex-sage.sh` 経由で起動している理由は次節にある。
- CASPER は同梱の `agy-sage.sh` 経由で `agy` を起動し、既定で唯一 `schema_args` を
  持つ。`agy` は `stream-json` モードでも `--json-schema` を受け付け、検証済みの
  JSON オブジェクトを `result.structured_output` に返すため、回答不正による失敗を
  ほぼ無くせる。他の2体はプロンプトの指示とホスト側の解析に頼る。

### Web 検索の権限

research モードの品質は、賢者が実際に Web を確認できるかで決まる。既定のツール
範囲では利用者が設定したツールを保ち、機密モードでは次の Web 専用制限を適用する。
各アダプターに記載した日付で実際の実行を確認している。

- **MELCHIOR には `--allowedTools WebSearch WebFetch` が必要。** ヘッドレスの
  `claude -p` は明示的に許可されていないツールをすべて拒否する。この許可リストが
  無いと検索・取得・シェルの呼び出しがすべて拒否され、賢者は学習データだけで答え
  るか、確認できなかったと報告する。許可リストを付けると検索が動く。この許可は
  `command` に残すため、標準リサーチでも設定済みツールを保ったまま検索できる。
  機密モードでは存在するツール自体を別途制限する。許可設定だけでは遮断にならない。
- **BALTHASAR は追加のフラグ不要。** 検索は提供元のサーバー側で実行されるため、
  `--sandbox read-only` は妨げにならない。サンドボックスが制限するのはこのマシンの
  ファイルであり、モデル側のツールではない。検索が走ると
  `BALTHASAR.stderr` に `web search:` の行が出る。
- **CASPER には `read_url(*)` の許可が必要。** ヘッドレスの `agy` は承認プロンプトに
  応答できないツール要求を自動で拒否する。`agy-sage.sh` は `permissions.allow` に
  `read_url(*)` を（`permissions.deny` に `write_file(*)` を）加えるため、組み込みの
  `search_web` と `read_url_content` が承認待ちにならず実行でき、ローカルファイルの
  書き込みは禁止される。

### 既定と機密モードのツール範囲

既定のツール範囲は、利用者が設定したツールを意図的に引き継ぐ。そのため問いは3社
の賢者提供元に加え、設定済みの MCP や拡張ツールの提供元へ届くことがある。ホストは
送信前にこれを告知する。`--confidential` は `isolation_args` を追加し、同梱の3体を
Anthropic、OpenAI、Google に限定する。以下は各欄に記録した日付で実測した制限である。

| 賢者 | MCP・プラグイン系ツールの遮断方法 | 残る部分 |
|---|---|---|
| MELCHIOR | `--safe-mode` でカスタマイズとプラグインを止め、`--no-chrome` でブラウザ連携を止め、`--strict-mcp-config` で空の MCP 一覧だけを読む。`--tools WebSearch,WebFetch` で組み込みツールも限定する | WebSearch と WebFetch。2026-07-30 に Claude Code 2.1.220 で、ローカルの設定済み MCP 一覧がこの遮断引数により0件になることを確認した |
| BALTHASAR | 同梱の `codex-sage.sh` ラッパー（後述） | 残余なし。サーバー自体がツール登録から消える |
| CASPER | 同梱の `agy-sage.sh` ラッパーが `--sandbox` と `--settings` を渡し、`mcp(*)`、`command(*)`、`unsandboxed(*)`、`write_file(*)`、`read_file(*)`、`execute_url(*)` を拒否する（優先順は `Deny > Ask > Allow`） | 組み込みの `search_web` と `read_url(*)`。MCP サーバーのツール名はモデルに見えるが、プラグイン由来を含むすべての MCP 呼び出しは `Permission denied for mcp(...). Matches user-configured deny rule.` で拒否される（2026-12-04、`agy` 1.5.23 で実測） |

#### `codex-sage.sh`

`--confidential` が無いとき、ラッパーは受け取った引数を `codex exec` へそのまま
渡し、設定済みツールを保つ。機密モードでは「MCP を全部止める」1つのフラグが無い
ため、次の2つの手段で遮断を分担する。

- `--disable plugins --disable apps` は、プラグインとアプリが供給するサーバーを
  受け持つ。これらは個別に止められない。`-c mcp_servers.<name>.enabled=false` を
  当てると、無効化ではなく `invalid transport` で失敗する。
- `-c mcp_servers.<name>.enabled=false` は、利用者が設定したサーバーを受け持ち、
  名前ごとに1組ずつ生成する。

**サーバーの一覧は `config.toml` を読むのではなく
`codex mcp list --json --disable plugins` から得ている。** これは見た目より重要
である。TOML は同じサーバーを何通りにも書ける。`[mcp_servers.<name>]` ヘッダー、
`[mcp_servers]` 直下のインラインテーブル、`mcp_servers.<name>.command` のドット
記法、インデントされたヘッダーなどである。手書きのパーサーはこのうちいくつかを
黙って取りこぼし、取りこぼされたサーバーは有効なまま残る。codex に尋ねれば codex
自身の設定読み込みを使うことになり、プロジェクト単位の設定や移動された
`$CODEX_HOME` のように、ラッパーが見ていない設定もカバーされる。一覧の呼び出しに
`--disable plugins` を付けることでプラグイン由来のサーバーが結果から外れ、返って
くる名前はすべて `-c` で実際に止められるものになる。

codex-cli 0.145.0 では、これでツール登録数が 141 から 19 に減り、MCP 由来の
ツールは1つも残らず、それらのサーバーのツールを名指しした問いには
「no such tool is registered」と返った。

アダプターは `command[0]` をラッパーにしつつ `"cli": "codex"` のままにしている。
preflight が報告すべきなのは利用者が導入する必要のある CLI であり、それは
`codex` 本体だからである。

**機密モードには codex-cli 0.145.0 以上が必要**で、`mcp list --json` と `--disable`
を検証したのがこのリリースである。これより古い codex は未知のフラグを拒否するため、
機密モードでは BALTHASAR が「回答なし」として記録される。既定のツール範囲では
この検査を行わない。機密モードだけ失敗するときは `codex --version` を確認すること。

このラッパーは、次の3つの場合に **exit 2 でフェイルクローズする。** いずれも
「遮断すべきサーバーの集合を確定できなかった」状態である。

- 一覧の呼び出しが失敗した場合。codex 自身のメッセージは停止の通知と並んで stderr
  に残る。古いリリースで未知のフラグを拒否されたときのエラーはここに出る。
- 一覧が `name` を持つオブジェクトの配列でない場合。
- 名前が空、または `[A-Za-z0-9_-]` 以外を含む場合。ドット記法の `-c` パスに変換
  できないためである。そのサーバーを改名するか削除すること。なお、そうした名前を
  読み飛ばして残りを無効化することはしない。読み飛ばしは、賢者が正常に見えたまま
  1つのサーバーだけ有効に残るという、まさにその事故の起こし方である。

これらのフェイルクローズ検査は機密モードでのみ動く。いずれの場合も BALTHASAR は
「回答なし（エラー）」として現れ、理由は
`BALTHASAR.stderr` に残り、問いは送信されない。失敗した賢者は取り戻せるが、告知して
いない提供元へ送られた問いは取り戻せない。

#### 既知の制約: 無効化リストは起動時のスナップショットである

無効化リストは `codex exec` を起動する直前に1回だけ作る。その短い間に codex の設定
が変わった場合（別の端末での `codex mcp add`、エディタによる `config.toml` の保存
など）、そこで追加されたサーバーは一覧に含まれず、したがって無効化されない。
**合議の実行中に codex の MCP 設定を変更しないこと。**

これは事故を防ぐための注意であり、悪意ある同時変更への防御ではない。実行中にその
設定を書き換えられる主体は、賢者の設定やこのラッパー自体も同様に書き換えられる。
したがってこの時間差をセキュリティ境界として扱うのは誤りである。それでも記載する
のは、実行中にサーバーを追加してしまうのは十分あり得る操作ミスであり、遮断が何を
カバーしていないかは読み手が知っておくべきことだからである。

**賢者を差し替えるときは、機密モードを自分で定義する。** 設定の検査が確認するのは
`isolation_args` の構造であり、ツール権限ではない。許可リストまたは拒否フラグと
プラグイン停止方法を調べ、`--confidential` で外部ツールを呼べないことを実行確認し、
結果をアダプターの `notes` に書き残すこと。

#### `agy-sage.sh`

`agy` でコマンドライン引数に問いを載せずに標準入力から受け取るには、
`--input-format stream-json --output-format stream-json` が必要になる（`agy -p -` は
文字どおり `-` をプロンプト本文として解釈する）。`agy-sage.sh` は `agy` の前後で
次の3つを処理する。

- **標準入力の `stream-json` 変換。** 標準入力のプロンプト全文を1行の
  `{"event":"user","message":{"content":...}}` に変換し、`--disable-slash-commands`、
  `--print-timeout 0s`（`magi-run.sh` 側の `timeout_seconds` より先に `agy` が打ち切る
  のを防ぐ）、および `--sandbox` を付けて起動する。
- **既定と機密モードの権限切り替え。** `--confidential` が無いときは
  `~/.gemini/antigravity-cli/settings.json` があれば読み取り（JSON が壊れていれば
  exit 2 で停止）、利用者の `permissions` 設定を保ったまま `agentMode` を `""` にし、
  `allow` に `read_url(*)` を、`deny` に `write_file(*)` を加える。`--confidential`
  があるときは利用者の許可設定を引き継がず、`read_url(*)` だけを許可して `mcp(*)`、
  `command(*)`、`unsandboxed(*)`、`write_file(*)`、`read_file(*)`、`execute_url(*)`
  を拒否するセッション限定の `--settings` を渡す。`agy` の権限判定は常に
  `Deny > Ask > Allow` の順なので、グローバル設定に許可規則があっても拒否が優先される。
- **スキーマ検証済み JSON の抽出と異常終了判定。** 標準出力（`<賢者名>.stdout`）には
  `init`、`step_update`、`result` の全イベントを監査用に出力する。`--json-schema`
  指定時、`result.response` にはスキーマ整形前の下書きターンが連結されることがある一方、
  `result.structured_output` には検証済みの JSON オブジェクトが入るため、ラッパーは
  `structured_output` があれば `tojson` で、無ければ `result.response` を
  `{ANSWER_FILE}` へ書き出す。`result.status` が `SUCCESS` 以外、または回答本文が空で
  あれば `result.error` を標準エラーへ出して非0終了し、`magi-run.sh` に
  `status: "error"` として記録させる。

`codex-sage.sh` と同様、`command[0]` をラッパーにしつつ `"cli": "agy"` のままにして、
preflight が `PATH` 上の `agy` 本体を検査するようにしている。

## 既定の賢者の導入と認証

macOS および WSL2（Ubuntu）上の `claude` 2.1.220、`codex-cli` 0.145.0、`agy`
1.5.23 で確認した。導入コマンドはフラグより頻繁に変わるので、失敗したら提供元の
最新の手順を確認すること。

### MELCHIOR — Claude Code (`claude`)

```bash
npm install -g @anthropic-ai/claude-code   # または: curl -fsSL https://claude.ai/install.sh | bash
claude                                     # 対話で1回サインインする
claude setup-token                         # 任意: ヘッドレス用の長期トークンを作る
```

### BALTHASAR — Codex CLI (`codex`)

```bash
npm install -g @openai/codex               # または: brew install codex
codex login                                # ブラウザでサインイン
codex login status                         # 状態を確認
```

ブラウザではなく API キーを使う場合:
`printenv OPENAI_API_KEY | codex login --with-api-key`。

**0.145.0 は機密モードの最低条件である。** 同梱の `codex-sage.sh` は遮断時に
`mcp list --json` と `--disable` を必要とし、それが無い環境では実行を続けない。

### CASPER — Antigravity CLI (`agy`)

```bash
agy                                        # 対話画面で1回サインインする（ヘッドレス実行はその認証情報を使う）
agy --version                              # PATH 上で動くことを確認（1.5.23 以降で検証済み）
```

Google アカウントの代わりに API キーを使う場合は、環境変数 `GEMINI_API_KEY` を設定し、
`~/.gemini/antigravity-cli/settings.json` に `"modelProvider": "gemini"` を書く。
未認証のまま非対話環境で起動すると `agy` は待機せず認証エラーで終了し、
`magi-run.sh` は「回答なし（エラー）」として記録する。

## 賢者の差し替え: CASPER を Grok Build (`grok`) にする

第3の席に `agy` ではなく xAI の `grok` を座らせたい場合は、`./.magi/sages.json` または
`~/.magi/sages.json` に3体分の設定を書き、`CASPER` を次の検証済みアダプター
（`grok` 0.2.112 で確認）へ置き換える。

```json
{
  "name": "CASPER",
  "cli": "grok",
  "command": ["grok", "--prompt-file", "{PROMPT_FILE}", "--output-format", "json", "--permission-mode", "auto"],
  "isolation_args": ["--tools", "web_search,web_fetch", "--deny", "MCPTool(*)"],
  "extract": ".text",
  "schema_args": ["--json-schema", "{SCHEMA}"],
  "notes": "Grok Build headless. Prompt is passed as a file path. schema_args is appended when the host supplies a schema. permission-mode auto is required because nobody can answer an approval prompt. Default scope preserves configured tools. Confidential scope limits built-ins to search and fetch and denies MCP calls; schemas may remain visible while calls are refused."
}
```

実行前に `grok` で認証しておく。

```bash
grok login --device-auth                   # デバイスコード方式（別名: --device-code）
grok login --oauth                         # auth.x.ai でのブラウザ方式
```

`grok` を使う際の注意点:

- **`--permission-mode auto` が必須。** 無ければ承認プロンプトに誰も答えられず、
  `stopReason: "Cancelled"` で途中終了して回答が残らない。
- **機密モード（`isolation_args`）** は組み込みツールを `web_search,web_fetch` に絞り、
  `--deny 'MCPTool(*)'` で MCP 呼び出しを拒否する（ツールスキーマは見えるが、呼び出しは
  `Denied by permission policy: deny rule on mcp` で拒否される）。この上書きを使うときは、
  送信前の提供元告知で Google の代わりに xAI を案内する。
- **JSON 前の散文とクォータ上限。** 要求した JSON の前に散文を1文置くことがあるが、
  ホストが JSON 部分を抽出する（`SKILL.md` の Step 5）。また、xAI 無料プランの週次
  クォータを使い切るとエラー応答が返り、ホストは「回答なし（エラー）」として2体で
  続行する。

## 設定変更の確認方法

```bash
# コマンドは存在するか、読まれた設定ファイルは意図したものか
MAGI_SAGES_FILE=./.magi/sages.json \
  references/scripts/magi-run.sh --out-dir /tmp/magi-check --preflight-only
```

`preflight.json` には実際に読み込んだ設定ファイルのパス（`sages_file`）が入る。
探索順が同梱既定ではなく自分の上書きを選んだことは、これで確認できる。構造上の
誤り（使えない `extract`、プロンプトを渡す手段が無い、`name` の重複など）は
exit 2 で停止し、問題点を一度にすべて列挙する。

新しいアダプターを実際の推論を使わずに試すには、
`references/scripts/tests/fixtures/` の設定をコピーし、決まった回答を echo する
シェルスクリプトを指すように書き換える。並列・タイムアウト・障害の経路は
`references/scripts/tests/run-tests.sh` がこの方法で検証している。
