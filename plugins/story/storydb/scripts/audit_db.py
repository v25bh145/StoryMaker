#!/usr/bin/env python3
"""CLI 包装：按 20 项验收清单审计 storyDB。"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from storydb.audit import main

if __name__ == "__main__":
    raise SystemExit(main())
