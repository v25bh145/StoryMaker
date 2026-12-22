"""通用 schema / 表行 / 写入（serve v2）。

这一层只做**白名单内的表与列**：不接受客户端 SQL、表达式或任意 WHERE。
写入统一走 ``JobManager.write_guard(owner="edit")``，单事务，失败全回滚。
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from pathlib import Path
from typing import Any, Iterable

from ..db.database import SCHEMA_VERSION, StoryDB, open_db
from ..errors import SchemaError, StoryDBError
from . import read as read_module
from .jobs import JobBusy

READONLY_TABLES = {"_story_body_note"}
MAX_ROWS = 500
DEFAULT_ROWS = 100
FILTER_OPS = {
    "eq",
    "ne",
    "contains",
    "in",
    "gt",
    "gte",
    "lt",
    "lte",
    "is_null",
    "not_null",
}
NODE_TYPES: dict[str, dict[str, str]] = {
    "entity": {"table": "T1_2_entity", "labelField": "name"},
    "beat": {"table": "T2_1_beat", "labelField": "title"},
    "relation": {"table": "T1_7_relation", "labelField": "label"},
    "alias": {"table": "T1_3_alias", "labelField": "alias"},
    "fact": {"table": "T2_5_fact", "labelField": "statement"},
    "knowledge": {"table": "T2_6_knowledge", "labelField": "description"},
    "timeline": {"table": "T1_1_timeline", "labelField": "name"},
    "plotline": {"table": "T1_9_plotline", "labelField": "name"},
    "theme": {"table": "T1_10_theme", "labelField": "name"},
    "state_change": {"table": "T2_7_state_change", "labelField": "field"},
    "world_rule": {"table": "T1_8_world_rule", "labelField": "name"},
    "foreshadow": {"table": "T2_4_foreshadow", "labelField": "subject"},
    "shot": {"table": "T3_4_shot", "labelField": "id"},
    "scene": {"table": "T3_2_scene", "labelField": "slugline"},
    "episode": {"table": "T3_1_episode", "labelField": "title"},
    "manuscript": {"table": "T3_5_manuscript", "labelField": "title"},
}


class ReadOnlyError(StoryDBError):
    code = "E_READONLY"


class ConflictError(StoryDBError):
    code = "E_CONFLICT"


# ---------------------------------------------------------------- 小工具
def _quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _row(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


def _is_shadow(name: str) -> bool:
    return name.startswith("sqlite_") or name in {"_story_annotation", "_story_annotation_purge", "_story_body_note"}


def _objects(db: StoryDB) -> list[dict[str, Any]]:
    rows = db.execute(
        "SELECT type, name, sql FROM sqlite_master "
        "WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name"
    ).fetchall()
    return [
        {"type": str(row["type"]), "name": str(row["name"]), "sql": str(row["sql"] or "")}
        for row in rows
        if not _is_shadow(str(row["name"]))
    ]


def _parse_enums(sql: str) -> dict[str, list[Any]]:
    result: dict[str, list[Any]] = {}
    for match in re.finditer(r"\b([A-Za-z_][A-Za-z0-9_]*)\s+IN\s*\(([^)]*)\)", sql, re.S | re.I):
        column = match.group(1)
        raw = match.group(2)
        values: list[Any] = []
        for token in re.findall(r"'((?:''|[^'])*)'", raw):
            values.append(token.replace("''", "'"))
        if not values:
            for token in re.findall(r"-?\d+", raw):
                values.append(int(token))
        if values:
            result[column] = values
    return result


def _parse_ranges(sql: str) -> dict[str, list[int]]:
    result: dict[str, list[int]] = {}
    for match in re.finditer(
        r"\b([A-Za-z_][A-Za-z0-9_]*)\s+BETWEEN\s+(-?\d+)\s+AND\s+(-?\d+)", sql, re.I
    ):
        result[match.group(1)] = [int(match.group(2)), int(match.group(3))]
    return result


def _column_readonly(table: str, name: str) -> bool:
    if table in READONLY_TABLES:
        return True
    if name in {"body_md", "id", "created_at", "updated_at"}:
        return True
    if table in {"T3_5_manuscript", "T3_1_episode", "T3_2_scene"} and name in {
        "word_count",
        "duration_sec",
    }:
        return True
    if table == "T3_4_shot" and name == "time_ms":
        return True
    return False


def _columns(db: StoryDB, table: str, *, readonly_table: bool, sql: str) -> list[dict[str, Any]]:
    enums = _parse_enums(sql)
    ranges = _parse_ranges(sql)
    fks = {
        str(row["from"]): {
            "table": str(row["table"]),
            "column": str(row["to"]),
            "onDelete": str(row["on_delete"]).upper(),
        }
        for row in db.execute(f"PRAGMA foreign_key_list({_quote(table)})").fetchall()
    }
    result: list[dict[str, Any]] = []
    for row in db.execute(f"PRAGMA table_info({_quote(table)})").fetchall():
        name = str(row["name"])
        item: dict[str, Any] = {
            "name": name,
            "type": str(row["type"] or ""),
            "notNull": bool(row["notnull"]),
            "default": row["dflt_value"],
            "primaryKey": bool(row["pk"]),
            "readonly": readonly_table or _column_readonly(table, name),
        }
        if name in enums:
            item["enum"] = enums[name]
        if name in ranges:
            start, end = ranges[name]
            item["range"] = [start, end]
            item["enum"] = list(range(start, end + 1))
        if name in fks:
            item["foreignKey"] = fks[name]
        result.append(item)
    return result


def table_meta(db: StoryDB, table: str) -> dict[str, Any]:
    for obj in _objects(db):
        if obj["name"] != table:
            continue
        readonly_table = obj["type"] == "view" or table in READONLY_TABLES
        columns = _columns(db, table, readonly_table=readonly_table, sql=obj["sql"])
        primary = [col["name"] for col in columns if col["primaryKey"]]
        return {
            "name": table,
            "kind": obj["type"],
            "readonly": readonly_table,
            "columns": columns,
            "primaryKey": primary,
            "sql": obj["sql"],
        }
    raise read_module.InvalidError("未知表或视图", details={"table": table})


def _col(meta: dict[str, Any], name: str) -> dict[str, Any] | None:
    for column in meta["columns"]:
        if column["name"] == name:
            return column
    return None


# ---------------------------------------------------------------- schema
def schema_payload(db: StoryDB) -> dict[str, Any]:
    objects = _objects(db)
    tables: list[dict[str, Any]] = []
    views: list[dict[str, Any]] = []
    for obj in objects:
        meta = table_meta(db, obj["name"])
        item = {key: meta[key] for key in ("name", "columns", "primaryKey", "readonly")}
        (views if obj["type"] == "view" else tables).append(item)
    return {
        "apiVersion": 2,
        "schemaVersion": db.schema_version(),
        "currentSchemaVersion": SCHEMA_VERSION,
        "tables": tables,
        "views": views,
        "nodeTypes": NODE_TYPES,
    }


# ---------------------------------------------------------------- rows
def _parse_filters(raw: Any) -> list[dict[str, Any]]:
    if raw is None or raw == "":
        return []
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise read_module.InvalidError("filters 不是合法 JSON", details={"filters": raw}) from exc
    if not isinstance(raw, list):
        raise read_module.InvalidError("filters 必须是数组")
    return raw


def _filter_sql(meta: dict[str, Any], filters: Iterable[dict[str, Any]]) -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    for item in filters:
        if not isinstance(item, dict):
            raise read_module.InvalidError("每个过滤器必须是对象")
        column = item.get("column")
        op = str(item.get("op", "")).lower()
        column_meta = _col(meta, str(column)) if column is not None else None
        if column_meta is None:
            raise read_module.InvalidError("过滤列不在白名单", details={"column": column})
        if op not in FILTER_OPS:
            raise read_module.InvalidError("非法过滤操作符", details={"op": op})
        name = column_meta["name"]
        quoted = _quote(name)
        value = item.get("value")
        if op == "is_null":
            clauses.append(f"{quoted} IS NULL")
        elif op == "not_null":
            clauses.append(f"{quoted} IS NOT NULL")
        elif op == "in":
            if not isinstance(value, list) or not value:
                raise read_module.InvalidError("in 需要非空数组", details={"column": name})
            clauses.append(f"{quoted} IN ({', '.join('?' for _ in value)})")
            params.extend(value)
        elif op == "contains":
            text = "" if value is None else str(value)
            text = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            clauses.append(f"CAST({quoted} AS TEXT) LIKE ? ESCAPE '\\'")
            params.append(f"%{text}%")
        else:
            operators = {"eq": "=", "ne": "!=", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}
            clauses.append(f"{quoted} {operators[op]} ?")
            params.append(value)
    return (" WHERE " + " AND ".join(clauses)) if clauses else "", params


def _int_query(raw: Any, default: int, *, name: str, minimum: int = 0) -> int:
    if raw is None or raw == "":
        return default
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise read_module.InvalidError(f"{name} 必须是整数", details={name: raw}) from exc
    if value < minimum:
        raise read_module.InvalidError(f"{name} 不能小于 {minimum}", details={name: value})
    return value


def rows_payload(
    db: StoryDB,
    table: str,
    *,
    limit: Any = None,
    offset: Any = None,
    order: Any = None,
    direction: Any = None,
    filters: Any = None,
) -> dict[str, Any]:
    meta = table_meta(db, table)
    limit_value = _int_query(limit, DEFAULT_ROWS, name="limit", minimum=1)
    if limit_value > MAX_ROWS:
        raise read_module.InvalidError("limit 上限 500", details={"limit": limit_value})
    offset_value = _int_query(offset, 0, name="offset", minimum=0)
    order_name = str(order) if order not in (None, "") else (
        meta["primaryKey"][0] if meta["primaryKey"] else meta["columns"][0]["name"]
    )
    if _col(meta, order_name) is None:
        raise read_module.InvalidError("排序列不在白名单", details={"order": order_name})
    sort = "DESC" if str(direction).lower() == "desc" else "ASC"
    # Ordinals repeat across scene and manuscript parents. Break ties consistently across pages.
    order_columns = [order_name, *(key for key in meta["primaryKey"] if key != order_name)]
    order_sql = ", ".join(f"{_quote(column)} {sort}" for column in order_columns)
    where, params = _filter_sql(meta, _parse_filters(filters))
    total_row = db.execute(
        f"SELECT COUNT(*) AS n FROM {_quote(table)}{where}", tuple(params)
    ).fetchone()
    total = int(total_row["n"]) if total_row is not None else 0
    rows = db.execute(
        f"SELECT * FROM {_quote(table)}{where} ORDER BY {order_sql} LIMIT ? OFFSET ?",
        tuple(params) + (limit_value, offset_value),
    ).fetchall()
    return {
        "rows": [dict(row) for row in rows],
        "total": total,
        "limit": limit_value,
        "offset": offset_value,
        "columns": [column["name"] for column in meta["columns"]],
        "readonly": meta["readonly"],
    }


# ---------------------------------------------------------------- 写入
def _validate_values(meta: dict[str, Any], values: Any, *, insert: bool) -> dict[str, Any]:
    if not isinstance(values, dict) or not values:
        raise read_module.InvalidError("values 必须是非空对象", details={"table": meta["name"]})
    table = meta["name"]
    result: dict[str, Any] = {}
    for name, value in values.items():
        column = _col(meta, str(name))
        if column is None:
            raise read_module.InvalidError(
                "列不在白名单", details={"table": table, "column": name}
            )
        if insert and table in {"T3_5_manuscript", "T3_1_episode"} and name == "word_count":
            if value not in (0, None):
                raise read_module.InvalidError(
                    "word_count 插入时必须为 0",
                    details={"table": table, "column": "word_count"},
                )
            result[name] = 0
            continue
        if column["readonly"]:
            raise ReadOnlyError("只读列不能写", details={"table": table, "column": name})
        if value is not None and column.get("enum") and value not in column["enum"]:
            raise read_module.InvalidError(
                "枚举值不合法",
                details={"table": table, "column": name, "value": value, "enum": column["enum"]},
            )
        if column["notNull"] and value is None:
            raise read_module.InvalidError(
                "NOT NULL 列不能为空", details={"table": table, "column": name}
            )
        result[name] = value
    if insert:
        for column in meta["columns"]:
            name = column["name"]
            if name in result or column["readonly"] or not column["notNull"]:
                continue
            if column["default"] is not None:
                continue
            raise read_module.InvalidError(
                "缺少必填列", details={"table": table, "column": name}
            )
    return result


def _shot_derived(meta: dict[str, Any], values: dict[str, Any]) -> None:
    if meta["name"] != "T3_4_shot":
        return
    if "start_ms" not in values and "end_ms" not in values:
        return
    start = values.get("start_ms")
    end = values.get("end_ms")
    if start is None or end is None:
        raise read_module.InvalidError(
            "镜头必须同时提供 start_ms 与 end_ms", details={"table": "T3_4_shot"}
        )
    if int(end) <= int(start):
        raise read_module.InvalidError(
            "end_ms 必须大于 start_ms", details={"table": "T3_4_shot"}
        )
    values["time_ms"] = int(end) - int(start)


def _insert_values(meta: dict[str, Any], values: dict[str, Any]) -> dict[str, Any]:
    table = meta["name"]
    if table == "T0_1_meta":
        raise read_module.InvalidError("T0_1_meta 是单行元数据表，禁止新增")
    if table in {"T3_5_manuscript", "T3_1_episode"}:
        raw = values.get("word_count", 0)
        if raw not in (0, None):
            raise read_module.InvalidError(
                "word_count 插入时必须为 0", details={"table": table, "column": "word_count"}
            )
        values["word_count"] = 0
    _shot_derived(meta, values)
    if table == "T3_4_shot" and "time_ms" not in values:
        raise read_module.InvalidError(
            "镜头缺少 start_ms/end_ms", details={"table": table}
        )
    return values


def _update_values(
    db: StoryDB, meta: dict[str, Any], values: dict[str, Any], pk: dict[str, Any]
) -> dict[str, Any]:
    if meta["name"] == "T3_4_shot" and ("start_ms" in values or "end_ms" in values):
        current = _fetch_row(db, meta, pk)
        if current is None:
            raise read_module.InvalidError("行不存在", details={"table": meta["name"], "pk": pk})
        start = values.get("start_ms", current.get("start_ms"))
        end = values.get("end_ms", current.get("end_ms"))
        if start is None or end is None or int(end) <= int(start):
            raise read_module.InvalidError(
                "end_ms 必须大于 start_ms", details={"table": meta["name"]}
            )
        values["time_ms"] = int(end) - int(start)
    return values


def _pk_where(meta: dict[str, Any], pk: dict[str, Any]) -> tuple[str, list[Any]]:
    if not meta["primaryKey"]:
        raise read_module.InvalidError("该表没有主键，不能按行写", details={"table": meta["name"]})
    if set(pk) != set(meta["primaryKey"]):
        raise read_module.InvalidError(
            "主键不完整", details={"table": meta["name"], "primaryKey": meta["primaryKey"]}
        )
    return " AND ".join(f"{_quote(name)} IS ?" for name in meta["primaryKey"]), [
        pk[name] for name in meta["primaryKey"]
    ]


def _fetch_row(db: StoryDB, meta: dict[str, Any], pk: dict[str, Any]) -> dict[str, Any] | None:
    where, params = _pk_where(meta, pk)
    row = db.execute(f"SELECT * FROM {_quote(meta['name'])} WHERE {where}", tuple(params)).fetchone()
    return _row(row)


def revision(db: StoryDB) -> str:
    digest = hashlib.sha256()
    for line in db.connection.iterdump():
        digest.update(line.encode("utf-8"))
        digest.update(b"\n")
    return digest.hexdigest()


def _open_write(path: str | Path) -> StoryDB:
    try:
        return open_db(path, readonly=False, migrate=False)
    except SchemaError as exc:
        raise read_module.SchemaOldError(
            "库不是当前 schema，请先迁移", details={"dbPath": str(path)}
        ) from exc


# ---------------------------------------------------------------- mutate
def mutate(
    db_path: str | Path,
    table: str,
    body: dict[str, Any],
    *,
    connections: read_module.ConnectionCache,
    jobs: Any = None,
) -> dict[str, Any]:
    path = str(Path(db_path).expanduser().resolve())
    meta = table_meta(connections.get(path), table)
    if meta["readonly"]:
        raise ReadOnlyError("视图/只读表不能写", details={"table": table})
    updates = body.get("updates") or []
    inserts = body.get("inserts") or []
    deletes = body.get("deletes") or []
    if not isinstance(updates, list) or not isinstance(inserts, list) or not isinstance(deletes, list):
        raise read_module.InvalidError("updates/inserts/deletes 必须是数组")
    if not updates and not inserts and not deletes:
        raise read_module.InvalidError("没有要写入的内容")
    if table == "T0_1_meta" and (inserts or deletes):
        raise read_module.InvalidError("T0_1_meta 禁止新增或删除")

    guard = jobs.write_guard(path, owner="edit") if jobs is not None else _null_guard()
    inserted: list[dict[str, Any]] = []
    updated: list[dict[str, Any]] = []
    deleted = 0
    db = _open_write(path)
    try:
        with guard, db.transaction():
            for item in updates:
                if not isinstance(item, dict):
                    raise read_module.InvalidError("updates 项必须是对象")
                pk = item.get("pk")
                values = item.get("values")
                base = item.get("base") or {}
                if not isinstance(pk, dict) or not isinstance(base, dict):
                    raise read_module.InvalidError("updates 需要 pk/base 对象")
                clean = _validate_values(meta, values, insert=False)
                clean = _update_values(db, meta, clean, pk)
                sets = [f"{_quote(name)} = ?" for name in clean]
                params = list(clean.values())
                if _col(meta, "updated_at") is not None:
                    sets.append(f"{_quote('updated_at')} = datetime('now')")
                where, where_params = _pk_where(meta, pk)
                if base:
                    for name, value in base.items():
                        if _col(meta, str(name)) is None:
                            raise read_module.InvalidError(
                                "base 列不在白名单", details={"table": table, "column": name}
                            )
                        where += f" AND {_quote(str(name))} IS ?"
                        where_params.append(value)
                sql = f"UPDATE {_quote(table)} SET {', '.join(sets)} WHERE {where}"
                cursor = db.execute(sql, tuple(params + where_params))
                if cursor.rowcount != 1:
                    raise ConflictError(
                        "行已被修改或不存在", details={"table": table, "pk": pk}
                    )
                row = db.execute(
                    f"SELECT * FROM {_quote(table)} WHERE {_pk_where(meta, pk)[0]}",
                    tuple(_pk_where(meta, pk)[1]),
                ).fetchone()
                if row is not None:
                    updated.append(dict(row))
            for item in inserts:
                if not isinstance(item, dict):
                    raise read_module.InvalidError("inserts 项必须是对象")
                values = item.get("values")
                clean = _validate_values(meta, values, insert=True)
                clean = _insert_values(meta, clean)
                columns = list(clean)
                cursor = db.execute(
                    f"INSERT INTO {_quote(table)} ({', '.join(_quote(name) for name in columns)}) "
                    f"VALUES ({', '.join('?' for _ in columns)})",
                    tuple(clean[name] for name in columns),
                )
                pk: dict[str, Any] = {}
                if "id" in {column["name"] for column in meta["columns"]} and "id" not in clean:
                    pk["id"] = cursor.lastrowid
                else:
                    for name in meta["primaryKey"]:
                        if name in clean:
                            pk[name] = clean[name]
                row = _fetch_row(db, meta, pk) if pk else None
                inserted.append(row or {**clean, **pk})
            for item in deletes:
                if not isinstance(item, dict) or not isinstance(item.get("pk"), dict):
                    raise read_module.InvalidError("deletes 项需要 pk 对象")
                if table == "T0_1_meta":
                    raise read_module.InvalidError("T0_1_meta 禁止删除")
                where, params = _pk_where(meta, item["pk"])
                cursor = db.execute(f"DELETE FROM {_quote(table)} WHERE {where}", tuple(params))
                if cursor.rowcount != 1:
                    raise read_module.InvalidError("行不存在", details={"table": table})
                deleted += 1
    except sqlite3.IntegrityError as exc:
        raise read_module.InvalidError(
            str(exc), details={"table": table, "sqlite": getattr(exc, "sqlite_errorname", "")}
        ) from exc
    finally:
        db.close()
    connections.invalidate(path)
    return {"table": table, "updated": updated, "inserted": inserted, "deleted": deleted}


class _NullGuard:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _null_guard() -> Any:
    return _NullGuard()
