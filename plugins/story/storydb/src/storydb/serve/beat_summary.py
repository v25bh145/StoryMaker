"""Analyze a beat on a private snapshot and apply the reviewed patch atomically."""
from __future__ import annotations

import re
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any

from ..db.database import SCHEMA_VERSION, StoryDB, open_db
from ..errors import StoryDBError
from ..extract.runner import TaskRunner
from ..llm import require_llm
from ..prompts import PromptRegistry
from ..types import BuildOptions
from . import data, memory, observe, organize, read, records


BEAT_TABLE = data.NODE_TYPES["beat"]["table"]
NODE_KINDS = frozenset(data.NODE_TYPES) - {"beat", "manuscript", "episode", "scene", "shot"}
RELATED_TABLES = tuple(table for table in records.RELATED["beat"] if table != "T3_3_scene_beat")
quote = data._quote
REFERENCE = re.compile(r"\[\[([a-z_]+):(\d+)\|([^\]\n]+)\]\]")
ACTION_KEYS = {"create": "insert", "insert": "insert", "update": "update", "delete": "delete"}


def _normalize_node(action: Any, index: int, refs: set[str]) -> Any:
    if not isinstance(action, dict):
        return action
    action = dict(action)
    wrappers = NODE_KINDS.intersection(action)
    if len(wrappers) == 1 and "row" not in action:
        kind = next(iter(wrappers))
        if isinstance(action[kind], dict) and action.get("type", kind) == kind:
            fields = action.pop(kind)
            action = {**fields, **action, "type": kind}
    if "type" not in action and action.get("kind") in read.ENTITY_KINDS and "name" in action:
        action["type"] = "entity"
    if not isinstance(action.get("type"), str) or action["type"] not in NODE_KINDS:
        return action
    op = action.get("op", "update" if "id" in action else "insert")
    action["op"] = "insert" if op == "create" else op
    action.setdefault("reason", "根据摘要整理节点")
    metadata = {"type", "op", "id", "ref", "row", "reason"}
    if "row" not in action and action["op"] != "delete":
        action["row"] = {key: action.pop(key) for key in tuple(action) if key not in metadata}
    if action["type"] == "entity" and isinstance(action.get("row"), dict) and type(action["row"].get("original")) is bool:
        action["row"] = {**action["row"], "original": int(action["row"]["original"])}
    if action["op"] == "insert" and "ref" not in action:
        ref = f"@node_{index + 1}"
        while ref in refs:
            ref += "_"
        action["ref"] = ref
        refs.add(ref)
    return action


def _normalize_related(entries: list, db: StoryDB) -> list:
    actions = []
    for entry in entries:
        if not isinstance(entry, dict):
            actions.append(entry)
            continue
        groups = [key for key in entry if key in ACTION_KEYS]
        if groups and "op" not in entry and set(entry) <= {"table", "reason", *ACTION_KEYS}:
            for group in groups:
                items = entry[group] if isinstance(entry[group], list) else [entry[group]]
                for item in items:
                    if not isinstance(item, dict):
                        raise ValueError("关联操作必须包含记录对象")
                    actions.append({
                        "table": entry.get("table"),
                        "reason": entry.get("reason") or "根据摘要整理关联",
                        **item,
                        "op": ACTION_KEYS[group],
                    })
        else:
            actions.append(dict(entry))

    for action in actions:
        if not isinstance(action, dict) or action.get("table") not in RELATED_TABLES:
            continue
        if action.get("op") == "create":
            action["op"] = "insert"
        op = action.get("op")
        action.setdefault("reason", "根据摘要整理关联")
        meta = data.table_meta(db, action["table"])
        if "row" not in action and "pk" not in action and op in ("insert", "update", "delete"):
            metadata = {"table", "op", "reason"}
            fields = {key: action.pop(key) for key in tuple(action) if key not in metadata}
            if op != "insert":
                action["pk"] = {key: fields.pop(key) for key in meta["primaryKey"] if key in fields}
            if fields or op != "delete":
                action["row"] = fields
        row = action.get("row")
        if op == "insert" and isinstance(row, dict):
            anchors = [col["name"] for col in meta["columns"] if col.get("foreignKey", {}).get("table") == BEAT_TABLE]
            if len(anchors) == 1:
                action["row"] = {anchors[0]: "@beat", **row}
    return actions


