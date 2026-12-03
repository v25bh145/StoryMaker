"""测试公用件：建库、灌 seed。所有测试离线运行，不联网。"""
from __future__ import annotations

import pathlib
import sqlite3

from storydb.db import schema_sql

ROOT = pathlib.Path(__file__).resolve().parent.parent


def new_db(path: pathlib.Path) -> sqlite3.Connection:
    con = sqlite3.connect(path)
    con.executescript(schema_sql())
    con.execute("PRAGMA foreign_keys = ON")
    return con


def seed_db(path: pathlib.Path) -> sqlite3.Connection:
    con = new_db(path)
    con.executescript((ROOT / "tests" / "fixtures" / "example_seed.sql").read_text(encoding="utf-8"))
    con.commit()
    return con
