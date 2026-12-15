"""Preview and apply a same-type merge, including incoming database references."""
from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any

from ..db.database import StoryDB
from . import beat_summary, data, read, records

quote = data._quote
LOOPS = {
    "T1_7_relation": ("from_entity_id", "to_entity_id"),
    "T2_3_beat_edge": ("from_beat_id", "to_beat_id"),
    "T1_5_location_profile": ("entity_id", "parent_id"),
    "T3_5_manuscript": ("id", "parent_manuscript_id"),
}
FIXED_FIELDS = {"id", "ordinal", "no", "created_at", "updated_at", "word_count", "time_ms"}
ORDERED_CHILDREN = {"T3_1_episode": ("manuscript_id", "no"), "T3_2_scene": ("episode_id", "ordinal"), "T3_4_shot": ("scene_id", "ordinal")}
KINDS_BY_TABLE = {info["table"]: kind for kind, info in data.NODE_TYPES.items()}


def _update(db, table, rowid, values):
    if values:
        assignments = ", ".join(f"{quote(key)} = ?" for key in values)
        db.execute(f"UPDATE {quote(table)} SET {assignments} WHERE rowid = ?", (*values.values(), rowid))


def _unique_match(db, table, row, rowid):
    primary = [column[1] for column in db.execute(f"PRAGMA table_info({quote(table)})") if column[5]]
    if len(primary) == 1 and primary[0] in row and row[primary[0]] is not None:
        found = db.execute(f"SELECT rowid AS merge_rowid, * FROM {quote(table)} WHERE rowid <> ? AND {quote(primary[0])} = ?",
                           (rowid, row[primary[0]])).fetchone()
        if found:
            return dict(found), primary
    for _, index, unique, _, partial in db.execute(f"PRAGMA index_list({quote(table)})"):
        if not unique:
            continue
        keys = [item[2] for item in db.execute(f"PRAGMA index_info({quote(index)})")]
        if any(key not in row or row[key] is None for key in keys):
            continue
        suffix = ""
        if partial:
            sql = db.execute("SELECT sql FROM sqlite_master WHERE name = ?", (index,)).fetchone()[0]
            condition = sql[sql.upper().index(" WHERE ") + 7:]
            candidate = "SELECT " + ", ".join(f"? AS {quote(key)}" for key in row)
            if not db.execute(f"SELECT 1 FROM ({candidate}) WHERE {condition}", tuple(row.values())).fetchone():
                continue
            suffix = f" AND ({condition})"
        where = " AND ".join(f"{quote(key)} = ?" for key in keys)
        found = db.execute(f"SELECT rowid AS merge_rowid, * FROM {quote(table)} WHERE rowid <> ? AND {where}{suffix}",
                           (rowid, *(row[key] for key in keys))).fetchone()
        if found:
            return dict(found), keys
    return None


def _related_label(db, table, meta, row, keys):
    if table in KINDS_BY_TABLE:
        return records._label(KINDS_BY_TABLE[table], row)
    labels = []
    for column in meta["columns"]:
        other = column.get("foreignKey", {}).get("table")
        name = column["name"]
        if other not in KINDS_BY_TABLE or name in keys or row.get(name) is None:
            continue
        node = records._row_by_id(db, other, row[name])
        if node:
            labels.append(records._label(KINDS_BY_TABLE[other], node))
    return " / ".join(labels) or str(row.get("description") or "相关记录")


