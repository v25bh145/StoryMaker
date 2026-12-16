"""Generate a reviewable batch of story changes, then apply the reviewed batch."""
from __future__ import annotations

import re
import sqlite3
from contextlib import closing
from pathlib import Path

from ..db.database import SCHEMA_VERSION, StoryDB, open_db
from ..errors import StoryDBError
from ..extract.runner import TaskRunner
from ..llm import require_llm
from ..prompts import PromptRegistry
from ..types import BuildOptions
from . import organize, author_notes, continuity, data, memory, observe, read, records
from .beat_summary import _preview, _update, _checked_edits, explicit_references

NODE_TABLES = {definition["table"]: kind for kind, definition in records.NODE_TYPES.items()}
TABLES = sorted(set(NODE_TABLES).union(*records.RELATED.values()) - set(records.PROFILE_TABLES.values()))
quote = data._quote


FORESHADOW_EVENTS = "T2_8_foreshadow_beat"
TERMINAL = ("paid", "subverted")


_DIRECT_BEAT_DELETE = re.compile(
    r"\s*(?:请\s*)?删除\s*第\s*(?:[0-9]{1,8}|[一二两三四五六七八九零〇]{1,8}|"
    r"[一二两三四五六七八九]?十[一二三四五六七八九]?)\s*(?:个\s*)?拍"
    r"(?:\s*(?:及|和|以及)\s*(?:其)?相关(?:节点(?:与关联|和关联)?|关联))?\s*[。！!]?\s*"
)
BEAT = "T2_1_beat"
BEAT_ENTITY = "T2_2_beat_entity"
_ADD_OPENING = re.compile(r"(?:加上|加一个|添加|新增|补写|补上|插入)\s*(?:一[个段场拍]|新的)?\s*(?:故事)?开场")
KNOWLEDGE_ANCHOR = ("T2_6_knowledge", "since_beat_id")


def _insert_related(db, table, meta, values):
    clean = data._insert_values(meta, data._validate_values(meta, values, insert=True))
    columns = ", ".join(map(quote, clean))
    placeholders = ", ".join("?" for _ in clean)
    cursor = db.execute(f"INSERT INTO {quote(table)} ({columns}) VALUES ({placeholders})", tuple(clean.values()))
    pk = {"id": cursor.lastrowid} if meta["primaryKey"] == ["id"] else {
        name: clean[name] for name in meta["primaryKey"]
    }
    return data._fetch_row(db, meta, pk)


def _move_beat(db, before, rank):
    old = before["ordinal"]
    if rank == old:
        return
    spare = db.execute(f"SELECT max(ordinal) + 1 FROM {BEAT}").fetchone()[0]
    db.execute(f"UPDATE {BEAT} SET ordinal = ? WHERE id = ?", (max(spare, rank + 1), before["id"]))
    step = -1 if rank > old else 1
    direction = "ASC" if step == -1 else "DESC"
    rows = db.execute(
        f"SELECT id, ordinal FROM {BEAT} WHERE ordinal BETWEEN ? AND ? ORDER BY ordinal {direction}",
        (old + 1, rank) if step == -1 else (rank, old - 1),
    ).fetchall()
    for row in rows:
        db.execute(f"UPDATE {BEAT} SET ordinal = ? WHERE id = ?", (row["ordinal"] + step, row["id"]))


def _link_nodes(db, table, meta, values):
    clean = data._validate_values(meta, values, insert=True)
    pk = {field: clean[field] for field in meta["primaryKey"] if field in clean}
    if len(pk) == len(meta["primaryKey"]):
        before = data._fetch_row(db, meta, pk)
        if before is not None:
            updates = {field: value for field, value in clean.items() if field not in pk and before[field] != value}
            if updates:
                _update(db, table, pk, updates)
            return before, data._fetch_row(db, meta, pk)
    return {}, _insert_related(db, table, meta, clean)


