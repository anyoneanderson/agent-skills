#!/usr/bin/env python3
"""Convert Claude Code MCP settings into Codex CLI, Antigravity (agy), or Gemini CLI configuration."""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

TARGETS = ("codex", "agy", "gemini")

DEFAULT_DEST_BY_TARGET = {
    "agy": "~/.gemini/config/mcp_config.json",
    "gemini": "~/.gemini/settings.json",
}

BARE_TOML_KEY_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def eprint(*args: object) -> None:
    print(*args, file=sys.stderr)


def expand(path: str) -> Path:
    # Keep symlinks intact on destination paths while expanding ~ cleanly.
    return Path(path).expanduser()


def toml_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def toml_quote(value: str) -> str:
    return f'"{toml_escape(value)}"'


def toml_key(key: str) -> str:
    if BARE_TOML_KEY_RE.match(key):
        return key
    return toml_quote(key)


@dataclass
class Server:
    name: str
    type: str
    command: Optional[str]
    args: List[str]
    env: Dict[str, str]
    url: Optional[str]
    headers: Dict[str, str]


@dataclass
class ConvertedServer:
    server: Server
    supported: bool = True
    skip_reason: Optional[str] = None


def infer_server_type(payload: Dict[str, Any]) -> str:
    explicit = payload.get("type")
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip()
    if payload.get("command"):
        return "stdio"
    if payload.get("url") or payload.get("serverUrl") or payload.get("httpUrl"):
        return "http"
    return "stdio"


def load_claude_servers(source_path: Path) -> Dict[str, Server]:
    raw_text = source_path.read_text(encoding="utf-8")
    if not raw_text.strip():
        return {}
    data = json.loads(raw_text)
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in Claude config at {source_path}")
    raw_servers = data.get("mcpServers", {})
    if not isinstance(raw_servers, dict):
        raise ValueError(f"Expected top-level mcpServers object in {source_path}")

    servers: Dict[str, Server] = {}
    for name, payload in raw_servers.items():
        if not isinstance(payload, dict):
            continue
        server_type = infer_server_type(payload)
        command = payload.get("command")
        args = payload.get("args") or []
        env = payload.get("env") or {}
        headers = payload.get("headers") or {}
        url = payload.get("url") or payload.get("serverUrl") or payload.get("httpUrl")

        if not isinstance(args, list):
            raise ValueError(f"Server {name!r} has non-list args")
        if not isinstance(env, dict):
            raise ValueError(f"Server {name!r} has non-object env")
        if not isinstance(headers, dict):
            raise ValueError(f"Server {name!r} has non-object headers")

        servers[name] = Server(
            name=name,
            type=server_type,
            command=str(command) if command is not None else None,
            args=[str(arg) for arg in args],
            env={str(k): str(v) for k, v in env.items()},
            url=str(url) if url is not None else None,
            headers={str(k): str(v) for k, v in headers.items()},
        )
    return servers


def select_servers(
    servers: Dict[str, Server],
    include_names: Iterable[str],
    exclude_names: Iterable[str],
) -> List[Server]:
    includes = list(include_names)
    excludes = set(exclude_names)

    unknown_includes = [name for name in includes if name not in servers]
    if unknown_includes:
        raise ValueError(f"Unknown --server names: {', '.join(unknown_includes)}")

    unknown_excludes = [name for name in exclude_names if name not in servers]
    if unknown_excludes:
        raise ValueError(f"Unknown --exclude names: {', '.join(unknown_excludes)}")

    base = [servers[name] for name in includes] if includes else list(servers.values())
    return [srv for srv in base if srv.name not in excludes]


def validate_for_target(server: Server, target: str) -> ConvertedServer:
    if server.type == "stdio":
        if not server.command:
            raise ValueError(f"Server {server.name!r} is stdio but has no command")
        return ConvertedServer(server=server)

    if server.type in {"http", "sse", "streamable_http"}:
        if not server.url:
            raise ValueError(f"Server {server.name!r} is {server.type} but has no url")
        # Antigravity only supports Streamable HTTP for remote MCP servers.
        if target == "agy" and server.type == "sse":
            return ConvertedServer(
                server=server,
                supported=False,
                skip_reason="legacy SSE transport is unsupported by agy (Streamable HTTP required)",
            )
        return ConvertedServer(server=server)

    return ConvertedServer(
        server=server,
        supported=False,
        skip_reason=f"unsupported MCP server type {server.type!r}",
    )


