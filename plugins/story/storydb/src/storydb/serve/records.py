"""节点记录、关联表与删除计划。

记录接口只做 type→table 映射；真正的列/主键/外键规则仍由 schema 元数据驱动。
"""
from __future__ import annotations

import sqlite3
from collections import OrderedDict
from pathlib import Path
from typing import Any, Iterable

from ..errors import StoryDBError
from . import data as data_module
from . import read as read_module

NODE_TYPES: dict[str, dict[str, Any]] = {
    kind: {**definition, "pk": "id"}
    for kind, definition in data_module.NODE_TYPES.items()
}
NODE_TYPES["shot"]["labelField"] = "ordinal"

RELATED: dict[str, tuple[str, ...]] = {
    "entity": (
        "T1_3_alias",
        "T1_7_relation",
        "T1_4_character_profile",
        "T1_5_location_profile",
        "T1_6_faction_profile",
        "T2_2_beat_entity",
        "T2_7_state_change",
        "T2_6_knowledge",
        "T2_5_fact",
    ),
    "beat": (
        "T2_2_beat_entity",
        "T2_6_knowledge",
        "T2_3_beat_edge",
        "T2_7_state_change",
        "T2_8_foreshadow_beat",
        "T2_9_relation_beat",
        "T2_10_alias_beat",
        "T2_11_beat_plotline",
        "T3_3_scene_beat",
    ),
    "relation": ("T2_9_relation_beat",),
    "alias": ("T2_10_alias_beat",),
    "fact": ("T2_6_knowledge",),
    "foreshadow": ("T2_8_foreshadow_beat",),
    "scene": ("T3_3_scene_beat", "T3_4_shot"),
    "episode": ("T3_2_scene",),
    "manuscript": ("T3_1_episode",),
    "knowledge": (),
    "timeline": ("T2_1_beat",),
    "plotline": ("T2_11_beat_plotline",),
    "theme": (),
    "world_rule": (),
    "shot": (),
}

PARENT_FK: dict[str, dict[str, str]] = {
    "scene": {"episode": "episode_id"},
    "episode": {"manuscript": "manuscript_id"},
    "shot": {"scene": "scene_id"},
    "beat": {"timeline": "timeline_id"},
}


class NotFoundError(StoryDBError):
    code = "E_NOT_FOUND"


class BlockedError(StoryDBError):
    code = "E_BLOCKED"


class StaleError(StoryDBError):
    code = "E_STALE"


def _integrity_error(exc: sqlite3.IntegrityError, *, kind: str | None = None, table: str | None = None) -> StoryDBError:
    """区分触发器 RAISE 与普通约束冲突：前者是 E_CONFLICT，后者是 E_INVALID。"""
    name = getattr(exc, "sqlite_errorname", "")
    details: dict[str, Any] = {"sqlite": name}
    if kind:
        details["type"] = kind
    if table:
        details["table"] = table
    if name == "SQLITE_CONSTRAINT_TRIGGER":
        return data_module.ConflictError(str(exc), details=details)
    return read_module.InvalidError(str(exc), details=details)


def _type_def(kind: str) -> dict[str, Any]:
    try:
        return NODE_TYPES[kind]
    except KeyError as exc:
        raise read_module.InvalidError("未知节点类型", details={"type": kind}) from exc


def _label(kind: str, row: dict[str, Any]) -> str:
    if kind == "shot":
        return f"#{row.get('ordinal')}"
    if kind == "state_change":
        return f"{row.get('old_value') or '—'} → {row.get('new_value') or '—'}"
    value = row.get(_type_def(kind)["labelField"])
    if kind == "knowledge":
        return str(value or "知晓记录")
    if not value:
        if kind == "relation":
            value = row.get("kind")
        elif kind == "scene":
            return f"场景 {row.get('ordinal')}"
        elif kind == "episode":
            return f"第{row.get('no')}章"
    return str(value) if value is not None else f"{kind}:{row.get('id')}"


def _row_by_id(db, table: str, row_id: int) -> dict[str, Any] | None:
    row = db.execute(f"SELECT * FROM {data_module._quote(table)} WHERE id = ?", (row_id,)).fetchone()
    return dict(row) if row is not None else None


