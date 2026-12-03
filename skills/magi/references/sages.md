# Sage Adapters — Configuration and Setup

Which CLIs sit in the three seats, how `magi-run.sh` calls them, and how to swap
one out. Japanese version: [sages.ja.md](sages.ja.md).

The roster is configuration rather than part of the skill on purpose. Headless
agent CLIs appear and disappear on a scale of months — Gemini CLI ended its
individual offering in June 2026 while aggregator articles still listed it as
current — so `SKILL.md` names no CLI in its rules and reads only the field names
below.

## Resolution order

`magi-run.sh` reads the **first** file it finds:

1. `$MAGI_SAGES_FILE` — per-run override. If the variable is set and the file
   does not exist, the script stops with exit 2 rather than falling back; an
   explicit override that silently does nothing is worse than an error.
2. `./.magi/sages.json` — per-project, relative to the working directory.
3. `~/.magi/sages.json` — per-user.
4. `references/scripts/sages.default.json` — bundled default.

Only that one file is read. Nothing is merged, so a partial override file must
list **every** sage you want, not just the one you are changing.

## Top-level fields

| Field | Type | Meaning |
|---|---|---|
| `timeout_seconds` | positive integer | Per-sage wall-clock limit. Default 600 (10 minutes). `--timeout <sec>` overrides it for one invocation; the effective value appears in `preflight.json` |
| `sages` | array, 1 to 3 entries | The roster, in the order rows appear in `summary.json` and the result matrix |

Three is the maximum. The tally rules in `SKILL.md` are built on three (or two
degraded), so a config with four sages exits 2 instead of silently changing how
votes are counted.

A roster of two is accepted, and it is a degraded council even though nothing is
missing: `preflight.json` reports `available_count: 2` with an empty `missing`.
The host confirms with the user before dispatching and applies the two-sage
rules — 2-0 passes, a 1-1 split gets a single debate round. A roster of one is
rejected by the host at that point, since a single model is not a council.

The runner starts each sage in a separate process group. When the effective
timeout expires, it sends TERM to that group, waits a short bounded grace period,
then sends KILL if needed and records exit code `142`. Other sage groups keep
running. A descendant that deliberately leaves the group is outside this guarantee.

## Per-sage fields

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Display name, e.g. `MELCHIOR`. Becomes a file name in the run directory, so only `A-Z a-z 0-9 _ -`. Must be unique |
| `cli` | yes | Command checked by preflight with `command -v`. This is the name reported as missing, and the name shown next to the sage in the matrix |
| `command` | yes | Non-empty array of strings — argv, executed directly with no shell |
| `isolation_args` | no | Array of strings appended after `command` only with `--confidential`. Use it to restrict tools without changing Default scope |
| `input` | no | `"stdin"` means the prompt file is redirected to standard input. Omit it to pass the path via `{PROMPT_FILE}`. No other value is accepted |
| `extract` | yes | How to get the answer body out: a jq filter, `"answer-file"`, or `"raw"` (see below) |
| `schema_args` | no | Array of strings appended to `command` only on runs that pass `--schema-file` |
| `notes` | no | Free text for whoever reads the config next. Ignored by the script |

### Placeholders in command arrays

Placeholders in `command`, `isolation_args` and `schema_args` are substituted
element by element, never through a shell, so a path containing spaces or an
ampersand cannot be re-parsed as syntax.

| Placeholder | Replaced with |
|---|---|
| `{PROMPT_FILE}` | Absolute path of the prompt file for this sage in this round |
| `{ANSWER_FILE}` | Path the script expects the CLI to write its final answer to |
| `{SCHEMA}` | Full text of the `--schema-file` contents |
| `{MAGI_SCRIPTS_DIR}` | Absolute path of the directory holding `magi-run.sh`, for reaching a wrapper shipped beside it without hard-coding an install path |

**The prompt body never goes into `command`.** A sage receives the question
either on stdin or as a file path, because command-line arguments are readable by
every process on the machine through `ps`. The old `{PROMPT}` placeholder was
withdrawn for this reason and the config validator now rejects it by name. Each
sage must therefore have either `{PROMPT_FILE}` in `command` or
`"input": "stdin"`; a config with neither is rejected, since there would be no
way to deliver the question.

### `extract` values