def _normalize(plan: Any, db: StoryDB) -> Any:
    if not isinstance(plan, dict):
        return plan
    plan = dict(plan)
    nodes = plan.get("nodes")
    if isinstance(nodes, list):
        refs = {"@beat", *(node["ref"] for node in nodes if isinstance(node, dict) and isinstance(node.get("ref"), str))}
        plan["nodes"] = [_normalize_node(node, index, refs) for index, node in enumerate(nodes)]
    related = plan.get("related")
    if isinstance(related, dict):
        related = [related]
    if isinstance(related, list):
        plan["related"] = _normalize_related(related, db)
    return plan


def _lookup(db: StoryDB, table: str, row_id: int | None) -> dict[str, Any]:
    if row_id is None:
        return {}
    row = records._row_by_id(db, table, row_id)
    if row is None:
        raise records.StaleError("待编辑的记录已经不存在")
    return row


def _fields(db: StoryDB, table: str, values: dict, refs: dict[str, int]) -> dict:
    meta = data.table_meta(db, table)
    resolved = {}
    for name, value in values.items():
        column = data._col(meta, name)
        if column and (column.get("foreignKey") or name == "reader_reveal_beat_id"):
            if isinstance(value, str) and value.startswith("@"):
                if value not in refs:
                    raise read.InvalidError(f"未找到节点引用 {value}")
                value = refs[value]
            if value is not None and type(value) is not int:
                raise read.InvalidError("外键请使用现有编号或新增节点引用")
        resolved[name] = value
    return resolved


def _update(db: StoryDB, table: str, pk: dict, values: dict) -> None:
    if not values:
        return
    meta = data.table_meta(db, table)
    clean = data._update_values(db, meta, data._validate_values(meta, values, insert=False), pk)
    where, params = data._pk_where(meta, pk)
    assignments = [f"{quote(name)} = ?" for name in clean]
    if data._col(meta, "updated_at"):
        assignments.append("updated_at = datetime('now')")
    db.execute(f"UPDATE {quote(table)} SET {', '.join(assignments)} WHERE {where}", (*clean.values(), *params))


def _preview(before: dict, after: dict, action: str, kind: str, reason: str, *, key: str,
             editable=(), raw=None, ref=None) -> dict:
    # Keep patch previews compact, including only changed fields on updates.
    if action == "update":
        keys = [key for key in after if before.get(key) != after[key] and key != "updated_at"]
        before, after = ({key: row.get(key) for key in keys} for row in (before, after))
    return {"before": before, "after": after, "action": action, "type": kind, "reason": reason,
            "key": key, "ref": ref, "editable": [name for name in editable if name in after],
            "raw": {name: value for name, value in (raw or {}).items() if name in after}}


def _source_text(values: dict) -> str:
    return "。".join(str(values[name]).strip().rstrip("。") for name in
                     ("title", "summary", "goal", "obstacle", "outcome", "function_tag")
                     if isinstance(values.get(name), str) and values[name].strip())


