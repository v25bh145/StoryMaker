"""把旧版 schema 的 DB 迁移到当前版本。

迁移前先校验备份。v13–v23 按表复制到临时库后原子替换，v24–v25 在事务中原地升级。
"""
from __future__ import annotations

import os
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

from storydb.errors import SchemaError

from .database import SCHEMA_VERSION, _connect, schema_sql

# 旧表名 -> 当前表名。v13/v14 使用左边的名字。
_RENAMED = {
    "T1_5_character_profile": "T1_4_character_profile",
    "T1_6_location_profile": "T1_5_location_profile",
    "T1_7_faction_profile": "T1_6_faction_profile",
    "T1_8_relation": "T1_7_relation",
    "T1_9_world_rule": "T1_8_world_rule",
    "T1_10_plotline": "T1_9_plotline",
    "T1_11_theme": "T1_10_theme",
}
_OLD_TO_NEW = dict(_RENAMED)
_NEW_TO_OLD = {new: old for old, new in _RENAMED.items()}

# v19 -> v20 的列改名：source 列名 -> target 列名。
_COLUMN_RENAMES = {
    "T3_5_manuscript": {"parent_draft_id": "parent_manuscript_id"},
    "T3_1_episode": {"draft_id": "manuscript_id"},
    "T1_1_timeline": {"anchor_note": "description"},
    "T1_7_relation": {"note": "description"},
    "T1_8_world_rule": {"note": "description"},
    "T1_10_theme": {"note": "description"},
    "T2_3_beat_edge": {"note": "description"},
    "T2_4_foreshadow": {"note": "description"},
    "T2_5_fact": {"note": "description"},
    "T2_6_knowledge": {"note": "description"},
    "T2_8_foreshadow_beat": {"meaning": "description"},
    "T2_9_relation_beat": {"meaning": "description"},
    "T2_10_alias_beat": {"meaning": "description"},
    "T2_11_beat_plotline": {"meaning": "description"},
}

_ORDER = (
    "T0_1_meta",
    "T1_1_timeline",
    "T1_2_entity",
    "T1_3_alias",
    "T1_4_character_profile",
    "T1_5_location_profile",
    "T1_6_faction_profile",
    "T1_7_relation",
    "T1_8_world_rule",
    "T1_9_plotline",
    "T1_10_theme",
    "T2_1_beat",
    "T2_2_beat_entity",
    "T2_3_beat_edge",
    "T2_4_foreshadow",
    "T2_5_fact",
    "T2_6_knowledge",
    "T2_7_state_change",
    "T2_8_foreshadow_beat",
    "T2_9_relation_beat",
    "T2_10_alias_beat",
    "T2_11_beat_plotline",
    "T3_5_manuscript",
    "T3_1_episode",
    "T3_2_scene",
    "T3_4_shot",
    "T3_3_scene_beat",
)

_PROFILE_TABLES = {
    "T1_4_character_profile",
    "T1_5_location_profile",
    "T1_6_faction_profile",
}


def _columns(connection: sqlite3.Connection, table: str) -> list[str]:
    rows = connection.execute(f"PRAGMA table_info({table})").fetchall()
    return [str(row[1]) for row in rows if int(row[0]) >= 0]


def _table_exists(connection: sqlite3.Connection, table: str) -> bool:
    row = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name=?", (table,)
    ).fetchone()
    return row is not None


def _source_table(table: str, source_version: int) -> str:
    """v13/v14 使用旧 T1 表名；v15+ 已重命名。"""
    if table == "T3_5_manuscript" and source_version < 26:
        return "T3_5_draft"
    if source_version < 15:
        return _NEW_TO_OLD.get(table, table)
    return table


def _select_target_columns(
    source_cols: list[str], target_cols: list[str], table: str
) -> tuple[list[str], list[str]]:
    """返回 (target 列名, SELECT 表达式)，按 v19→v20 映射旧列名。"""
    renames = _COLUMN_RENAMES.get(table, {})
    old_for = {new: old for old, new in renames.items()}
    columns: list[str] = []
    expressions: list[str] = []
    for column in target_cols:
        if column in source_cols:
            columns.append(column)
            expressions.append(column)
        elif column in old_for and old_for[column] in source_cols:
            columns.append(column)
            expressions.append(f"{old_for[column]} AS {column}")
    return columns, expressions