def _neighbors(db, kind, row):
    table = data_module._quote(_type_def(kind)["table"])
    order, parent = ORDER_FIELDS.get(kind, ("id", None))
    columns = [column for column in (parent, order) if column and column in row]
    if "id" not in columns:
        columns.append("id")
    names = ", ".join(map(data_module._quote, columns))
    marks = ", ".join("?" for _ in columns)
    values = tuple(row[column] for column in columns)
    adjacent = {}
    for name, comparison, sort in (("previous", "<", "DESC"), ("next", ">", "ASC")):
        ordered = ", ".join(f"{data_module._quote(column)} {sort}" for column in columns)
        found = db.execute(
            f"SELECT id FROM {table} WHERE ({names}) {comparison} ({marks}) ORDER BY {ordered} LIMIT 1",
            values,
        ).fetchone()
        adjacent[name] = found["id"] if found is not None else None
    return adjacent


def record_get(db, kind: str, row_id: int) -> dict[str, Any]:
    definition = _type_def(kind)
    row = _row_by_id(db, definition["table"], row_id)
    if row is None:
        raise NotFoundError("记录不存在", details={"type": kind, "id": row_id})
    return {
        "node": row,
        "fields": row,
        "related": _related(db, kind, row),
        "neighbors": _neighbors(db, kind, row),
        "meta": {
            "type": kind,
            "table": definition["table"],
            "label": _label(kind, row),
        },
    }


