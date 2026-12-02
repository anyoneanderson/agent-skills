#!/usr/bin/env python3
"""Unit tests for convert_mcp.py and convert_claude_to_codex.py."""

from __future__ import annotations

import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SCRIPTS_DIR))

import convert_mcp  # noqa: E402


SAMPLE_CLAUDE_CONFIG = {
    "mcpServers": {
        "local-stdio": {
            "type": "stdio",
            "command": "npx",
            "args": ["-y", "@example/mcp-server"],
            "env": {"API_TOKEN": "secret-token-value"},
        },
        "remote-auth-http": {
            "type": "http",
            "url": "https://api.example.com/mcp",
            "headers": {"Authorization": "Bearer secret-bearer"},
        },
        "remote-oauth": {
            "type": "http",
            "url": "https://oauth.example.com/mcp",
        },
        "legacy-sse": {
            "type": "sse",
            "url": "https://sse.example.com/sse",
            "headers": {"X-Api-Key": "sse-key"},
        },
    }
}


class ConvertMcpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp.name)
        self.source_path = self.tmp_path / "claude.json"
        self.source_path.write_text(json.dumps(SAMPLE_CLAUDE_CONFIG), encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def run_cli(self, *args: str) -> tuple[int, str, str]:
        out = io.StringIO()
        err = io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            try:
                code = convert_mcp.main(list(args))
            except SystemExit as exc:
                code = int(exc.code) if exc.code is not None else 0
        return code, out.getvalue(), err.getvalue()

    def test_dry_run_hides_secret_values_and_supports_exclude(self) -> None:
        code, stdout, _ = self.run_cli(
            "--source",
            str(self.source_path),
            "--target",
            "agy",
            "--exclude",
            "legacy-sse",
            "--mode",
            "dry-run",
        )
        self.assertEqual(code, 0)
        self.assertIn("Servers: 3", stdout)
        self.assertIn("env: API_TOKEN", stdout)
        self.assertIn("headers: Authorization", stdout)
        self.assertNotIn("secret-token-value", stdout)
        self.assertNotIn("secret-bearer", stdout)

    def test_unknown_exclude_fails_fast(self) -> None:
        code, _, stderr = self.run_cli(
            "--source",
            str(self.source_path),
            "--target",
            "agy",
            "--exclude",
            "typo-server-name",
            "--mode",
            "dry-run",
        )
        self.assertNotEqual(code, 0)
        self.assertIn("Unknown --exclude names: typo-server-name", stderr)

    def test_apply_agy_handles_zero_byte_dest_uses_server_url_and_skips_sse(self) -> None:
        dest = self.tmp_path / "mcp_config.json"
        dest.write_text("", encoding="utf-8")  # Simulate 0-byte placeholder file.

        code, stdout, _ = self.run_cli(
            "--source",
            str(self.source_path),
            "--target",
            "agy",
            "--dest",
            str(dest),
            "--mode",
            "apply",
        )
        self.assertEqual(code, 0)
        self.assertIn("added local-stdio", stdout)
        self.assertIn("added remote-auth-http", stdout)
        self.assertIn("skip legacy-sse", stdout)

        saved = json.loads(dest.read_text(encoding="utf-8"))
        servers = saved["mcpServers"]
        self.assertEqual(servers["local-stdio"]["env"]["API_TOKEN"], "secret-token-value")
        self.assertEqual(servers["remote-auth-http"]["serverUrl"], "https://api.example.com/mcp")
        self.assertEqual(
            servers["remote-auth-http"]["headers"]["Authorization"],
            "Bearer secret-bearer",
        )
        self.assertNotIn("legacy-sse", servers)
        mode = stat.S_IMODE(os.stat(dest).st_mode)
        self.assertEqual(mode, 0o600)

    def test_apply_gemini_preserves_unrelated_settings_and_splits_http_vs_sse(self) -> None:
        dest = self.tmp_path / "settings.json"
        dest.write_text(
            json.dumps(
                {
                    "selectedAuthType": "oauth-personal",
                    "mcpServers": {"existing-server": {"command": "keep-me", "args": []}},
                }
            ),
            encoding="utf-8",
        )

        code, stdout, _ = self.run_cli(
            "--source",
            str(self.source_path),
            "--target",
            "gemini",
            "--dest",
            str(dest),
            "--mode",
            "apply",
        )
        self.assertEqual(code, 0)
        self.assertIn("added legacy-sse", stdout)

        saved = json.loads(dest.read_text(encoding="utf-8"))
        self.assertEqual(saved["selectedAuthType"], "oauth-personal")
        servers = saved["mcpServers"]
        self.assertIn("existing-server", servers)
        self.assertEqual(servers["remote-auth-http"]["httpUrl"], "https://api.example.com/mcp")
        self.assertEqual(servers["legacy-sse"]["url"], "https://sse.example.com/sse")
        self.assertEqual(servers["legacy-sse"]["headers"]["X-Api-Key"], "sse-key")

    def test_backward_compatible_codex_wrapper_exports_toml_with_headers(self) -> None:
        wrapper = SCRIPTS_DIR / "convert_claude_to_codex.py"
        res = subprocess.run(
            [
                sys.executable,
                str(wrapper),
                "--source",
                str(self.source_path),
                "--server",
                "remote-auth-http",
                "--mode",
                "export-toml",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertIn("[mcp_servers.remote-auth-http]", res.stdout)
        self.assertIn("[mcp_servers.remote-auth-http.http_headers]", res.stdout)
        self.assertIn('Authorization = "Bearer secret-bearer"', res.stdout)


if __name__ == "__main__":
    unittest.main()