def _check_section(db, table, episode, pk, values):
    if not table.startswith("T3_"):
        return
    if table not in {"T3_2_scene", "T3_3_scene_beat", "T3_4_shot"} or {"body_md", "word_count"} & values.keys():
        raise read.InvalidError("仅可整理本章场镜及关联，正文由编辑器保存")
    if pk and table == "T3_4_shot":
        row = db.execute("SELECT scene_id FROM T3_4_shot WHERE id=?", (pk["id"],)).fetchone()
        if not row:
            raise read.InvalidError("镜头不存在")
        pk = {"scene_id": row[0]}
    for fields in (pk or {}, values):
        scene = fields.get("id" if table == "T3_2_scene" else "scene_id")
        if (fields.get("episode_id", episode) != episode or
                (scene is not None and not db.execute(
                    "SELECT 1 FROM T3_2_scene WHERE id=? AND episode_id=?", (scene, episode)).fetchone())):
            raise read.InvalidError("不能修改其他章节的场镜")


def _execute(db: StoryDB, plan: dict, edits=None, selected=None, *, episode=None, refs=None) -> list[dict]:
    refs = {} if refs is None else refs
    inserted_ids: set[tuple[str, int]] = set()
    proposed_endings = {}
    deleted_knowledge_ids = set()
    changes = []
    metadata = {}
    for index, operation in enumerate(plan.get("operations", [])):
        key = f"operation:{index}"
        if selected is not None and key not in selected:
            continue
        table = operation["table"]
        if table not in TABLES:
            raise read.InvalidError(f"不支持写入表 {table}")
        if table not in metadata:
            metadata[table] = data.table_meta(db, table)
        meta = metadata[table]
        if episode is not None:
            _check_section(db, table, episode, operation.get("pk"), {})
        if operation["op"] == "delete":
            pk = records._parse_pk(meta, operation["pk"])
            before = data._fetch_row(db, meta, pk)
            if before is None:
                if table == KNOWLEDGE_ANCHOR[0] and pk["id"] in deleted_knowledge_ids:
                    continue
                raise read.InvalidError(f"第 {index + 1} 项删除找不到 {table} {pk}")
            impacts = records._plan(db, table, pk)
            actions, dependent, detached, protected = {}, [], [], []
            for item in impacts["blockers"]:
                relation = (item["table"], item["column"])
                if table == "T2_1_beat" and relation == KNOWLEDGE_ANCHOR:
                    deleted_knowledge_ids.update(row["id"] for row in db.execute(
                        "SELECT id FROM T2_6_knowledge WHERE since_beat_id = ?", (pk["id"],),
                    ))
                    actions[relation] = {"action": "delete"}
                    dependent.append(item)
                elif item["notNull"]:
                    protected.append(item)
                else:
                    actions[relation] = {"action": "null"}
                    detached.append(item)
            if protected:
                names = "、".join(f"{item['table']}.{item['column']}" for item in protected)
                raise read.InvalidError(f"第 {index + 1} 项删除 {table} {pk} 前请先明确删除或改绑 {names}")
            records._execute_delete(db, table, pk, impacts, actions)
            changes.append({
                **_preview(before, {}, "delete", NODE_TABLES.get(table, table), operation["reason"], key=key),
                "table": table, "impacts": {"cascade": impacts["cascade"], "dependent": dependent,
                                             "blockers": detached, "softRefs": impacts["softRefs"]},
            })
            continue
        raw = {**operation["values"], **(edits or {}).get(key, {})}
        values = {}
        for field, value in raw.items():
            column = data._col(meta, field) or {}
            foreign_key = column.get("foreignKey") or {}
            target = foreign_key.get("table")
            target_column = foreign_key.get("column") or "id"
            soft_reference = table == "T2_5_fact" and field == "reader_reveal_beat_id"
            if soft_reference:
                target = "T2_1_beat"
            if isinstance(value, dict) or (target and isinstance(value, str) and value.startswith("@")):
                name = value.get("ref") if isinstance(value, dict) else value[1:]
                ref = refs.get(name)
                if not ref or ref[0] != target:
                    raise read.InvalidError(f"{table}.{field} 引用了未知或类型不符的新增节点：{name}")
                value = ref[1]
            elif target and value is not None:
                if isinstance(value, str) and re.fullmatch(r"[+-]?[0-9]{1,19}", value.strip()):
                    value = int(value)
                if soft_reference and type(value) is int and value == -1:
                    values[field] = value
                    continue
                existing = type(value) is int and (target, value) not in inserted_ids and db.execute(
                    f"SELECT 1 FROM {quote(target)} WHERE {quote(target_column)} = ?", (value,),
                ).fetchone()
                if not existing:
                    raise read.InvalidError(
                        f"第 {index + 1} 项 {table}.{field} 引用了不存在的 {target}.{target_column}={value!r}。"
                        "请使用现有记录的 ID，或先新增节点再用 ref 引用。"
                    )
            values[field] = value

        if episode is not None:
            _check_section(db, table, episode, None, values)
        if table == BEAT and "ordinal" in values and (type(values["ordinal"]) is not int or not 1 <= values["ordinal"] < 2**62):
            raise read.InvalidError("拍序必须为正整数")
        before = {}
        action = operation["op"]
        inserted = action == "insert"
        if not inserted:
            pk = records._parse_pk(meta, operation["pk"])
            if set(values).intersection(meta["primaryKey"]):
                raise read.InvalidError("不能修改记录主键")
            before = data._fetch_row(db, meta, pk)
            if before is None:
                raise read.InvalidError(f"{table} 中没有待更新的记录 {pk}")
            if all(before.get(field) == value for field, value in values.items()):
                continue
            if table == BEAT and "ordinal" in values:
                _move_beat(db, before, values["ordinal"])
            _update(db, table, pk, values)
            after = data._fetch_row(db, meta, pk)
        elif table in NODE_TABLES:
            kind = NODE_TABLES[table]
            position = None
            if table == BEAT and "ordinal" in values:
                anchor = db.execute(f"SELECT id FROM {BEAT} WHERE ordinal = ?", (values["ordinal"],)).fetchone()
                if anchor:
                    position = {"beforeId": anchor["id"]}
            records._insert_position(db, kind, values, position)
            after = records._insert_node(db, kind, values)
            inserted_ids.add((table, after["id"]))
            ref = operation.get("ref")
            if ref:
                if ref in refs:
                    raise read.InvalidError(f"新增节点引用重复：{ref}")
                refs[ref] = (table, after["id"])
        else:
            if operation.get("ref"):
                raise read.InvalidError("只有新增节点可声明引用名")
            if table in (BEAT_ENTITY, "T3_3_scene_beat"):
                before, after = _link_nodes(db, table, meta, values)
                if before == after:
                    continue
                if before:
                    action = "update"
            if table == FORESHADOW_EVENTS and values.get("status") in TERMINAL:
                foreshadow = values.get("foreshadow_id")
                if foreshadow in proposed_endings:
                    if proposed_endings[foreshadow] == values:
                        continue
                    raise read.InvalidError(f"伏笔 {foreshadow} 的变更中只能提出一次回收或反转")
                proposed_endings[foreshadow] = dict(values)
                existing = db.execute(
                    f"SELECT * FROM {FORESHADOW_EVENTS} WHERE foreshadow_id = ? AND status IN (?, ?)",
                    (foreshadow, *TERMINAL),
                ).fetchall()
                if len(existing) > 1:
                    raise data.ConflictError(f"伏笔 {foreshadow} 已有多条收尾事件，请先处理冲突")
                if existing:
                    before = dict(existing[0])
                    if all(before.get(field) == value for field, value in values.items()):
                        continue
                    action = "update"
                    pk = {field: before[field] for field in meta["primaryKey"]}
                    where, params = data._pk_where(meta, pk)
                    db.execute(f"DELETE FROM {FORESHADOW_EVENTS} WHERE {where}", params)
                    values = {**before, **values}
            if table not in (BEAT_ENTITY, "T3_3_scene_beat"):
                after = _insert_related(db, table, meta, values)

        shown = set(values)
        if action == "update":
            shown = {field for field in shown if before.get(field) != after.get(field)}
        preview_raw = {
            field: f"@{value['ref']}" if isinstance(value, dict) else value
            for field, value in raw.items()
        }
        editable = [
            col["name"] for col in meta["columns"]
            if not col["readonly"] and col["name"] in shown
            and (inserted or not col["primaryKey"])
            and not (table == FORESHADOW_EVENTS and col["name"] in {"foreshadow_id", "status"})
        ]
        terminal_change = table == FORESHADOW_EVENTS and raw.get("status") in TERMINAL
        choices = {"status": list(TERMINAL)} if terminal_change and "status" in shown else {}
        editable.extend(choices)
        preview = _preview(
            {field: before[field] for field in sorted(shown) if field in before},
            {field: after[field] for field in sorted(shown) if field in after},
            action, NODE_TABLES.get(table, table), operation["reason"], key=key,
            editable=editable, raw=preview_raw,
            ref=f"@{operation['ref']}" if operation.get("ref") else None,
        )
        changes.append({**preview, "table": table, **({"choices": choices} if choices else {})})
    return changes