def build_json_entry(server: Server, target: str) -> Dict[str, Any]:
    if server.type == "stdio":
        entry: Dict[str, Any] = {
            "command": server.command or "",
            "args": list(server.args),
        }
        if server.env:
            entry["env"] = dict(server.env)
        return entry

    if target == "agy":
        # Antigravity expects serverUrl (and rejects Gemini CLI's httpUrl).
        entry = {"serverUrl": server.url or ""}
        if server.headers:
            entry["headers"] = dict(server.headers)
        return entry

    if target == "gemini":
        # Gemini CLI distinguishes Streamable HTTP (httpUrl) from SSE (url).
        url_key = "url" if server.type == "sse" else "httpUrl"
        entry = {url_key: server.url or ""}
        if server.headers:
            entry["headers"] = dict(server.headers)
        return entry

    raise ValueError(f"JSON entry builder does not support target {target!r}")


def load_json_config(dest_path: Path) -> Dict[str, Any]:
    if not dest_path.exists():
        return {}
    raw = dest_path.read_text(encoding="utf-8")
    # Treat 0-byte placeholder config files as empty objects rather than failing JSON parse.
    if not raw.strip():
        return {}
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in destination config at {dest_path}")
    return data


def write_json_atomic(dest_path: Path, data: Dict[str, Any]) -> None:
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{dest_path.name}.",
        dir=str(dest_path.parent),
        text=True,
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        # Restrict permissions because MCP configs may hold plaintext API tokens.
        os.chmod(tmp_path, 0o600)
        tmp_path.replace(dest_path)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink()
        raise


def apply_json_target(
    items: List[ConvertedServer],
    target: str,
    dest_path: Path,
    overwrite: bool,
) -> List[str]:
    config = load_json_config(dest_path)
    mcp_servers = config.get("mcpServers")
    if mcp_servers is None:
        mcp_servers = {}
        config["mcpServers"] = mcp_servers
    elif not isinstance(mcp_servers, dict):
        raise ValueError(f"Expected mcpServers to be a JSON object in {dest_path}")

    messages: List[str] = []
    mutated = False
    for item in items:
        server = item.server
        if not item.supported:
            messages.append(f"skip {server.name}: {item.skip_reason}")
            continue
        if server.name in mcp_servers and not overwrite:
            messages.append(f"skip {server.name}: already exists in {dest_path}")
            continue
        action = "updated" if server.name in mcp_servers else "added"
        mcp_servers[server.name] = build_json_entry(server, target)
        mutated = True
        messages.append(f"{action} {server.name}")

    if mutated or not dest_path.exists():
        write_json_atomic(dest_path, config)
    return messages


def codex_list_json() -> Dict[str, dict]:
    result = subprocess.run(
        ["codex", "mcp", "list", "--json"],
        check=True,
        capture_output=True,
        text=True,
    )
    data = json.loads(result.stdout or "[]")
    if isinstance(data, list):
        return {item["name"]: item for item in data if isinstance(item, dict) and "name" in item}
    if isinstance(data, dict):
        return {item["name"]: item for item in data.get("servers", []) if isinstance(item, dict)}
    return {}


def apply_codex_target(items: List[ConvertedServer], overwrite: bool) -> List[str]:
    current = codex_list_json()
    messages: List[str] = []

    for item in items:
        server = item.server
        if not item.supported:
            messages.append(f"skip {server.name}: {item.skip_reason}")
            continue
        if server.name in current:
            if not overwrite:
                messages.append(f"skip {server.name}: already exists")
                continue
            subprocess.run(["codex", "mcp", "remove", server.name], check=True)

        if server.type == "stdio":
            cmd = ["codex", "mcp", "add", server.name]
            for key, value in sorted(server.env.items()):
                cmd.extend(["--env", f"{key}={value}"])
            cmd.append("--")
            cmd.append(server.command or "")
            cmd.extend(server.args)
            subprocess.run(cmd, check=True)
            messages.append(f"added {server.name}")
            continue

        cmd = ["codex", "mcp", "add", server.name, "--url", server.url or ""]
        subprocess.run(cmd, check=True)
        if server.headers:
            messages.append(
                f"added {server.name} (note: copy http_headers via export-toml for static header auth)"
            )
        else:
            messages.append(f"added {server.name}")

    return messages


def toml_block(item: ConvertedServer) -> Optional[str]:
    if not item.supported:
        eprint(f"skip {item.server.name}: {item.skip_reason}")
        return None
    server = item.server
    key = toml_key(server.name)
    lines = [f"[mcp_servers.{key}]"]
    if server.type == "stdio":
        lines.append(f"command = {toml_quote(server.command or '')}")
        args = ", ".join(toml_quote(arg) for arg in server.args)
        lines.append(f"args = [{args}]")
        if server.env:
            lines.append("")
            lines.append(f"[mcp_servers.{key}.env]")
            for env_key, value in sorted(server.env.items()):
                lines.append(f"{toml_key(env_key)} = {toml_quote(value)}")
    else:
        lines.append(f"url = {toml_quote(server.url or '')}")
        if server.headers:
            lines.append("")
            lines.append(f"[mcp_servers.{key}.http_headers]")
            for hdr_key, value in sorted(server.headers.items()):
                lines.append(f"{toml_key(hdr_key)} = {toml_quote(value)}")
        if server.env:
            lines.append("")
            lines.append(f"[mcp_servers.{key}.env]")
            for env_key, value in sorted(server.env.items()):
                lines.append(f"{toml_key(env_key)} = {toml_quote(value)}")
    return "\n".join(lines)