def _copy_table(
    source: sqlite3.Connection,
    target: sqlite3.Connection,
    table: str,
    source_version: int,
) -> int:
    old_table = _source_table(table, source_version)
    if not _table_exists(source, old_table) or not _table_exists(target, table):
        return 0

    target_cols = _columns(target, table)

    if table == "T2_9_relation_beat":
        source_cols = _columns(source, old_table)
        if "publicity" in source_cols:
            common, expressions = _select_target_columns(source_cols, target_cols, table)
            placeholders = ", ".join("?" for _ in common)
            rows = source.execute(f"SELECT {', '.join(expressions)} FROM {old_table}").fetchall()
            for row in rows:
                target.execute(
                    f"INSERT INTO {table} ({', '.join(common)}) VALUES ({placeholders})",
                    tuple(row),
                )
            return len(rows)

        # v13/v14/v15：关系公开程度在关系表上，迁到 start/changed 事件。
        relation_table = _source_table("T1_7_relation", source_version)
        publicity = {
            int(row[0]): str(row[1] or "public")
            for row in source.execute(
                f"SELECT id, publicity FROM {relation_table}"
            ).fetchall()
        }
        source_cols = _columns(source, old_table)
        description_expr = (
            "meaning" if "meaning" in source_cols
            else "description" if "description" in source_cols
            else "''"
        )
        rows = source.execute(
            f"SELECT relation_id, status, beat_id, {description_expr} FROM {old_table}"
        ).fetchall()
        for relation_id, status, beat_id, description in rows:
            target.execute(
                "INSERT INTO T2_9_relation_beat "
                "(relation_id, status, beat_id, publicity, description) VALUES (?, ?, ?, ?, ?)",
                (relation_id, status, beat_id, publicity.get(int(relation_id), "public"), description or ""),
            )
        return len(rows)

    if table == "T3_3_scene_beat":
        rows = source.execute(f"SELECT scene_id, beat_id FROM {old_table}").fetchall()
        for scene_id, beat_id in rows:
            target.execute(
                "INSERT OR IGNORE INTO T3_3_scene_beat (scene_id, beat_id) VALUES (?, ?)",
                (scene_id, beat_id),
            )
        return len(rows)

    source_cols = _columns(source, old_table)
    common, select_cols = _select_target_columns(source_cols, target_cols, table)
    if table == "T2_4_foreshadow" and "importance" not in source_cols and "plant_strength" in source_cols:
        # v13-v16 的 plant_strength 是 1..3 的显眼度；迁到 1..5 的重要度。
        select_cols.append(
            "CASE plant_strength WHEN 1 THEN 2 WHEN 2 THEN 3 WHEN 3 THEN 5 ELSE 3 END AS importance"
        )
        common.append("importance")
    if not common:
        return 0
    placeholders = ", ".join("?" for _ in common)
    insert_head = f"INSERT INTO {table} ({', '.join(common)}) VALUES ({placeholders})"
    if table in _PROFILE_TABLES:
        insert_head = (
            f"INSERT OR REPLACE INTO {table} ({', '.join(common)}) VALUES ({placeholders})"
        )

    rows = source.execute(f"SELECT {', '.join(select_cols)} FROM {old_table}").fetchall()
    for row in rows:
        values = list(row)
        if table in {"T3_5_manuscript", "T3_1_episode"} and "word_count" in common:
            values[common.index("word_count")] = 0
        target.execute(insert_head, tuple(values))
    return len(rows)


def _backup(source: sqlite3.Connection, target: Path, version: int) -> Path:
    """Use SQLite backup to include committed WAL pages. Keep prior backups intact."""
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=f"{target.name}.v{version}-",
                                     suffix=".backup", delete=False) as stream:
        backup = Path(stream.name)
    try:
        with closing(sqlite3.connect(backup)) as destination:
            source.backup(destination)
        with closing(_connect(backup, readonly=True)) as check:
            if check.execute("PRAGMA user_version").fetchone()[0] != version or (
                    check.execute("PRAGMA integrity_check").fetchone()[0] != "ok"):
                raise SchemaError("迁移前的备份未通过校验，已停止升级。")
    except BaseException:
        backup.unlink(missing_ok=True)
        raise
    return backup