def _opening_position(plan, prompt, first_ordinal):
    """Default a single requested opening to the start of the existing story."""
    if not isinstance(plan, dict) or not _ADD_OPENING.search(prompt):
        return plan
    operations = plan.get("operations")
    if not isinstance(operations, list):
        return plan
    inserts = [item for item in operations
               if isinstance(item, dict) and item.get("op") == "insert" and item.get("table") == BEAT]
    if len(inserts) == 1 and isinstance(values := inserts[0].get("values"), dict) and "ordinal" not in values:
        values["ordinal"] = first_ordinal
    return plan


def _direct_delete_plan(db: StoryDB, prompt: str) -> dict | None:
    if not _DIRECT_BEAT_DELETE.fullmatch(prompt) or observe.job_skills():
        return None
    ordinals = memory.requested_ordinals(prompt)
    if len(ordinals) != 1:
        return None
    ordinal = next(iter(ordinals))
    row = db.execute("SELECT id FROM T2_1_beat WHERE ordinal=?", (ordinal,)).fetchone()
    if row is None:
        raise read.InvalidError(f"故事库中没有第 {ordinal} 拍")
    return {"operations": [{"op": "delete", "table": "T2_1_beat", "pk": {"id": row["id"]},
                             "reason": f"按要求删除第 {ordinal} 拍及其关联记录"}]}