def _execute(db: StoryDB, args: dict, plan: dict, edits=None, *, resolved_related=None) -> tuple[int, list[dict]]:
    edits = edits or {}
    beat_id = args.get("beat_id")
    old_beat = _lookup(db, BEAT_TABLE, beat_id)
    written = args.get("fields") or {}
    if not old_beat:
        written = {name: value for name, value in written.items() if value is not None and value != ""}
    provided = args["summary"] if args["summary"].strip() else _source_text({**old_beat, **written})
    summary = plan.get("summary") or provided
    values = {**plan["beat"], **written, "summary": summary, **edits.get("beat", {})}
    if values["summary"] is not None:
        values["summary"] = REFERENCE.sub(r"\3", str(values["summary"]))
    allowed_beat = [col["name"] for col in data.table_meta(db, BEAT_TABLE)["columns"] if not col["readonly"] and col["name"] not in ("id", "ordinal")]
    if beat_id is None:
        if not str(values.get("title") or "").strip():
            values["title"] = str(values["summary"] or "").strip().split("。", 1)[0][:32] or "未命名拍"
        records._insert_position(db, "beat", values, args.get("position"))
        # Locally unfilled fields can use SQL defaults; explicit model nulls are validated.
        values = {name: value for name, value in values.items() if value is not None or name in plan["beat"]}
        basic = {name: value for name, value in values.items() if not (isinstance(value, str) and value.startswith("@") and name.endswith("_id"))}
        beat_id = records._insert_node(db, "beat", _fields(db, BEAT_TABLE, basic, {}))["id"]
    refs = {"@beat": beat_id}
    changes = []
    deletions = []
    for index, action in enumerate(plan["nodes"]):
        key = f"node:{index}"
        kind, operation = action["type"], action["op"]
        if kind not in NODE_KINDS:
            raise read.InvalidError("摘要分析不支持这种节点操作")
        table = data.NODE_TYPES[kind]["table"]
        if operation == "delete":
            deletions.append((key, action))
            continue
        raw = {**(action.get("row") or {}), **edits.get(key, {})}
        row = _fields(db, table, raw, refs)
        if operation == "insert":
            ref = action.get("ref")
            if not ref or ref in refs:
                raise read.InvalidError("新增节点须有唯一引用")
            after = records._insert_node(db, kind, row)
            refs[ref] = after["id"]
            before = {}
        else:
            row_id = action.get("id")
            if not row_id:
                raise read.InvalidError("修改节点须指定编号")
            before = _lookup(db, table, row_id)
            _update(db, table, {"id": row_id}, row)
            after = _lookup(db, table, row_id)
        editable = [col["name"] for col in data.table_meta(db, table)["columns"] if not col["readonly"] and not col["primaryKey"]]
        changes.append(_preview(before, after, operation, kind, action["reason"], key=key, editable=editable, raw=raw, ref=action.get("ref")))

    fields = _fields(db, BEAT_TABLE, values, refs)
    if old_beat:
        fields = {name: value for name, value in fields.items() if name not in old_beat or old_beat[name] != value}
    _update(db, BEAT_TABLE, {"id": beat_id}, fields)
    beat = _lookup(db, BEAT_TABLE, beat_id)
    beat_change = _preview(old_beat, beat, "update" if old_beat else "insert", "beat", "根据摘要整理拍的内容", key="beat", editable=allowed_beat, raw=values, ref="@beat")
    if beat_change["after"]:
        changes.insert(0, beat_change)

    for index, action in enumerate(plan["related"]):
        slot = index if resolved_related is None else len(resolved_related)
        key = f"related:{slot}"
        table = action["table"]
        if table not in RELATED_TABLES:
            raise read.InvalidError("摘要分析不支持这种拍关联")
        meta = data.table_meta(db, table)
        operation = action["op"]
        raw = {**(action.get("row") or {}), **edits.get(key, {})}
        row = _fields(db, table, raw, refs)
        pk = _fields(db, table, action.get("pk") or {}, refs)
        if (resolved_related is not None and operation == "insert"
                and len(meta["primaryKey"]) > 1 and all(name in row for name in meta["primaryKey"])):
            # A restated association is an edit of the existing row. Only
            # explicitly supplied values may change; SQL defaults are for inserts.
            pk = {name: row[name] for name in meta["primaryKey"]}
            existing = data._fetch_row(db, meta, pk)
            if existing and records._related_anchor(meta, BEAT_TABLE, existing, beat_id):
                row = {name: value for name, value in data._validate_values(meta, row, insert=True).items()
                       if name not in pk and existing[name] != value}
                if not row:
                    continue
                operation = "update"
                raw = {name: raw[name] for name in row}
                action = {**action, "op": operation, "row": raw, "pk": pk}
        before = data._fetch_row(db, meta, pk) if operation != "insert" else {}
        records._change_related(db, "beat", beat, meta, {"op": operation, "row": row, "pk": pk})
        if resolved_related is not None:
            resolved_related.append(action)
        editable = [col["name"] for col in meta["columns"] if not col["readonly"] and col["name"] != "id"
                    and raw.get(col["name"]) != "@beat" and (operation == "insert" or not col["primaryKey"])]
        changes.append(_preview(before or {}, {**(before or {}), **row} if operation != "delete" else {}, operation, table, action["reason"],
                                key=key, editable=editable, raw=raw))

    for key, action in deletions:
        kind, row_id = action["type"], action.get("id")
        if not row_id:
            raise read.InvalidError("删除节点须指定编号")
        table = data.NODE_TYPES[kind]["table"]
        before = _lookup(db, table, row_id)
        pk = {"id": row_id}
        deletion = records._plan(db, table, pk)
        owned_profiles = set(records.PROFILE_TABLES.values()) if kind == "entity" else set()
        if deletion["blockers"] or deletion["softRefs"] or any(
            reference["table"] not in owned_profiles for reference in deletion["cascade"]
        ):
            raise read.InvalidError("节点仍被其他记录引用，请修改关联而不是删除节点")
        db.execute(f"DELETE FROM {quote(table)} WHERE id = ?", (row_id,))
        reason = action["reason"]
        if deletion["cascade"]:
            reason += "（同时移除该实体的档案）"
        changes.append(_preview(before, {}, "delete", kind, reason, key=key))
    if not old_beat and args.get("sceneLink") is not None:
        scene_id = args["sceneLink"]
        if type(scene_id) is not int:
            raise read.InvalidError("请选择有效的场景")
        db.execute("INSERT INTO T3_3_scene_beat(scene_id, beat_id) VALUES (?, ?)", (scene_id, beat_id))
    if not old_beat and args.get("track"):
        from .timeline import place_clip
        track = args["track"]
        place_clip(db, track.get("episodeId"), "beat", beat_id, track)
    return beat_id, changes