| Value | Use when | Behaviour |
|---|---|---|
| jq filter, e.g. `.result` | The CLI prints a JSON envelope on stdout | Applied with `jq -er`; a missing key, `null`, or an empty result counts as a failed extraction |
| `"answer-file"` | The CLI writes its final message to a file | Reads `{ANSWER_FILE}`, which `command` must contain. Nothing is transformed |
| `"raw"` | The CLI prints the answer as plain text | Copies stdout verbatim |

A failed extraction sets `status: "error"` even when the CLI exited 0. The script
never inspects whether the answer is the JSON the host asked for — that check
belongs to the host (CON-002), which treats an unparseable answer as a degraded
sage (REQ-010).

## The bundled default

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

`notes` fields are present in the real file and elided here. Three details are
worth knowing:

- BALTHASAR runs under `--sandbox read-only`. Asking for an opinion never
  requires writing files, so the sandbox stays closed.
- BALTHASAR's trailing `-` is what makes `codex exec` read the prompt from
  stdin. It reaches `codex` through the bundled `codex-sage.sh`, for the reason
  in the next section.
- CASPER reaches `agy` through the bundled `agy-sage.sh` and is the default sage
  with `schema_args`. `agy` supports `--json-schema` in `stream-json` mode and
  emits the validated payload under `result.structured_output`, removing most
  broken-answer failures; the other two rely on the prompt instruction and the
  host's parsing.

### Web search permissions

Research mode is only as good as the sages' ability to check the web, and each
CLI gates tool use differently in headless mode. Default scope preserves the
operator's configured tools; Confidential scope applies the Web-only restrictions
below, verified on the dates noted for each adapter:

- **MELCHIOR needs `--allowedTools WebSearch WebFetch`.** Headless `claude -p`
  denies every tool that was not explicitly allowed, so without the allowlist its
  search, fetch and shell calls all come back denied: the sage answers from
  training data or reports that it could not check. With the allowlist the search
  runs. The permission stays in `command`, so Standard research can search while
  preserving configured tools. Confidential scope separately restricts which
  tools exist; an allow rule alone is not an isolation boundary.
- **BALTHASAR needs nothing extra.** Its search executes on the provider's side,
  so `--sandbox read-only` does not block it — the sandbox governs this machine's
  files, not the model's own tools. A search shows up as a `web search:` line in
  `BALTHASAR.stderr`.
- **CASPER needs `read_url(*)` allowed.** Headless `agy` soft-denies unapproved
  URL reads because nobody can answer an interactive prompt. `agy-sage.sh`
  merges `read_url(*)` into `permissions.allow` (and `write_file(*)` into
  `permissions.deny`) so built-in `search_web` and `read_url_content` run without
  prompting while local files stay protected.

### Default and Confidential tool scope

Default scope intentionally inherits the operator's tool set. The question can
therefore reach the three sage providers and providers behind configured MCP or
extension tools. The host discloses this before dispatch. `--confidential`
appends `isolation_args`; with the bundled config that limits the three default
sages to Anthropic, OpenAI and Google using the restrictions verified on the
dates recorded below:

| Sage | How MCP and plugin tools are blocked | What remains |
|---|---|---|
| MELCHIOR | `--safe-mode` disables customizations and plugins, `--no-chrome` disables the browser integration, and `--strict-mcp-config` loads an explicitly empty MCP roster. `--tools WebSearch,WebFetch` leaves only those built-ins available | WebSearch and WebFetch. Claude Code 2.1.220 reduced the local configured MCP roster to none with these isolation flags on 2026-07-30 |
| BALTHASAR | The bundled `codex-sage.sh` wrapper (below) | Nothing: the servers leave the tool registry entirely |
| CASPER | The bundled `agy-sage.sh` wrapper passes `--sandbox` and a `--settings` override denying `mcp(*)`, `command(*)`, `unsandboxed(*)`, `write_file(*)`, `read_file(*)` and `execute_url(*)` (`Deny > Ask > Allow`) | Built-in `search_web` and `read_url(*)`. MCP server tool names remain visible to the model, while calling any MCP tool (including plugin-supplied servers) is refused with `Permission denied for mcp(...). Matches user-configured deny rule.` (verified on `agy` 1.5.23, 2026-12-04) |

#### `codex-sage.sh`

Without `--confidential`, the wrapper transparently starts `codex exec` with the
given arguments and preserves configured tools. In Confidential scope it has no
single "no MCP" flag, so it splits isolation between two mechanisms:

- `--disable plugins --disable apps` handles servers supplied by plugins and
  apps. Those cannot be switched off individually — aiming
  `-c mcp_servers.<name>.enabled=false` at one makes codex fail with
  `invalid transport` instead of disabling it.