def _merge(db, kind, source, target, choices):
    table = records._type_def(kind)["table"]
    origin = records._row_by_id(db, table, source)
    dest = records._row_by_id(db, table, target)
    if not origin or not dest:
        raise records.NotFoundError("待合并的记录已不存在")
    columns = data.table_meta(db, table)["columns"]
    summaries = []
    conflicts = {}
    targets = {}

    def reconcile(name, column, incoming, kept, meta):
        if incoming == kept or incoming in (None, ""):
            return kept
        if kept in (None, "") and name not in choices:
            return incoming
        conflicts[name] = {"key": name, "column": column, "source": incoming, "target": kept, "meta": meta}
        return choices.get(name, kept)

    refs = {}
    for ref in records._refs(db, table):
        refs.setdefault(ref["table"], set()).add(ref["column"])
    if kind == "beat":
        refs.setdefault("T2_5_fact", set()).add("reader_reveal_beat_id")

    for child, keys in refs.items():
        where = " OR ".join(f"{quote(key)} = ?" for key in sorted(keys))
        qchild = quote(child)
        affected = [dict(row) for row in db.execute(f"SELECT rowid AS merge_rowid, * FROM {qchild} WHERE {where} ORDER BY rowid", (source,) * len(keys))]
        if not affected:
            continue
        meta = data.table_meta(db, child)
        impacts = []
        for row in affected:
            rowid = row.pop("merge_rowid")
            if child == table and row.get("id") == source:
                continue
            changes = {key: target for key in keys if row.get(key) == source}
            impact = {"label": _related_label(db, child, meta, row, keys), "action": "move"}
            impacts.append(impact)
            updated = {**row, **changes}
            loop = LOOPS.get(child)
            if loop and updated.get(loop[0]) == updated.get(loop[1]):
                if child in ("T1_7_relation", "T2_3_beat_edge"):
                    removed_children = records._plan(db, child, {"id": row["id"]})["cascade"]
                    summaries.extend({"table": item["table"], "count": item["count"], "deduplicated": item["count"]}
                                     for item in removed_children)
                    db.execute(f"DELETE FROM {qchild} WHERE rowid = ?", (rowid,))
                    impact["action"] = "remove"
                    continue
                changes[loop[1]] = None
            if child == "T1_3_alias" and updated.get("target_entity_id") == updated.get("from_entity_id"):
                changes["from_entity_id"] = None

            match = _unique_match(db, child, {**row, **changes}, rowid)
            if not match:
                _update(db, child, rowid, changes)
                continue
            if child in ORDERED_CHILDREN:
                parent, rank = ORDERED_CHILDREN[child]
                changes[rank] = db.execute(f"SELECT COALESCE(MAX({rank}), 0) + 1 FROM {qchild} WHERE {parent} = ?", (target,)).fetchone()[0]
                _update(db, child, rowid, changes)
                impact["action"] = "renumber"
                continue

            other, unique_keys = match
            other_id = other.pop("merge_rowid")
            merged = {}
            for key, value in {**row, **changes}.items():
                if key in FIXED_FIELDS or key in unique_keys:
                    continue
                final = reconcile(f"{child}:{rowid}:{key}", key, value, other.get(key), data._col(meta, key))
                if final != other.get(key):
                    merged[key] = final
            # Some duplicate related rows have their own incoming references. Let
            # foreign-key checks reject the merge instead of dropping those records.
            if "id" in row and any(
                db.execute(f"SELECT 1 FROM {quote(ref['table'])} WHERE {quote(ref['column'])} = ? LIMIT 1",
                           (row["id"],)).fetchone() for ref in records._refs(db, child)
            ):
                raise read.InvalidError("重复关联仍有下级引用，请先处理这些关联")
            db.execute(f"DELETE FROM {qchild} WHERE rowid = ?", (rowid,))
            _update(db, child, other_id, merged)
            impact["action"] = "deduplicate"
        if impacts:
            summaries.append({"table": child, "count": len(impacts), "items": impacts,
                              "deduplicated": sum(item["action"] in ("remove", "deduplicate") for item in impacts)})

    for column in columns:
        name = column["name"]
        if name in FIXED_FIELDS or column["readonly"]:
            continue
        incoming, kept = origin.get(name), dest.get(name)
        if name in refs.get(table, ()):
            incoming = None if incoming in (source, target) else incoming
            kept = None if kept in (source, target) else kept
        value = reconcile(f"record:{name}", name, incoming, kept, column)
        if name in refs.get(table, ()) and value in (source, target):
            raise read.InvalidError("合并后的记录不能引用自身")
        if value != dest.get(name):
            targets[name] = value

    if set(choices) - set(conflicts):
        raise read.InvalidError("包含无效的冲突字段")
    db.execute(f"DELETE FROM {quote(table)} WHERE id = ?", (source,))
    beat_summary._update(db, table, {"id": target}, targets)
    return {"source": records._label(kind, origin), "target": records._label(kind, dest),
            "changes": summaries, "conflicts": list(conflicts.values()), "fields": targets, "columns": columns}


def merge_records(path, kind, body, *, connections, jobs):
    source, target = body.get("sourceId"), body.get("targetId")
    if type(source) is not int or type(target) is not int or source == target:
        raise read.InvalidError("请选择同一类型的两条不同记录")
    choices = body.get("choices", {})
    if not isinstance(choices, dict) or any(value is not None and type(value) not in (str, int, float) for value in choices.values()):
        raise read.InvalidError("冲突字段需要指定保留值")
    path = Path(path).resolve()
    try:
        if body.get("preview") is True:
            live = connections.get(path)
            with closing(sqlite3.connect(":memory:")) as connection:
                live.connection.backup(connection)
                connection.row_factory = sqlite3.Row
                connection.execute("PRAGMA foreign_keys = ON")
                snapshot = StoryDB(connection, path, readonly=False)
                revision = data.revision(snapshot)
                with snapshot.transaction():
                    return {**_merge(snapshot, kind, source, target, {}), "revision": revision}
        guard = jobs.write_guard(str(path), owner="merge") if jobs is not None else data._null_guard()
        with guard, data._open_write(path) as db, db.transaction():
            if data.revision(db) != body.get("revision"):
                raise records.StaleError("故事库已变化，请重新检查合并内容")
            _merge(db, kind, source, target, choices)
        connections.invalidate(path)
        return {"id": target}
    except sqlite3.IntegrityError as exc:
        raise records._integrity_error(exc, kind=kind) from exc