def _normalize_prose(result, originals):
    if isinstance(result, dict):
        result.pop("type", None)
        if isinstance(result.get("suggestions"), list):
            for suggestion in result["suggestions"]:
                if isinstance(suggestion, dict) and type(number := suggestion.get("paragraph")) is int:
                    if number in originals:
                        suggestion.setdefault("original", originals[number])
                        if suggestion["original"] != originals[number]:
                            raise ValueError("建议对应原文不符，请核对段号并省略 original")
                    elif originals:
                        raise ValueError("建议段号不在当前章节内")
        if not result.get("reply"):
            result.pop("reply", None)
        if result.get("suggestions") == []:
            result.pop("suggestions")
    return result


class ReplyPrompts(PromptRegistry):
    """Keep the existing model routing key but never expose the write contract."""
    def get(self, task, version=None):
        return super().get("story.reply" if task == "story.generate" else task, version)


def analyze(job: dict, *, llm=None) -> dict:
    args = job["args"]
    prompt = args.get("prompt", "")
    if not isinstance(prompt, str) or len(prompt) > 120_000 or not (prompt.strip() or observe.job_skills()):
        raise read.InvalidError("请输入创作提示或选择技能")
    writing = args.get("writing")
    if writing is not None and (not isinstance(writing, dict)
                                or writing.get("purpose") not in ("assist", "organize")
                                or type(writing.get("episode")) is not int):
        raise read.InvalidError("无效的章节上下文")
    mode = args.get("mode", "auto")
    if mode not in ("auto", "reply"):
        raise read.InvalidError("无效的创作模式")
    path = Path(job["dbPath"]).resolve()
    observe.emit_phase("读取故事库", done=0, total=3)
    with open_db(path, readonly=True) as source, closing(sqlite3.connect(":memory:")) as snapshot:
        if source.schema_version() != SCHEMA_VERSION:
            raise read.SchemaOldError("请先升级故事库")
        source.connection.backup(snapshot)
        snapshot.row_factory = sqlite3.Row
        snapshot.execute("PRAGMA foreign_keys = ON")
        db = StoryDB(snapshot, path, readonly=False)
        revision = data.revision(db)
        context = memory.build(db, args)
        if writing and writing.get("purpose") == "assist":
            runner = TaskRunner(require_llm(llm), PromptRegistry(), BuildOptions())
            observe.emit_phase("分析章节与选区", done=1, total=3)
            writing = {k: v for k, v in writing.items() if k != "original"}
            current = writing.get("current")
            originals = {b["paragraph"]: b["md"] for b in current or []
                         if isinstance(b, dict) and type(b.get("paragraph")) is int and isinstance(b.get("md"), str)}
            if current == []:
                originals[1] = ""
            delta = writing.get("delta")
            if originals and isinstance(delta, dict) and isinstance(delta.get("changed"), list):
                # The current snapshot already supplies the exact text for each paragraph.
                changed = []
                for change in delta["changed"]:
                    after = change.get("after") if isinstance(change, dict) else None
                    if (isinstance(after, dict) and type(number := after.get("paragraph")) is int
                            and number in originals and originals[number] == after.get("md")):
                        change = {**change, "after": {"paragraph": number}}
                    changed.append(change)
                writing["delta"] = {**delta, "changed": changed}
            response = runner.run("story.prose", {
                "用户要求": prompt, "节点上下文": context, "章节": writing,
                "输出方式": "仅回答" if mode == "reply" else "自动",
            }, normalize=lambda raw: _normalize_prose(raw, originals))
            observe.emit_phase("整理创作建议", done=2, total=3)
            return {"reply": response.get("reply"), "suggestions": [] if mode == "reply" else response.get("suggestions", []), "memory": context}
        changes = []
        issues = []
        baseline = None

        def validate(plan):
            nonlocal baseline
            observe.emit_phase("校验变更", done=2, total=3)
            snapshot.execute("SAVEPOINT validation")
            try:
                operations = plan.get("operations", [])
                if mode == "reply" and (operations or not (plan.get("reply") or "").strip()):
                    raise ValueError("仅回答模式需要提供 reply，并省略 operations 或使用空数组")
                if operations and baseline is None:
                    baseline = continuity.rule_issues(db)
                changes[:] = _execute(db, {"operations": operations}, episode=writing["episode"] if writing else None)
                issues[:] = continuity.new_issues(db, baseline) if changes else []
            except (StoryDBError, sqlite3.Error, KeyError, ValueError, TypeError, OverflowError) as exc:
                raise ValueError(str(exc)) from exc
            finally:
                snapshot.execute("ROLLBACK TO validation")
                snapshot.execute("RELEASE validation")

        direct_plan = _direct_delete_plan(db, prompt) if mode == "auto" else None
        if writing and mode == "auto":
            observe.emit_phase("匹配改动段落与关联节点", done=1, total=6)
            targets = {}
            payload = organize.payload(db, args, context, TABLES, NODE_TABLES, targets=targets)
            observe.emit_phase("分析入库内容", done=2, total=6)
            runner = TaskRunner(require_llm(llm), organize.OrganizePrompts(), BuildOptions())
            plan = runner.run("story.generate", payload,
                              normalize=lambda raw: organize.expand(raw, payload["现有记录"],
                                                                    next_scene=payload["新增场起始序号"], targets=targets),
                              validate=validate,
                              compact_payload=lambda: {**payload, "现有记录": {
                                  table: rows[:8] for table, rows in payload["现有记录"].items()
                              }})
        elif direct_plan is not None:
            plan = direct_plan
            try:
                validate(plan)
            except ValueError as exc:
                raise read.InvalidError(str(exc)) from exc
        else:
            node_refs, note_refs = author_notes.split_references(args.get("references"))
            references = [projected for item in explicit_references(db, node_refs)
                          if (projected := memory.context_row(item["type"], item, context, args, display_label=True))]
            selected: dict[str, set[int]] = {}
            for item in references:
                selected.setdefault(data.NODE_TYPES[item["type"]]["table"], set()).add(item["id"])
            if ordinals := sorted(memory.requested_ordinals(prompt))[:80]:
                places = ", ".join("?" for _ in ordinals)
                beat_ids = {row["id"] for row in db.execute(
                    f"SELECT id FROM T2_1_beat WHERE ordinal IN ({places})", tuple(ordinals),
                )}
                selected.setdefault("T2_1_beat", set()).update(beat_ids)
            catalog = {}
            tables = {}
            for table in (TABLES if mode != "reply" else ()):
                meta = data.table_meta(db, table)
                tables[table] = organize.spec(meta)
                projection = ", ".join(
                    f"substr({quote(column['name'])}, 1, 600) AS {quote(column['name'])}"
                    if column["type"] == "TEXT" else quote(column["name"]) for column in meta["columns"] if column["name"] != "body_md"
                )
                kind = NODE_TABLES.get(table)
                if kind:
                    label = quote(records.NODE_TYPES[kind]["labelField"])
                    query = f"SELECT {projection} FROM {quote(table)} ORDER BY instr(?, {label}) > 0 DESC, id DESC LIMIT 12"
                    rows = {row["id"]: dict(row) for row in db.execute(query, (prompt,))}
                    if ids := selected.get(table):
                        places = ", ".join("?" for _ in ids)
                        rows.update((row["id"], dict(row)) for row in db.execute(
                            f"SELECT {projection} FROM {quote(table)} WHERE id IN ({places})", tuple(sorted(ids)),
                        ))
                    catalog[table] = [projected for row in rows.values()
                                      if (projected := memory.context_row(kind, row, context, args))]
                elif context["scope"]["view"] != "objective":
                    # Related rows can contain reveals or future events.
                    catalog[table] = []
                else:
                    order = ", ".join(f"{quote(name)} DESC" for name in meta["primaryKey"])
                    rows = [dict(row) for row in db.execute(f"SELECT {projection} FROM {quote(table)} ORDER BY {order} LIMIT 8")]
                    beat_ids = sorted(selected.get(BEAT, set()))
                    if table == BEAT_ENTITY and beat_ids:
                        marks = ", ".join("?" for _ in beat_ids)
                        targeted = db.execute(f"SELECT {projection} FROM {BEAT_ENTITY} WHERE beat_id IN ({marks}) "
                                              "ORDER BY beat_id, entity_id", beat_ids)
                        rows = list({(row["beat_id"], row["entity_id"]): dict(row) for row in [*targeted, *rows]}.values())
                    catalog[table] = memory.related_rows(meta, rows, args)

            foreshadow_ids = [row["id"] for row in catalog.get("T2_4_foreshadow", [])]
            if foreshadow_ids and context["scope"]["view"] == "objective":
                places = ", ".join("?" for _ in foreshadow_ids)
                rows = [dict(row) for row in db.execute(
                    f"SELECT * FROM {FORESHADOW_EVENTS} WHERE foreshadow_id IN ({places})"
                    " ORDER BY foreshadow_id, beat_id",
                    foreshadow_ids,
                )]
                catalog[FORESHADOW_EVENTS] = memory.related_rows(data.table_meta(db, FORESHADOW_EVENTS), rows, args)

            observe.emit_phase("生成故事内容", done=1, total=3)
            runner = TaskRunner(require_llm(llm), ReplyPrompts() if mode == "reply" else PromptRegistry(), BuildOptions())
            payload = {
                **({"章节增量及引用": writing} if writing else {}),
                "用户要求": prompt, "输出方式": "仅回答" if mode == "reply" else "自动",
                "显式引用": references, "引用的作者批注": author_notes.references(db, note_refs, context, args),
                "本次故事记忆": context,
                **({"表结构": tables, "字段标记": "!必填，#整数，=后为可选值", "现有记录": {
                    table: [{k: v for k, v in row.items() if v not in (None, "") and k not in ("created_at", "updated_at")}
                            for row in rows] for table, rows in catalog.items()
                }} if mode != "reply" else {}),
            }

            def compact_payload():
                return {**payload, "现有记录": {
                    table: [row for position, row in enumerate(rows)
                            if position < 8 or row.get("id") in selected.get(table, set())]
                    for table, rows in payload["现有记录"].items()
                }}

            first_ordinal = db.execute(f"SELECT min(ordinal) FROM {BEAT}").fetchone()[0] or 1
            plan = runner.run("story.generate", payload, validate=validate, compact_payload=compact_payload if mode != "reply" else None,
                              normalize=lambda result: _opening_position(result, prompt, first_ordinal))
        observe.emit_phase("等待审阅" if changes else "已完成", done=3, total=3)
    return {"path": str(path), "revision": revision, "plan": plan, "changes": changes, "memory": context, "issues": issues, "reply": plan.get("reply")}