- `-c mcp_servers.<name>.enabled=false`, generated once per server, handles the
  servers the operator configured.

**The list of servers comes from `codex mcp list --json --disable plugins`, not
from reading `config.toml`.** This matters more than it sounds. TOML can declare
the same server in several ways — a `[mcp_servers.<name>]` header, an inline table
under `[mcp_servers]`, dotted `mcp_servers.<name>.command` keys, an indented
header — so a hand-written parser quietly misses some of them, and a missed server
stays enabled. Asking codex uses its own configuration loader, which also covers
settings the wrapper never sees, such as project-level configuration and a
relocated `$CODEX_HOME`. Passing `--disable plugins` to the list call keeps
plugin-supplied servers out of the result, so every name it returns is one that
`-c` can actually switch off.

With codex-cli 0.145.0 this took the registered tool count from 141 down to 19
with no MCP-backed tool left, and a question naming a tool from one of those
servers came back as "no such tool is registered".

The adapter keeps `"cli": "codex"` while `command[0]` is the wrapper: preflight
should report the CLI the user would have to install, which is `codex` itself.

**Confidential scope requires codex-cli 0.145.0 or newer**, the release
`mcp list --json` and `--disable` were verified against. An older codex rejects
the unknown flag, so BALTHASAR is recorded as no answer. Default scope does not
run this check. If only Confidential runs fail, check `codex --version` first.

The wrapper **fails closed** with exit 2 in three situations, all of them meaning
"the full set of servers to block could not be established":

- The roster call fails. codex's own message is left on stderr next to the
  refusal, which is where an unknown-flag error from an older release shows up.
- The roster is not an array of objects carrying a name.
- A name is empty, or holds anything outside `[A-Za-z0-9_-]`, so it cannot become
  a dotted `-c` path. Rename or remove that server. Note that such a name is never
  skipped in order to disable the rest: skipping is precisely how one server would
  stay enabled while the sage looked healthy.

These fail-closed checks run only in Confidential scope. In each failure case
BALTHASAR appears as `no answer (error)` with the reason in
`BALTHASAR.stderr`, and nothing is sent. A failed sage is recoverable, a question
sent to an undisclosed provider is not.

#### Known limit: the roster is a snapshot

The disable list is built once, immediately before `codex exec` starts. If the
codex configuration changes in that window — `codex mcp add` from another terminal,
an editor saving `config.toml` — a server added there is not in the list and
therefore not disabled. **Do not change codex's MCP configuration while a council
is running.**

This is a guard against accidents, not against a hostile process. Anyone able to
rewrite that configuration during the run could equally rewrite the sage config or
this wrapper, so treating the window as a security boundary would be misleading.
It is documented because an operator adding a server mid-run is a plausible
mistake, and because a reader deserves to know what the blocking does not cover.

**Swapping a sage means defining Confidential scope yourself.** The validator
checks the `isolation_args` shape, not whether the arguments work. Find the CLI's
allowlist or deny flag and plugin switch, verify that configured external tools
cannot be called with `--confidential`, and record the result in `notes`.

#### `agy-sage.sh`

`agy` requires `--input-format stream-json --output-format stream-json` to read a
prompt from stdin without putting the question into argv (`agy -p -` treats `-`
as the literal prompt text). `agy-sage.sh` handles three duties around `agy`:

