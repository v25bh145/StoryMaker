"""Author notes stored inside the story library."""
from pathlib import Path
from uuid import uuid4

from . import data, memory, read, records

TABLE = "_story_annotation"
PURGE_TABLE = "_story_annotation_purge"


def exists(db):
    return TABLE in db.table_names()


def _ensure(db):
    db.execute(f"""CREATE TABLE {TABLE} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        node_id INTEGER NOT NULL,
        field TEXT,
        quote TEXT,
        start INTEGER,
        body TEXT NOT NULL
    )""")
    db.execute(f"CREATE INDEX {TABLE}_node ON {TABLE}(type, node_id)")
    tables = set(db.table_names())
    for kind, definition in records.NODE_TYPES.items():
        table = definition["table"]
        if table in tables:
            db.execute(f"""CREATE TRIGGER {TABLE}_{kind} AFTER DELETE ON {table}
                BEGIN DELETE FROM {TABLE} WHERE type = '{kind}' AND node_id = OLD.id; END""")


def purge_state(connection):
    if connection.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (PURGE_TABLE,)).fetchone() is None:
        return None
    return tuple(connection.execute(f"SELECT token, last_id FROM {PURGE_TABLE}").fetchone())


def purge_token(connection):
    state = purge_state(connection)
    return state[0] if state else None


def _set_purge(connection, token, last_id):
    connection.execute(f"CREATE TABLE IF NOT EXISTS {PURGE_TABLE}(token TEXT NOT NULL, last_id INTEGER NOT NULL)")
    connection.execute(f"DELETE FROM {PURGE_TABLE}")
    connection.execute(f"INSERT INTO {PURGE_TABLE}(token, last_id) VALUES (?,?)", (token, last_id))


def discard_snapshot_notes(connection, purge):
    if connection.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (TABLE,)).fetchone():
        connection.execute(f"DELETE FROM {TABLE}")
    _set_purge(connection, *purge)


def is_annotation_dump_line(line):
    return line.startswith((
        f"CREATE TABLE {TABLE} ", f"CREATE TABLE {PURGE_TABLE}(",
        f'INSERT INTO "{TABLE}" ', f'INSERT INTO "{PURGE_TABLE}" ',
        f"CREATE INDEX {TABLE}_", f"CREATE TRIGGER {TABLE}_",
        f"""INSERT INTO "sqlite_sequence" VALUES('{TABLE}',""",
    ))


def _notes(db):
    return [dict(row) for row in db.execute(f"SELECT * FROM {TABLE} ORDER BY id DESC")] if exists(db) else []


def list_notes(db):
    return {"annotations": _notes(db)}


def _target(db, body):
    kind, identity = body.get("type"), body.get("nodeId")
    if not isinstance(kind, str) or kind not in records.NODE_TYPES or type(identity) is not int or not 0 <= identity < 2**63:
        raise read.InvalidError("请选择有效的批注节点")
    table = records.NODE_TYPES[kind]["table"]
    if records._row_by_id(db, table, identity) is None:
        raise records.NotFoundError("批注节点已删除")
    field, quote, start = body.get("field"), body.get("quote"), body.get("start")
    if field is not None and (not isinstance(field, str) or data._col(data.table_meta(db, table), field) is None):
        raise read.InvalidError("批注栏目无效")
    if quote is not None:
        if field is None or not isinstance(quote, str) or not quote.strip() or len(quote) > 12_000:
            raise read.InvalidError("请选择有效的批注文字")
        if start is not None and (type(start) is not int or not 0 <= start < 2**31):
            raise read.InvalidError("批注文字的位置无效")
    elif start is not None:
        raise read.InvalidError("批注位置缺少所选文字")
    return kind, identity, field, quote, start


def mutate(path, action, body, *, jobs, connections):
    path = Path(path).resolve()
    identity = body.get("id")
    if action in ("edit", "delete") and (type(identity) is not int or not 0 < identity < 2**63):
        raise read.InvalidError("批注编号无效")
    if action in ("add", "edit"):
        content = body.get("body")
        if not isinstance(content, str) or not content.strip() or len(content) > 12_000:
            raise read.InvalidError("请输入 1 至 12,000 字的批注")
        content = content.strip()
    guard = (jobs.write_guard(path, owner="annotation", capture=action != "clear")
             if jobs is not None else data._null_guard())
    with guard, data._open_write(path) as db, db.transaction():
        if action == "add":
            target = _target(db, body)
            if not exists(db):
                _ensure(db)
            purge = purge_state(db.connection)
            sequence = db.execute("SELECT seq FROM sqlite_sequence WHERE name = ?", (TABLE,)).fetchone()
            next_id = max(purge[1] if purge else 0, sequence[0] if sequence else 0) + 1
            identity = db.execute(
                f"INSERT INTO {TABLE}(id, type, node_id, field, quote, start, body) VALUES (?,?,?,?,?,?,?)",
                (next_id, *target, content),
            ).lastrowid
        elif action == "clear":
            if exists(db) and db.execute(f"DELETE FROM {TABLE}").rowcount:
                last_id = db.execute("SELECT seq FROM sqlite_sequence WHERE name = ?", (TABLE,)).fetchone()[0]
                _set_purge(db.connection, uuid4().hex, last_id)
        else:
            if not exists(db) or db.execute(f"SELECT 1 FROM {TABLE} WHERE id = ?", (identity,)).fetchone() is None:
                raise records.NotFoundError("这条批注已删除")
            if action == "edit":
                db.execute(f"UPDATE {TABLE} SET body = ? WHERE id = ?", (content, identity))
            else:
                db.execute(f"DELETE FROM {TABLE} WHERE id = ?", (identity,))
    connections.invalidate(path)
    return {"id": identity, "discardedHistory": jobs.history.purged_entries(path) if action == "clear" and jobs else []}


def split_references(items):
    if items is None:
        return [], []
    if not isinstance(items, list) or len(items) > 100:
        raise read.InvalidError("最多引用 100 个故事节点或批注")
    nodes, notes = [], []
    for item in items:
        if isinstance(item, dict) and item.get("type") == "annotation":
            identity = item.get("id")
            if type(identity) is not int or not 0 < identity < 2**63:
                raise read.InvalidError("批注引用编号无效")
            notes.append(identity)
        else:
            nodes.append(item)
    return nodes, list(dict.fromkeys(notes))


def references(db, ids, story_memory, args):
    # A note may describe the ending even when attached to the first scene.
    if not ids or story_memory["scope"]["view"] != "objective":
        return []
    notes = {}
    if exists(db):
        placeholders = ",".join("?" for _ in ids)
        notes = {row["id"]: dict(row) for row in db.execute(
            f"SELECT * FROM {TABLE} WHERE id IN ({placeholders})", ids)}
    if set(ids) != notes.keys():
        raise read.InvalidError("引用的批注已删除，请重新选择")
    result = []
    for identity in ids:
        item = notes[identity]
        kind = item["type"]
        node = records._row_by_id(db, records.NODE_TYPES[kind]["table"], item["node_id"])
        if node and memory.allows_context(kind, node, story_memory, args):
            result.append({**item, "label": records._label(kind, node)})
    return result