def apply(db_path, job, *, connections, jobs, edits=None, selected=None) -> dict:
    path = Path(db_path).resolve()
    if getattr(job, "args", {}).get("writing"):
        raise read.InvalidError("请在正文页确认整理入库")
    result = job.result or {}
    if job.kind != "story_generate" or job.state != "succeeded" or result.get("path") != str(path):
        raise read.InvalidError("该生成结果不属于当前故事库")
    if not (result.get("plan") or {}).get("operations"):
        raise read.InvalidError("此结果没有可写入的变更")
    edits = _checked_edits(result, edits)
    if selected is not None:
        changes = {change["key"]: change for change in result["changes"]}
        if not isinstance(selected, list) or not selected or any(
            not isinstance(key, str) or key not in changes for key in selected
        ):
            raise read.InvalidError("请选择预览中的变更")
        selected = set(selected)
        if any(change["action"] == "delete" and key not in selected for key, change in changes.items()):
            raise read.InvalidError("删除方案按预览整体确认")

    try:
        with jobs.write_guard(str(path), owner="story-generate"), data._open_write(path) as db, db.transaction():
            if data.revision(db) != result["revision"]:
                raise records.StaleError("故事库已修改，请重新生成预览")
            changes = _execute(db, result["plan"], edits, selected)
    except sqlite3.IntegrityError as exc:
        raise records._integrity_error(exc, kind="story") from exc
    except sqlite3.OperationalError as exc:
        if getattr(exc, "sqlite_errorcode", 0) & 0xFF == sqlite3.SQLITE_READONLY:
            raise data.ReadOnlyError("故事库无法写入。请确认文件和所在文件夹有写权限，再重试确认写入。",
                                     details={"dbPath": str(path)}) from exc
        raise
    connections.invalidate(path)
    return {"applied": len(changes)}