def explicit_references(db: StoryDB, references, text: str = "") -> list[dict]:
    references = [] if references is None else references
    if not isinstance(references, list) or len(references) > 100:
        raise read.InvalidError("最多引用 100 个故事节点")
    explicit = {}
    for reference in [*references, *({"type": kind, "id": int(raw_id)} for kind, raw_id, _ in REFERENCE.findall(text))]:
        kind = reference.get("type") if isinstance(reference, dict) else None
        row_id = reference.get("id") if isinstance(reference, dict) else None
        if not isinstance(kind, str) or kind not in data.NODE_TYPES or type(row_id) is not int or row_id < 0:
            raise read.InvalidError("存在类型或编号无效的节点引用")
        row = _lookup(db, data.NODE_TYPES[kind]["table"], row_id)
        explicit[(kind, row_id)] = {"type": kind, "id": row_id, "label": records._label(kind, row)}
    return list(explicit.values())


def _context(db: StoryDB, args: dict) -> dict:
    from . import author_notes

    context = {}
    fields = {}
    story_memory = memory.build(db, args)
    for kind in sorted(NODE_KINDS | {"beat"}):
        definition = data.NODE_TYPES[kind]
        table = definition["table"]
        meta = data.table_meta(db, table)
        columns = meta["columns"]
        label = definition["labelField"]
        important = {
            "kind", "from_entity_id", "to_entity_id", "target_entity_id", "entity_id",
            "fact_id", "beat_id", "since_beat_id", "state", "old_value", "new_value", "ordinal",
        }
        columns_sql = ", ".join(["id", f"{quote(label)} AS label", *[quote(col["name"]) for col in columns if col["name"] in important and col["name"] != label]])
        # Prefer names already present in the abstract. Keep a bounded work context.
        rows = db.execute(
            f"SELECT {columns_sql} FROM {quote(table)} ORDER BY instr(?, {quote(label)}) > 0 DESC, id LIMIT 24",
            (args["summary"],),
        )
        context[kind] = [projected for row in rows
                         if (projected := memory.context_row(kind, dict(row), story_memory, args, display_label=True))]
        fields[kind] = organize.spec(meta)["fields"]
    beat = _lookup(db, BEAT_TABLE, args.get("beat_id"))
    before_fields = args.get("beforeFields")
    if beat and before_fields is not None:
        if not isinstance(before_fields, dict):
            raise read.InvalidError("修改前的拍字段必须为对象")
        if any(name not in beat or beat[name] != value for name, value in before_fields.items()):
            raise records.StaleError("拍已被其他窗口修改，请重新加载后再分析")
    node_refs, note_refs = author_notes.split_references(args.get("references"))
    explicit = [projected for item in explicit_references(db, node_refs, args["summary"])
                if (projected := memory.context_row(item["type"], item, story_memory, args, display_label=True))]
    current = memory.context_row("beat", beat, story_memory, args) if beat else None
    related = {}
    if current and story_memory["scope"]["view"] == "objective":
        for table, rows in records._related(db, "beat", beat).items():
            kind = next((kind for kind, definition in data.NODE_TYPES.items() if definition["table"] == table), None)
            candidates = memory.related_rows(data.table_meta(db, table), rows, args)
            related[table] = [projected for row in candidates
                              if (projected := memory.context_row(kind, row, story_memory, args))] if kind else candidates
    written = args.get("fields") or {}
    return {
        "新摘要": args["summary"], "手写字段": written, "修改前的拍": current or {},
        "修改后的拍": {**(current or {}), **written, "summary": args["summary"]},
        "关联": related,
        "本次故事记忆": story_memory,
        "显式引用": explicit, "节点目录": context, "字段": fields,
        "引用的作者批注": author_notes.references(db, note_refs, story_memory, args),
        "字段标记": "!必填，#整数，=后为可选值",
        "关联清单": {table: organize.spec(data.table_meta(db, table)) for table in RELATED_TABLES},
    }


