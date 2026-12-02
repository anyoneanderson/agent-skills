#!/usr/bin/env python3
"""Backward-compatible entrypoint forwarding to convert_mcp.py (defaults to --target codex)."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from convert_mcp import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main())
