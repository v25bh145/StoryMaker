"""批量探测 SQLite 文件是不是 storyDB。

入参从 stdin 读 JSON：{"paths": ["/a.db", ...]}；输出 {"results": [...]}。
只读、不迁移；每个文件最多 500ms。用 `mode=ro&immutable=1`，避免留下 -wal/-shm。
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
import time
from pathlib import Path

from storydb.db.database import SCHEMA_VERSION, sqlite_file_uri

STORY_TABLES = {"T0_1_meta", "T1_2_entity", "T2_1_beat"}


def _connect(path: str) -> sqlite3.Connection:
    uri = sqlite_file_uri(Path(path)) + "?mode=ro&immutable=1"
    con = sqlite3.connect(uri, uri=True, timeout=0.5)
    deadline = time.monotonic() + 0.5

    def guard() -> int:
        return 1 if time.monotonic() > deadline else 0

    con.set_progress_handler(guard, 10_000)
    return con


def _tables(con: sqlite3.Connection) -> set[str]:
    rows = con.execute("SELECT name FROM sqlite_master WHERE type IN ('table','view')").fetchall()
    return {str(row[0]) for row in rows}


def probe_one(path: str) -> dict:
    result = {
        "path": path,
        "kind": "error",
        "schemaVersion": 0,
        "title": os.path.basename(path).removesuffix(".db"),
        "needsMigration": False,
        "error": None,
    }
    con = None
    try:
        if not os.path.isfile(path):
            result["error"] = "文件不存在"
            return result
        con = _connect(path)
        version = int(con.execute("PRAGMA user_version").fetchone()[0] or 0)
        tables = _tables(con)
        result["schemaVersion"] = version
        result["needsMigration"] = 0 < version < SCHEMA_VERSION
        if STORY_TABLES.issubset(tables):
            result["kind"] = "story"
            try:
                row = con.execute("SELECT title FROM T0_1_meta LIMIT 1").fetchone()
                if row and row[0]:
                    result["title"] = str(row[0])
            except sqlite3.Error:
                pass
        elif tables:
            result["kind"] = "sqlite"
        else:
            result["error"] = "空数据库"
            result["kind"] = "error"
    except sqlite3.Error as exc:
        result["kind"] = "error"
        result["error"] = str(exc)
    except Exception as exc:  # noqa: BLE001 - 探测失败要回给插件，不能让整个批次挂掉
        result["kind"] = "error"
        result["error"] = str(exc)
    finally:
        if con is not None:
            try:
                con.close()
            except sqlite3.Error:
                pass
    return result


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"error": f"入参不是 JSON：{exc}"}, ensure_ascii=False))
        return 2
    paths = payload.get("paths") if isinstance(payload, dict) else []
    if not isinstance(paths, list):
        print(json.dumps({"error": "paths 必须是数组"}, ensure_ascii=False))
        return 2
    results = [probe_one(str(path)) for path in paths]
    print(json.dumps({"results": results}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
