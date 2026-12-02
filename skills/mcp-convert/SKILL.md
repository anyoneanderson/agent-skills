---
name: mcp-convert
description: |
  MCP config converter for agent CLIs.

  Converts Claude Code MCP settings into Codex CLI, Antigravity (agy),
  or Gemini CLI MCP configuration while preserving commands, env values,
  and HTTP headers.

  Use this when the user wants to:
  - migrate MCP servers from Claude Code to Codex CLI, Antigravity (agy), or Gemini CLI
  - sync or export Claude Code MCP settings into another agent CLI

  English triggers:
  - "convert Claude MCP to Codex"
  - "convert Claude MCP to agy"
  - "convert Claude MCP to Gemini"
  - "migrate MCP config"
  - "sync MCP settings from Claude Code"

  日本語トリガー:
  - 「Claude CodeのMCPをCodexに変換」
  - 「ClaudeのMCP設定をagyに移行」
  - 「ClaudeのMCP設定をGeminiに変換」
  - 「MCP設定を移行」
  - 「claudeのmcpServersを移行」
license: MIT
---

# mcp-convert — Convert MCP Configuration

Convert Claude Code MCP settings (`~/.claude.json`) into Codex CLI, Antigravity (`agy`), or Gemini CLI MCP configuration.

## Language Rules

1. Auto-detect the user's language and respond in the same language.
2. Prefer concise operational guidance over long explanation.

## Interaction Policy: AskUserQuestion

Use AskUserQuestion for user decisions when the target CLI, server subset, or apply mode is not already specified. Skip any question the user already answered in their prompt.

### Decision points

1. Target CLI (skip if specified):
   - question: `"Which target CLI should receive the MCP configuration?" / "どのCLI向けにMCP設定を変換しますか？"`
   - options:
     - `"Codex CLI (~/.codex/config.toml)" / "Codex CLI（~/.codex/config.toml）"`
     - `"Antigravity / agy (~/.gemini/config/mcp_config.json)" / "Antigravity / agy（~/.gemini/config/mcp_config.json）"`
     - `"Gemini CLI (~/.gemini/settings.json)" / "Gemini CLI（~/.gemini/settings.json）"`

2. Server selection (after running `--mode dry-run`, skip if specified):
   - question: `"Which MCP servers would you like to migrate?" / "どのMCPサーバーを移行しますか？"`
   - options:
     - `"All discovered servers (Recommended)" / "検出されたすべてのサーバー（推奨）"`
     - `"Exclude specific servers" / "一部のサーバーを除外して移行"`
     - `"Select specific servers only" / "指定したサーバーのみ移行"`

3. Execution mode (skip if the user explicitly requested immediate migration):
   - question: `"How should the conversion be executed?" / "どのモードで実行しますか？"`
   - options:
     - `"Dry-run preview only (Recommended)" / "dry-runで確認のみ（推奨）"`
     - `"Apply immediately" / "今すぐ設定へ反映する（apply）"`
     - `"Export configuration text only" / "設定テキストの出力のみ（export）"`

## What This Skill Does

This skill runs `scripts/convert_mcp.py` (with `scripts/convert_claude_to_codex.py` kept as a backward-compatible entrypoint defaulting to `--target codex`).

Target mapping:
- `codex`: Registers via `codex mcp add` or exports TOML (`[mcp_servers.<name>]`, including `.env` and `.http_headers`).
- `agy`: Merges into `~/.gemini/config/mcp_config.json` (`stdio` entries use `command`/`args`/`env`; Streamable HTTP entries use `serverUrl`/`headers`; legacy `sse` entries are reported and skipped).
- `gemini`: Merges into `~/.gemini/settings.json` while preserving unrelated settings (`httpUrl` for Streamable HTTP, `url` for `sse`, plus `headers`).

## Execution Flow

1. Confirm `~/.claude.json` exists.
2. Run `--mode dry-run` with the chosen `--target` (and `--server` / `--exclude` if given) to inspect discovered servers without printing secret values.
3. Ask any unanswered decision points via AskUserQuestion.
4. Execute `--mode apply` (or `--mode export`) with `--overwrite` when updating existing entries.
5. Verify registration:
   - `codex`: run `codex mcp list`
   - `agy`: run `agy mcp list`
   - `gemini`: run `gemini mcp list` (or inspect `mcpServers` keys in `~/.gemini/settings.json` if the binary is absent)
6. Remind the user if any migrated remote HTTP servers use interactive OAuth and need initial login in the target CLI.

## Recommended Commands

Resolve `<skill-dir>` to the directory containing this `SKILL.md`.

### Preview (`dry-run`)

```bash
python3 <skill-dir>/scripts/convert_mcp.py --target agy --mode dry-run
```

### Apply with exclusions

```bash
python3 <skill-dir>/scripts/convert_mcp.py --target agy --mode apply --overwrite \
  --exclude example-server-a --exclude example-server-b
```

### Export native format (TOML for `codex`, JSON for `agy` / `gemini`)

```bash
python3 <skill-dir>/scripts/convert_mcp.py --target gemini --mode export
```

## Options

| Option | Use when |
|--------|----------|
| `--target <codex\|agy\|gemini>` | Select target CLI format and destination (default: `codex`) |
| `--source <path>` | Read from a custom Claude JSON path (default: `~/.claude.json`) |
| `--dest <path>` | Override destination JSON file for `agy` or `gemini` |
| `--mode dry-run` | Preview servers, env key names, and header key names safely |
| `--mode apply` | Write/register converted MCP servers into the target |
| `--mode export` | Print target-native config (TOML for `codex`, JSON for `agy`/`gemini`) |
| `--mode export-toml` | Backward-compatible TOML export for `--target codex` |
| `--mode export-json` | Print JSON payload for `--target agy` or `--target gemini` |
| `--server <name>` | Include only selected server names (repeatable) |
| `--exclude <name>` | Skip selected server names (repeatable) |
| `--overwrite` | Replace existing MCP entries of the same name |

## Error Handling

- If `~/.claude.json` is missing or malformed, report the file path and stop without mutating target files.
- If `--server` or `--exclude` names a server absent from `~/.claude.json`, report the unknown name so typos (for example, misspelled server identifiers) are caught before applying.
- If a server uses a transport unsupported by the target (such as legacy `sse` on `agy`), report the skip reason clearly and continue converting supported servers.

## Notes

- Secret values in `env` and `headers` are copied directly into the target configuration file (written with `0600` permissions for JSON targets) and are never printed in `dry-run` output.
- Project-local `projects.<path>.mcpServers` entries in `~/.claude.json` are separate from top-level global `mcpServers`; inspect them separately if needed.