def analyze(job: dict, *, llm=None) -> dict:
    args = job["args"]
    summary = str(args.get("summary") or "")
    if len(summary) > 12_000:
        raise read.InvalidError("摘要不可超过 12000 字符")
    args = {**args, "summary": summary}
    path = Path(args["db_path"]).resolve()
    observe.emit_phase("读取情节和关联资料", done=0, total=3)
    with open_db(path, readonly=True) as source, closing(sqlite3.connect(":memory:")) as snapshot:
        if source.schema_version() != SCHEMA_VERSION:
            raise read.SchemaOldError("请先升级故事库")
        source.connection.backup(snapshot)
        snapshot.row_factory = sqlite3.Row
        snapshot.execute("PRAGMA foreign_keys = ON")
        db = StoryDB(snapshot, path, readonly=False)
        revision = data.revision(db)
        runner = TaskRunner(require_llm(llm), PromptRegistry(), BuildOptions())
        changes: list[dict] = []
        resolved_related: list[dict] = []

        def validate(plan):
            observe.emit_phase("校验变更", done=2, total=3)
            snapshot.execute("SAVEPOINT validation")
            try:
                related = []
                _, changes[:] = _execute(db, args, plan, resolved_related=related)
                resolved_related[:] = related
            except (sqlite3.Error, StoryDBError, TypeError, KeyError) as exc:
                raise ValueError(str(exc)) from exc
            finally:
                snapshot.execute("ROLLBACK TO validation")
                snapshot.execute("RELEASE validation")

        context = _context(db, args)
        if not summary.strip() and not _source_text(context["修改后的拍"]):
            raise read.InvalidError("请先填写摘要或标题、目标等基本信息")
        observe.emit_phase("分析摘要", done=1, total=3)
        def compact_payload():
            return {**context, "节点目录": {kind: rows[:20] for kind, rows in context["节点目录"].items()}}

        plan = runner.run(
            "beat.summary", context, scope="beat-summary", validate=validate,
            normalize=lambda value: _normalize(value, db), compact_payload=compact_payload,
        )
        plan = {**plan, "related": resolved_related}
        observe.emit_phase("生成变更预览", done=3, total=3)
    return {"revision": revision, "path": str(path), "changes": changes, "plan": plan, "summary": summary,
            "memory": context["本次故事记忆"], **({"reply": plan["reply"]} if "reply" in plan else {})}


def _checked_edits(result, edits):
    edits = {} if edits is None else edits
    allowed = {change.get("key"): set(change.get("editable", [])) for change in result.get("changes", [])}
    if not isinstance(edits, dict) or any(
        not isinstance(values, dict) or set(values) - allowed.get(key, set())
        or any(value is not None and type(value) not in (str, int, float) for value in values.values())
        for key, values in edits.items()
    ):
        raise read.InvalidError("只能修改预览中可编辑的值")
    for change in result.get("changes", []):
        values = edits.get(change.get("key"), {})
        for field, choices in change.get("choices", {}).items():
            if field in values and values[field] not in choices:
                raise read.InvalidError(f"{field} 不在预览允许的选项中")
    return edits


def apply(db_path, job, *, connections, jobs, edits=None) -> dict:
    path = Path(db_path).resolve()
    result = job.result or {}
    if job.kind != "beat_summary" or job.state != "succeeded" or result.get("path") != str(path):
        raise read.InvalidError("该分析结果不属于当前故事库")
    edits = _checked_edits(result, edits)
    try:
        with jobs.write_guard(str(path), owner="beat-summary"), data._open_write(path) as db, db.transaction():
            if data.revision(db) != result["revision"]:
                raise records.StaleError("数据库已修改，请重新分析摘要")
            beat_id, _ = _execute(db, {**job.args, "summary": result["summary"]}, result["plan"], edits)
    except sqlite3.IntegrityError as exc:
        raise records._integrity_error(exc, kind="beat") from exc
    connections.invalidate(path)
    return {"id": beat_id}