def _related(db, kind: str, row: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    table = _type_def(kind)["table"]
    result: dict[str, list[dict[str, Any]]] = {}
    for child in RELATED.get(kind, ()):
        if child in db.table_names():
            result[child] = _related_rows(db, child, table, row["id"])
    return result


def _related_rows(db, table: str, parent_table: str, parent_id: int) -> list[dict[str, Any]]:
    meta = data_module.table_meta(db, table)
    columns = {column["name"]: column for column in meta["columns"]}
    conditions: list[str] = []
    params: list[Any] = []
    for name, column in columns.items():
        fk = column.get("foreignKey")
        if fk and fk["table"] == parent_table:
            conditions.append(data_module._quote(name))
            params.append(parent_id)
    if not conditions:
        return []
    where = " OR ".join(f"{name} = ?" for name in conditions)
    rows = db.execute(
        f"SELECT * FROM {data_module._quote(table)} WHERE {where}", tuple(params)
    ).fetchall()
    return [dict(row) for row in rows]


def _cast_pk(meta: dict[str, Any], name: str, raw: Any) -> Any:
    column = data_module._col(meta, name)
    if column is None:
        raise read_module.InvalidError("主键列不存在", details={"column": name})
    if str(column["type"]).upper().startswith("INT") and raw is not None and raw != "":
        try:
            return int(raw)
        except (TypeError, ValueError) as exc:
            raise read_module.InvalidError("主键必须是整数", details={"column": name, "value": raw}) from exc
    return raw


def _parse_pk(meta: dict[str, Any], raw: str | int | dict[str, Any] | None) -> dict[str, Any]:
    primary = meta["primaryKey"]
    if not primary:
        raise read_module.InvalidError("该表没有主键", details={"table": meta["name"]})
    if raw is None:
        raise read_module.InvalidError("缺少主键")
    if isinstance(raw, dict):
        if set(raw) != set(primary):
            raise read_module.InvalidError("复合主键不完整", details={"pk": raw})
        return {name: _cast_pk(meta, name, raw[name]) for name in primary}
    if len(primary) == 1:
        return {primary[0]: _cast_pk(meta, primary[0], raw)}
    if isinstance(raw, int):
        raise read_module.InvalidError("复合主键需写成 col=value,col=value")
    result: dict[str, Any] = {}
    for part in str(raw).split(","):
        if "=" in part:
            name, value = part.split("=", 1)
        elif ":" in part:
            name, value = part.split(":", 1)
        else:
            raise read_module.InvalidError("复合主键片段非法", details={"pk": raw})
        name = name.strip()
        if name not in primary:
            raise read_module.InvalidError("复合主键列非法", details={"column": name})
        result[name] = _cast_pk(meta, name, value)
    if set(result) != set(primary):
        raise read_module.InvalidError("复合主键不完整", details={"pk": raw})
    return result


def _insert_node(db, kind: str, fields: dict[str, Any]) -> dict[str, Any]:
    definition = _type_def(kind)
    meta = data_module.table_meta(db, definition["table"])
    clean = data_module._validate_values(meta, fields, insert=True)
    clean = data_module._insert_values(meta, clean)
    columns = list(clean)
    cursor = db.execute(
        f"INSERT INTO {data_module._quote(definition['table'])} "
        f"({', '.join(data_module._quote(name) for name in columns)}) "
        f"VALUES ({', '.join('?' for _ in columns)})",
        tuple(clean[name] for name in columns),
    )
    row = _row_by_id(db, definition["table"], int(cursor.lastrowid))
    if row is None:
        raise NotFoundError("新建后读回失败", details={"type": kind})
    return row


def _fill_related_fk(db, node_kind: str, node_row: dict[str, Any], table: str, row: dict[str, Any]) -> None:
    meta = data_module.table_meta(db, table)
    node_table = _type_def(node_kind)["table"]
    for column in meta["columns"]:
        name = column["name"]
        if name in row:
            continue
        fk = column.get("foreignKey")
        if not fk:
            continue
        if fk["table"] == node_table:
            row[name] = node_row["id"]
        elif fk["table"] == "T3_5_manuscript" and node_row.get("manuscript_id") is not None:
            row[name] = node_row["manuscript_id"]


def _related_anchor(meta, node_table, row, node_id):
    return any(
        row.get(column["name"]) == node_id
        for column in meta["columns"]
        if column.get("foreignKey", {}).get("table") == node_table
    )


def _change_related(db, node_kind, node_row, meta, entry):
    table, op = meta["name"], entry["op"]
    quoted = data_module._quote(table)
    values = dict(entry.get("row") or {})
    node_table = _type_def(node_kind)["table"]
    node_id = node_row["id"]
    if op == "insert":
        if not _related_anchor(meta, node_table, values, node_id):
            raise read_module.InvalidError("新增关联必须引用当前节点")
        clean = data_module._insert_values(meta, data_module._validate_values(meta, values, insert=True))
        names = ", ".join(data_module._quote(name) for name in clean)
        params = ", ".join("?" for _ in clean)
        db.execute(f"INSERT INTO {quoted} ({names}) VALUES ({params})", tuple(clean.values()))
        return

    pk = _parse_pk(meta, entry.get("pk"))
    current = data_module._fetch_row(db, meta, pk)
    if not current or not _related_anchor(meta, node_table, current, node_id):
        raise StaleError("关联已被删除或已移出当前节点")
    base = entry.get("base") or {}
    if any(current.get(key) != value for key, value in base.items()):
        raise StaleError("关联已被其他窗口修改")
    where, params = data_module._pk_where(meta, pk)
    if op == "delete":
        db.execute(f"DELETE FROM {quoted} WHERE {where}", tuple(params))
        return
    if not _related_anchor(meta, node_table, {**current, **values}, node_id):
        raise read_module.InvalidError("修改后仍须引用当前节点")
    clean = data_module._validate_values(meta, values, insert=False)
    clean = data_module._update_values(db, meta, clean, pk)
    assignments = ", ".join(f"{data_module._quote(name)} = ?" for name in clean)
    db.execute(f"UPDATE {quoted} SET {assignments} WHERE {where}", (*clean.values(), *params))


def _apply_related(db, node_kind: str, node_row: dict[str, Any], related: Iterable[dict[str, Any]]) -> None:
    for entry in related:
        if not isinstance(entry, dict):
            raise read_module.InvalidError("related 项必须是对象")
        table = entry.get("table")
        op = entry.get("op", "upsert")
        row = dict(entry.get("row") or {})
        if not table:
            raise read_module.InvalidError("related 缺少 table")
        meta = data_module.table_meta(db, table)
        if meta["readonly"]:
            raise data_module.ReadOnlyError("关联表只读", details={"table": table})
        if op in {"insert", "update", "delete"}:
            if table not in RELATED.get(node_kind, ()):
                raise read_module.InvalidError("该记录类型没有这组关联")
            _change_related(db, node_kind, node_row, meta, entry)
            continue
        if op != "upsert":
            raise read_module.InvalidError("related.op 只能是 upsert/delete")
        _fill_related_fk(db, node_kind, node_row, table, row)
        pk = {name: row[name] for name in meta["primaryKey"] if name in row}
        existing = data_module._fetch_row(db, meta, pk) if set(pk) == set(meta["primaryKey"]) else None
        if existing is not None:
            values = {name: value for name, value in row.items() if name not in meta["primaryKey"]}
            if not values:
                continue
            clean = data_module._validate_values(meta, values, insert=False)
            sets = [f"{data_module._quote(name)} = ?" for name in clean]
            where, params = data_module._pk_where(meta, pk)
            db.execute(
                f"UPDATE {data_module._quote(table)} SET {', '.join(sets)} WHERE {where}",
                tuple(clean.values()) + tuple(params),
            )
        else:
            clean = data_module._validate_values(meta, row, insert=True)
            clean = data_module._insert_values(meta, clean)
            columns = list(clean)
            db.execute(
                f"INSERT INTO {data_module._quote(table)} "
                f"({', '.join(data_module._quote(name) for name in columns)}) "
                f"VALUES ({', '.join('?' for _ in columns)})",
                tuple(clean[name] for name in columns),
            )


ORDER_FIELDS = {
    "beat": ("ordinal", None),
    "episode": ("no", "manuscript_id"),
    "scene": ("ordinal", "episode_id"),
    "shot": ("ordinal", "scene_id"),
}


def _insert_position(db, kind: str, fields: dict, position: dict | None) -> None:
    order = ORDER_FIELDS.get(kind)
    if order is None:
        if position is not None:
            raise read_module.InvalidError("这种记录不支持插入位置")
        return
    key, parent = order
    if fields.get(key) is not None and position is None:
        return
    if position is not None and (
        not isinstance(position, dict) or set(position) not in (set(), {"beforeId"}, {"afterId"})
        or any(type(value) is not int or value <= 0 for value in position.values())
    ):
        raise read_module.InvalidError("请选择有效的插入位置")
    table = data_module._quote(_type_def(kind)["table"])
    where = f" WHERE {parent} = ?" if parent else ""
    params = (fields.get(parent),) if parent else ()
    siblings = db.execute(f"SELECT id, {key} FROM {table}{where} ORDER BY {key} DESC", params).fetchall()
    rank = siblings[0][key] + 1 if siblings else 1
    if position:
        anchor = next((row for row in siblings if row["id"] == next(iter(position.values()))), None)
        if anchor is None:
            raise StaleError("插入位置已被删除或移动")
        rank = anchor[key] + int("afterId" in position)
        for row in siblings:
            if row[key] < rank:
                break
            db.execute(f"UPDATE {table} SET {key} = ? WHERE id = ?", (row[key] + 1, row["id"]))
    fields[key] = rank


def record_create(db_path: str | Path, kind: str, body: dict[str, Any], *, connections, jobs) -> dict[str, Any]:
    definition = _type_def(kind)
    fields = dict(body.get("fields") or {})
    links = body.get("links")
    if isinstance(links, dict):
        for name, value in links.items():
            fields.setdefault(name, value)
    elif isinstance(links, list):
        for item in links:
            if isinstance(item, dict) and "field" in item:
                fields.setdefault(item["field"], item.get("value"))
    related = body.get("related") or []
    if not isinstance(related, list):
        raise read_module.InvalidError("related 必须是数组")

    path = str(Path(db_path).expanduser().resolve())
    guard = jobs.write_guard(path, owner="edit") if jobs is not None else data_module._null_guard()
    db = data_module._open_write(path)
    try:
        with guard, db.transaction():
            db.execute("SAVEPOINT record_create")
            try:
                parent = body.get("parent")
                if parent:
                    if not isinstance(parent, dict) or not parent.get("type"):
                        raise read_module.InvalidError("parent 需要 type/fields")
                    parent_type = str(parent["type"])
                    parent_fields = dict(parent.get("fields") or {})
                    parent_row = _insert_node(db, parent_type, parent_fields)
                    fk = PARENT_FK.get(kind, {}).get(parent_type)
                    if not fk:
                        raise read_module.InvalidError(
                            "不支持的 parent 关系", details={"type": kind, "parent": parent_type}
                        )
                    fields[fk] = parent_row["id"]
                _insert_position(db, kind, fields, body.get("position"))
                node_row = _insert_node(db, kind, fields)
                _apply_related(db, kind, node_row, related)
                track = body.get("track")
                if track is not None:
                    from .timeline import place_clip

                    if not isinstance(track, dict):
                        raise read_module.InvalidError("片段位置无效")
                    place_clip(db, track.get("episodeId"), kind, node_row["id"], track)
                db.execute("RELEASE record_create")
            except BaseException:
                db.execute("ROLLBACK TO record_create")
                db.execute("RELEASE record_create")
                raise
    except sqlite3.IntegrityError as exc:
        raise _integrity_error(exc, kind=kind) from exc
    finally:
        db.close()
    connections.invalidate(path)
    return {"id": node_row["id"], "node": node_row, "label": _label(kind, node_row)}


PROFILE_TABLES = {
    "character": "T1_4_character_profile",
    "location": "T1_5_location_profile",
    "faction": "T1_6_faction_profile",
}


def record_save(db_path: str | Path, kind: str, row_id: int, body: dict[str, Any], *, connections, jobs) -> dict[str, Any]:
    definition = _type_def(kind)
    table = definition["table"]
    fields = dict(body.get("fields") or {})
    base = dict(body.get("base") or {})
    related = body.get("related") or []
    if not fields and not related:
        raise read_module.InvalidError("没有要保存的内容")
    if not isinstance(related, list):
        raise read_module.InvalidError("related 必须是数组")
    path = str(Path(db_path).expanduser().resolve())
    guard = jobs.write_guard(path, owner="edit") if jobs is not None else data_module._null_guard()
    db = data_module._open_write(path)
    try:
        with guard, db.transaction():
            meta = data_module.table_meta(db, table)
            old_row = _row_by_id(db, table, row_id)
            if old_row is None:
                raise NotFoundError("记录不存在", details={"type": kind, "id": row_id})
            if fields:
                clean = data_module._validate_values(meta, fields, insert=False)
                if "id" in clean:
                    raise data_module.ReadOnlyError("id 不能改", details={"type": kind})
                if kind == "entity" and body.get("pruneOldProfile") and clean.get("kind") and clean["kind"] != old_row.get("kind"):
                    profile = PROFILE_TABLES.get(str(old_row.get("kind")))
                    if profile:
                        db.execute(f"DELETE FROM {data_module._quote(profile)} WHERE entity_id = ?", (row_id,))
                clean = data_module._update_values(db, meta, clean, {"id": row_id})
                sets = [f"{data_module._quote(name)} = ?" for name in clean]
                params = list(clean.values())
                if data_module._col(meta, "updated_at") is not None:
                    sets.append(f"{data_module._quote('updated_at')} = datetime('now')")
                where = "id = ?"
                where_params: list[Any] = [row_id]
                for name, value in base.items():
                    if data_module._col(meta, name) is None:
                        raise read_module.InvalidError("base 列不在白名单", details={"column": name})
                    where += f" AND {data_module._quote(name)} IS ?"
                    where_params.append(value)
                cursor = db.execute(
                    f"UPDATE {data_module._quote(table)} SET {', '.join(sets)} WHERE {where}",
                    tuple(params + where_params),
                )
                if cursor.rowcount != 1:
                    raise StaleError("记录已被修改或不存在", details={"type": kind, "id": row_id})
            node_row = _row_by_id(db, table, row_id)
            if node_row is None:
                raise NotFoundError("记录不存在", details={"type": kind, "id": row_id})
            _apply_related(db, kind, node_row, related)
    except sqlite3.IntegrityError as exc:
        raise _integrity_error(exc, kind=kind) from exc
    finally:
        db.close()
    connections.invalidate(path)
    return {"node": node_row, "label": _label(kind, node_row)}


def _base_tables(db) -> list[str]:
    return [obj["name"] for obj in data_module._objects(db) if obj["type"] == "table"]


def _refs(db, table: str) -> list[dict[str, Any]]:
    refs: list[dict[str, Any]] = []
    for child in _base_tables(db):
        meta = data_module.table_meta(db, child)
        for column in meta["columns"]:
            fk = column.get("foreignKey")
            if fk and fk["table"] == table:
                refs.append(
                    {
                        "table": child,
                        "column": column["name"],
                        "onDelete": fk["onDelete"],
                        "notNull": column["notNull"],
                    }
                )
    return refs


def _merge(items: list[dict[str, Any]], key: tuple[str, str], extra: dict[str, Any], samples: list[dict[str, Any]]) -> None:
    for item in items:
        if (item["table"], item["column"]) == key:
            item["count"] += extra.get("count", 0)
            item["sample"] = (item["sample"] + samples)[:3]
            return
    entry = {"table": key[0], "column": key[1], **extra, "sample": samples[:3]}
    items.append(entry)


def _plan(db, table: str, pk: dict[str, Any]) -> dict[str, Any]:
    meta = data_module.table_meta(db, table)
    if meta["readonly"]:
        raise data_module.ReadOnlyError("只读表不能删除", details={"table": table})
    where, params = data_module._pk_where(meta, pk)
    target = db.execute(f"SELECT * FROM {data_module._quote(table)} WHERE {where}", tuple(params)).fetchone()
    if target is None:
        raise NotFoundError("行不存在", details={"table": table, "pk": pk})
    target_row = dict(target)
    cascades: list[dict[str, Any]] = []
    blockers: list[dict[str, Any]] = []
    seen: set[tuple[str, int]] = set()

    def walk(parent_table: str, parent_id: Any, depth: int = 0) -> None:
        if depth > 8:
            return
        for ref in _refs(db, parent_table):
            child_table = ref["table"]
            column = ref["column"]
            rows = db.execute(
                f"SELECT * FROM {data_module._quote(child_table)} WHERE {data_module._quote(column)} = ?",
                (parent_id,),
            ).fetchall()
            if not rows:
                continue
            child_meta = data_module.table_meta(db, child_table)
            child_pk = child_meta["primaryKey"]
            if ref["onDelete"] == "CASCADE":
                _merge(
                    cascades,
                    (child_table, column),
                    {"count": len(rows)},
                    [dict(row) for row in rows[:3]],
                )
                for row in rows:
                    if not child_pk:
                        continue
                    values = tuple(dict(row)[name] for name in child_pk)
                    marker = (child_table, hash(values))
                    if marker in seen:
                        continue
                    seen.add(marker)
                    if len(child_pk) == 1:
                        walk(child_table, values[0], depth + 1)
                    else:
                        walk(child_table, values, depth + 1)
            else:
                options = ["delete", "reassign"] if ref["notNull"] else ["null", "reassign"]
                _merge(
                    blockers,
                    (child_table, column),
                    {"count": len(rows), "notNull": ref["notNull"], "options": options},
                    [dict(row) for row in rows[:3]],
                )

    if len(pk) == 1:
        walk(table, next(iter(pk.values())))

    soft: list[dict[str, Any]] = []
    if table == "T2_1_beat":
        rows = db.execute(
            "SELECT * FROM T2_5_fact WHERE reader_reveal_beat_id = ?", (target_row["id"],)
        ).fetchall()
        if rows:
            soft.append(
                {
                    "table": "T2_5_fact",
                    "column": "reader_reveal_beat_id",
                    "count": len(rows),
                    "default": -1,
                    "sample": [dict(row) for row in rows[:3]],
                }
            )
    return {
        "table": table,
        "pk": pk,
        "label": str(target_row.get("title") or target_row.get("name") or target_row.get("id")),
        "cascade": cascades,
        "blockers": blockers,
        "softRefs": soft,
        "counts": {
            "cascade": sum(item["count"] for item in cascades),
            "blockers": sum(item["count"] for item in blockers),
            "softRefs": sum(item["count"] for item in soft),
        },
    }


def delete_plan(db, table: str, raw_pk: str | int) -> dict[str, Any]:
    meta = data_module.table_meta(db, table)
    db.execute("BEGIN")
    try:
        return {**_plan(db, table, _parse_pk(meta, raw_pk)), "revision": data_module.revision(db)}
    finally:
        db.connection.rollback()


def _execute_delete(db, table, pk, plan, action_map) -> None:
    if any((blocker["table"], blocker["column"]) not in action_map for blocker in plan["blockers"]):
        raise BlockedError("仍有引用未处理", details={"plan": plan})
    for key, action in action_map.items():
        blocker = next(
            (b for b in plan["blockers"] if (b["table"], b["column"]) == key), None
        )
        if blocker is None:
            continue
        kind = action.get("action")
        if kind == "delete":
            db.execute(
                f"DELETE FROM {data_module._quote(blocker['table'])} "
                f"WHERE {data_module._quote(blocker['column'])} = ?",
                (pk["id"],),
            )
        elif kind == "null":
            if blocker["notNull"]:
                raise read_module.InvalidError("NOT NULL 外键不能置空", details=blocker)
            db.execute(
                f"UPDATE {data_module._quote(blocker['table'])} "
                f"SET {data_module._quote(blocker['column'])} = NULL "
                f"WHERE {data_module._quote(blocker['column'])} = ?",
                (pk["id"],),
            )
        elif kind == "reassign":
            if "value" not in action:
                raise read_module.InvalidError("reassign 缺少 value", details=blocker)
            db.execute(
                f"UPDATE {data_module._quote(blocker['table'])} "
                f"SET {data_module._quote(blocker['column'])} = ? "
                f"WHERE {data_module._quote(blocker['column'])} = ?",
                (action["value"], pk["id"]),
            )
        else:
            raise read_module.InvalidError("未知删除动作", details=action)
    for soft in plan["softRefs"]:
        db.execute(
            f"UPDATE {data_module._quote(soft['table'])} "
            f"SET {data_module._quote(soft['column'])} = ? "
            f"WHERE {data_module._quote(soft['column'])} = ?",
            (soft["default"], pk["id"]),
        )
    where, params = data_module._pk_where(data_module.table_meta(db, table), pk)
    db.execute(f"DELETE FROM {data_module._quote(table)} WHERE {where}", tuple(params))


def delete_row(
    db_path: str | Path,
    table: str,
    raw_pk: str | int,
    body: dict[str, Any],
    *,
    connections,
    jobs,
) -> dict[str, Any]:
    plans = delete_rows(db_path, table, [{**body, "pk": raw_pk}], connections=connections, jobs=jobs)
    return {"deleted": True, "plan": plans[0]}


def delete_rows(db_path, table, rows, *, connections, jobs) -> list[dict[str, Any]]:
    if not isinstance(rows, list) or not rows or len(rows) > 500:
        raise read_module.InvalidError("请选择要删除的数据行")
    path = str(Path(db_path).expanduser().resolve())
    guard = jobs.write_guard(path, owner="edit") if jobs is not None else data_module._null_guard()
    plans = []
    try:
        with guard, data_module._open_write(path) as write, write.transaction():
            meta = data_module.table_meta(write, table)
            revision = data_module.revision(write) if any(isinstance(row, dict) and row.get("revision") is not None for row in rows) else None
            for row in rows:
                if not isinstance(row, dict) or "pk" not in row:
                    raise read_module.InvalidError("缺少要删除的主键")
                if row.get("revision") is not None and row["revision"] != revision:
                    raise StaleError("故事库已修改，请重新查看删除影响")
                pk = _parse_pk(meta, row["pk"])
                actions = row.get("actions") or []
                if not isinstance(actions, list):
                    raise read_module.InvalidError("actions 必须是数组")
                action_map = {(item.get("table"), item.get("column")): item for item in actions if isinstance(item, dict)}
                plan = _plan(write, table, pk)
                _execute_delete(write, table, pk, plan, action_map)
                plans.append(plan)
    except sqlite3.IntegrityError as exc:
        raise data_module.ConflictError(
            str(exc), details={"table": table, "sqlite": getattr(exc, "sqlite_errorname", "")}
        ) from exc
    connections.invalidate(path)
    return plans


def record_delete_plan(db, kind: str, row_id: int) -> dict[str, Any]:
    return delete_plan(db, _type_def(kind)["table"], row_id)


def record_delete(db_path, kind: str, row_id: int, body: dict[str, Any], *, connections, jobs) -> dict[str, Any]:
    return delete_row(db_path, _type_def(kind)["table"], row_id, body, connections=connections, jobs=jobs)
