"""`python -m storydb.serve` 的入口（stdlib 转发，便于 `python -m` 与打包调用）。"""
from __future__ import annotations

import sys

from .daemon import main

if __name__ == "__main__":
    sys.exit(main())