- **Prompt encoding.** Reads the raw prompt from stdin and wraps it as a single
  `{"event":"user","message":{"content":...}}` NDJSON line, passing
  `--disable-slash-commands`, `--print-timeout 0s` (so `agy` never times out
  ahead of `magi-run.sh`'s own `timeout_seconds` supervisor), and `--sandbox`.
- **Default vs Confidential permissions.** Without `--confidential`, the wrapper
  reads `~/.gemini/antigravity-cli/settings.json` when present (if that file is
  malformed JSON, the wrapper fails closed with exit 2), preserves the
  operator's `permissions` rules, sets `agentMode` to `""`, adds `read_url(*)`
  to `allow`, and adds `write_file(*)` to `deny`. With `--confidential`, it
  ignores user allow rules and passes a session-only `--settings` object that
  allows `read_url(*)` while denying `mcp(*)`, `command(*)`, `unsandboxed(*)`,
  `write_file(*)`, `read_file(*)`, and `execute_url(*)`. Because Antigravity CLI
  evaluates rules in strict `Deny > Ask > Allow` order, those deny wildcards
  override any global allow rule.
- **Schema-clean answer extraction and failure detection.** `agy` writes the
  full NDJSON event stream (`init`, `step_update`, `result`) to `<SAGE>.stdout`
  for auditing. When `--json-schema` is active, `result.response` can concatenate
  an initial draft turn ahead of the schema-repaired turn while
  `result.structured_output` holds the exact validated JSON object; the wrapper
  writes `structured_output` (serialized with `tojson`) when present, and
  `result.response` otherwise, to `{ANSWER_FILE}`. If `result.status` is not
  `SUCCESS` or the answer body is empty, `agy-sage.sh` prints `result.error` to
  stderr and exits non-zero so `magi-run.sh` records `status: "error"`.

The adapter keeps `"cli": "agy"` while `command[0]` is `agy-sage.sh` so
preflight checks for `agy` on `PATH`.

## Installing and authenticating the default sages

Verified with `claude` 2.1.220, `codex-cli` 0.145.0 and `agy` 1.5.23 on macOS
and WSL2 (Ubuntu). Install commands change more often than the flags do, so
check the vendor's current instructions if one of these fails.

### MELCHIOR — Claude Code (`claude`)

```bash
npm install -g @anthropic-ai/claude-code   # or: curl -fsSL https://claude.ai/install.sh | bash
claude                                     # sign in interactively, once
claude setup-token                         # optional: long-lived token for headless use
```

### BALTHASAR — Codex CLI (`codex`)

```bash
npm install -g @openai/codex               # or: brew install codex
codex login                                # browser sign-in
codex login status                         # confirm
```

For an API key instead of a browser session:
`printenv OPENAI_API_KEY | codex login --with-api-key`.

**0.145.0 is the minimum for Confidential scope**, not just the version that
happened to be tested: `codex-sage.sh` needs `mcp list --json` and `--disable`
to isolate the run and refuses to continue without them.

### CASPER — Antigravity CLI (`agy`)

```bash
agy                                        # sign in interactively once; headless runs reuse cached credentials
agy --version                              # confirm CLI is on PATH (verified on 1.5.23+)
```

Alternatively, set `GEMINI_API_KEY` and configure `"modelProvider": "gemini"` in
`~/.gemini/antigravity-cli/settings.json`. In non-interactive environments
without cached credentials, `agy` exits with an authentication error rather than
hanging, which `magi-run.sh` records as `no answer (error)`.

## Swapping a sage: CASPER → Grok Build (`grok`)

If you prefer xAI Grok in the third seat instead of `agy`, write a full three-sage
config to `./.magi/sages.json` or `~/.magi/sages.json` replacing `CASPER` with
the verified `grok` adapter below (tested against `grok` 0.2.112):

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

Authenticate `grok` before dispatching:

```bash
grok login --device-auth                   # device-code flow; alias: --device-code
grok login --oauth                         # browser flow via auth.x.ai
```

Operational details for `grok`:

- **`--permission-mode auto` is required.** Without it the run stops at a tool
  approval prompt that nobody can answer and ends with `stopReason: "Cancelled"`.
- **Confidential scope (`isolation_args`)** limits built-in tools to
  `web_search,web_fetch` and refuses MCP calls via `--deny 'MCPTool(*)'` (tool
  schemas remain visible while calls are refused with `Denied by permission
  policy: deny rule on mcp`). Disclose xAI instead of Google as the third
  provider when this override is active.
- **Prose before JSON and quota limits.** `grok` occasionally places one sentence
  of prose before the JSON object (handled by `SKILL.md` Step 5). On the xAI free
  plan the quota is a weekly pool; exhaustion returns an error response that the
  host records as `no answer (error)` and continues degraded with two sages.

## Checking a config change

```bash
# Are the commands there, and is the file the one you expect?
MAGI_SAGES_FILE=./.magi/sages.json \
  references/scripts/magi-run.sh --out-dir /tmp/magi-check --preflight-only
```

`preflight.json` names the config file it actually read (`sages_file`), so this
is also how you confirm the resolution order picked your override rather than the
bundled default. A structural mistake — an unusable `extract`, a missing way to
deliver the prompt, a duplicate name — exits 2 and lists every problem at once.

To exercise a new adapter without spending real inference, copy a fixture from
`references/scripts/tests/fixtures/` and point it at a shell script that echoes a
canned answer. `references/scripts/tests/run-tests.sh` does exactly this for the
parallel, timeout and failure paths.