def migrate_db(path: str | Path) -> Path:
    """把 v13–v25 的 DB 原子迁移到当前 schema；已是当前版本则直接返回。"""
    target_path = Path(path).expanduser().resolve()
    if not target_path.exists():
        raise SchemaError("DB 不存在", details={"path": str(target_path)})
    if target_path.is_dir():
        raise SchemaError("DB 路径是目录", details={"path": str(target_path)})

    source = _connect(target_path, readonly=False)
    try:
        version = int(source.execute("PRAGMA user_version").fetchone()[0])
        if version == SCHEMA_VERSION:
            return target_path
        if 13 <= version <= 25:
            try:
                _backup(source, target_path, version)
            except (sqlite3.Error, OSError) as exc:
                raise SchemaError("无法创建或校验备份，已停止升级。请检查权限和空间。") from exc
        if version in (24, 25):
            # Views carry no rows. Upgrade in place so story data, user tables and indexes are preserved.
            view = schema_sql().split("CREATE VIEW v_review_queue AS", 1)[1].split(";", 1)[0]
            names = ("beat_flow", "open_foreshadow", "knowledge_gap", "character_presence",
                     "scene_cast", "relation_edges", "overview", "review_queue")
            try:
                source.execute("BEGIN IMMEDIATE")
                for name in names:
                    source.execute(f"DROP VIEW IF EXISTS v_{name}")
                if _table_exists(source, "T3_5_draft"):
                    source.execute("ALTER TABLE T3_5_draft RENAME TO T3_5_manuscript")
                    source.execute("ALTER TABLE T3_5_manuscript RENAME COLUMN parent_draft_id TO parent_manuscript_id")
                    source.execute("ALTER TABLE T3_1_episode RENAME COLUMN draft_id TO manuscript_id")
                for table in ("T3_2_scene", "T3_4_shot"):
                    if "body_md" not in _columns(source, table):
                        source.execute(f"ALTER TABLE {table} ADD COLUMN body_md TEXT NOT NULL DEFAULT ''")
                if _table_exists(source, "_story_annotation"):
                    source.execute("DROP TRIGGER IF EXISTS _story_annotation_draft")
                    source.execute("UPDATE _story_annotation SET type='manuscript' WHERE type='draft'")
                    source.execute("UPDATE _story_annotation SET field='manuscript_id' WHERE field='draft_id'")
                    source.execute("UPDATE _story_annotation SET field='parent_manuscript_id' WHERE field='parent_draft_id'")
                    source.execute("""CREATE TRIGGER IF NOT EXISTS _story_annotation_manuscript AFTER DELETE ON T3_5_manuscript
                        BEGIN DELETE FROM _story_annotation WHERE type='manuscript' AND node_id=OLD.id; END""")
                # Execute individual statements, since executescript commits an open transaction.
                additions = schema_sql().split("CREATE TABLE _story_body_note", 1)[1].split("PRAGMA user_version", 1)[0]
                statement = "CREATE TABLE IF NOT EXISTS _story_body_note"
                for line in additions.replace("CREATE TRIGGER ", "CREATE TRIGGER IF NOT EXISTS ").splitlines():
                    statement += line + "\n"
                    if sqlite3.complete_statement(statement):
                        source.execute(statement)
                        statement = ""
                if source.execute("PRAGMA foreign_key_check").fetchone():
                    raise SchemaError("迁移后外键校验失败")
                source.execute("CREATE VIEW v_review_queue AS" + view)
                source.execute("SELECT * FROM v_review_queue LIMIT 0")
                source.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
                source.commit()
            except BaseException:
                source.rollback()
                raise
            return target_path
        if version not in (13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23):
            raise SchemaError(
                "不支持从该 schema 版本迁移",
                details={"actual": version, "supported": list(range(13, 26)), "target": SCHEMA_VERSION},
            )
        # 把 WAL 里尚未落盘的数据并回主文件，避免替换后丢失。
        try:
            source.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.OperationalError:
            pass

        temp_path = target_path.with_name(f"{target_path.name}.v{SCHEMA_VERSION}.tmp")
        temp_path.unlink(missing_ok=True)
        target = _connect(temp_path, readonly=False)
        try:
            target.executescript(schema_sql())
            target.execute("PRAGMA foreign_keys = OFF")
            target.execute("BEGIN")
            for table in _ORDER:
                _copy_table(source, target, table, version)
            target.commit()
            fk = target.execute("PRAGMA foreign_key_check").fetchall()
            if fk:
                raise SchemaError("迁移后外键校验失败", details={"rows": [tuple(r) for r in fk[:10]]})
            integrity = target.execute("PRAGMA integrity_check").fetchone()
            if not integrity or str(integrity[0]).lower() != "ok":
                raise SchemaError(
                    "迁移后完整性校验失败",
                    details={"result": str(integrity[0]) if integrity else "none"},
                )
        except BaseException:
            target.rollback()
            target.close()
            temp_path.unlink(missing_ok=True)
            raise
        else:
            target.close()
        source.close()
        os.replace(temp_path, target_path)
        return target_path
    finally:
        try:
            source.close()
        except Exception:
            pass


def needs_migration(path: str | Path) -> bool:
    p = Path(path).expanduser()
    if not p.exists():
        return False
    connection = _connect(p, readonly=True)
    try:
        return int(connection.execute("PRAGMA user_version").fetchone()[0]) != SCHEMA_VERSION
    finally:
        connection.close()


__all__ = ["migrate_db", "needs_migration"]