def export_json_payload(items: List[ConvertedServer], target: str) -> str:
    mcp_servers: Dict[str, Any] = {}
    for item in items:
        if not item.supported:
            eprint(f"skip {item.server.name}: {item.skip_reason}")
            continue
        mcp_servers[item.server.name] = build_json_entry(item.server, target)
    return json.dumps({"mcpServers": mcp_servers}, indent=2, ensure_ascii=False) + "\n"


def describe_server(item: ConvertedServer) -> List[str]:
    server = item.server
    lines = [f"- {server.name}: type={server.type}"]
    if server.type == "stdio":
        command_bits = [server.command or ""] + server.args
        lines.append(f"  target: {' '.join(shlex.quote(bit) for bit in command_bits)}")
    else:
        lines.append(f"  target: {server.url}")
    if server.env:
        lines.append(f"  env: {', '.join(sorted(server.env))}")
    if server.headers:
        lines.append(f"  headers: {', '.join(sorted(server.headers))}")
    if server.type != "stdio" and not server.headers and not server.env:
        lines.append("  auth: oauth or public (may require login after apply)")
    if not item.supported and item.skip_reason:
        lines.append(f"  status: skipped ({item.skip_reason})")
    return lines


def resolve_dest(target: str, explicit_dest: Optional[str]) -> Optional[Path]:
    if target == "codex":
        if explicit_dest:
            raise ValueError("--dest is only supported for JSON targets (agy, gemini)")
        return None
    raw = explicit_dest or DEFAULT_DEST_BY_TARGET[target]
    return expand(raw)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Convert Claude Code MCP settings into Codex CLI, Antigravity (agy), or Gemini CLI config."
    )
    parser.add_argument(
        "--source",
        default="~/.claude.json",
        help="Path to the Claude config JSON file (default: ~/.claude.json).",
    )
    parser.add_argument(
        "--target",
        choices=TARGETS,
        default="codex",
        help="Target agent CLI: codex, agy, or gemini (default: codex).",
    )
    parser.add_argument(
        "--dest",
        default=None,
        help="Override destination JSON file path (for agy or gemini targets).",
    )
    parser.add_argument(
        "--mode",
        choices=["dry-run", "apply", "export", "export-toml", "export-json"],
        default="dry-run",
        help="Action to perform: dry-run, apply, export, export-toml, or export-json.",
    )
    parser.add_argument(
        "--server",
        action="append",
        default=[],
        help="Server name to include. Repeat to select multiple servers.",
    )
    parser.add_argument(
        "--exclude",
        action="append",
        default=[],
        help="Server name to exclude. Repeat to skip specific servers.",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Replace existing MCP entries with the same name.",
    )
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    source_path = expand(args.source)
    if not source_path.exists():
        parser.error(f"Claude config not found: {source_path}")

    try:
        dest_path = resolve_dest(args.target, args.dest)
        servers = load_claude_servers(source_path)
        chosen = select_servers(servers, args.server, args.exclude)
        converted = [validate_for_target(server, args.target) for server in chosen]
    except ValueError as exc:
        parser.error(str(exc))
        return 2

    if args.mode == "dry-run":
        print(f"Target: {args.target}")
        print(f"Source: {source_path}")
        if dest_path is not None:
            print(f"Destination: {dest_path}")
        print(f"Servers: {len(converted)}")
        for item in converted:
            print("\n".join(describe_server(item)))
        return 0

    if args.mode == "export":
        if args.target == "codex":
            blocks = [b for b in (toml_block(item) for item in converted) if b is not None]
            print("\n\n".join(blocks), end="\n" if blocks else "")
        else:
            sys.stdout.write(export_json_payload(converted, args.target))
        return 0

    if args.mode == "export-toml":
        if args.target != "codex":
            parser.error("--mode export-toml is only valid with --target codex (use --mode export or export-json)")
        blocks = [b for b in (toml_block(item) for item in converted) if b is not None]
        print("\n\n".join(blocks), end="\n" if blocks else "")
        return 0

    if args.mode == "export-json":
        if args.target == "codex":
            parser.error("--mode export-json is only valid with --target agy or --target gemini")
        sys.stdout.write(export_json_payload(converted, args.target))
        return 0

    if args.mode == "apply":
        if args.target == "codex":
            messages = apply_codex_target(converted, overwrite=args.overwrite)
        else:
            assert dest_path is not None
            messages = apply_json_target(converted, args.target, dest_path, overwrite=args.overwrite)
        for msg in messages:
            print(msg)
        return 0

    parser.error(f"Unsupported mode: {args.mode}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
