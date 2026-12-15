"""Shared story context for preview and model calls."""
from __future__ import annotations

import math
import re

from . import data, read, records


_ORDINAL = re.compile(r"第\s*([0-9一二两三四五六七八九十百千零〇]{1,8})\s*(?:个\s*)?拍")
_NODE_KEY = re.compile(r"([a-z_]+):([0-9]{1,18})")
_KIND_BY_TABLE = {definition["table"]: kind for kind, definition in data.NODE_TYPES.items()}


def requested_ordinals(prompt: str) -> set[int]:
    numbers = set()
    digits = dict(zip("零一二三四五六七八九", range(10))) | {"〇": 0, "两": 2}
    units = {"十": 10, "百": 100, "千": 1000}
    for label in _ORDINAL.findall(prompt):
        if label.isascii():
            numbers.add(int(label))
        elif all(char in digits for char in label):
            numbers.add(int("".join(str(digits[char]) for char in label)))
        elif all(char in units or char in digits for char in label):
            total, digit = 0, None
            for char in label:
                if char in units:
                    total += (digit if digit is not None else 1) * units[char]
                    digit = None
                else:
                    digit = digits[char]
            numbers.add(total + (digit or 0))
    return numbers


def _infer_position(db, args):
    references = args.get("references")
    if isinstance(references, list):
        for kind in ("beat", "scene"):
            ids = {item["id"] for item in references if isinstance(item, dict)
                   and item.get("type") == kind and type(item.get("id")) is int and item["id"] > 0}
            if len(ids) == 1:
                identity = next(iter(ids))
                if records._row_by_id(db, data.NODE_TYPES[kind]["table"], identity):
                    return (identity, None) if kind == "beat" else (None, identity)
    prompt = args.get("prompt") or args.get("summary")
    if isinstance(prompt, str):
        ordinals = requested_ordinals(prompt)
        if len(ordinals) == 1:
            row = db.execute("SELECT id FROM T2_1_beat WHERE ordinal=?", (next(iter(ordinals)),)).fetchone()
            if row:
                return row["id"], None
    return None, None


def _context_edits(db, edits):
    if not isinstance(edits, dict) or len(edits) > 200:
        raise read.InvalidError("上下文字段修改无效")
    tables = {}
    result = {}
    for key, fields in edits.items():
        match = _NODE_KEY.fullmatch(key) if isinstance(key, str) else None
        if not match or match[1] not in data.NODE_TYPES or not isinstance(fields, dict) or any(
            type(value) not in (str, int, float, type(None))
            or (isinstance(value, float) and not math.isfinite(value))
            for value in fields.values()
        ):
            raise read.InvalidError("上下文字段修改无效")
        kind = match[1]
        if kind not in tables:
            tables[kind] = data.table_meta(db, data.NODE_TYPES[kind]["table"])
        result[key] = data._validate_values(tables[kind], fields, insert=False)
    return result


def build(db, args: dict) -> dict:
    options = args.get("memory") or {}
    if not isinstance(options, dict):
        raise read.InvalidError("上下文选项必须是对象")
    position_mode = options.get("positionMode", "auto")
    if position_mode not in ("auto", "end"):
        raise read.InvalidError("叙事位置无效")
    position = args.get("position") or {}
    if not isinstance(position, dict):
        raise read.InvalidError("插入位置无效")
    before = position.get("beforeId")
    beat_id = args.get("beat_id") or before or position.get("afterId")
    scene_id = None
    if not beat_id and position_mode != "end":
        beat_id = options.get("beatId")
        scene_id = options.get("sceneId") or args.get("sceneLink")
        if not beat_id and not scene_id:
            beat_id, scene_id = _infer_position(db, args)
    for identity in (beat_id, scene_id):
        if identity is not None and (type(identity) is not int or identity <= 0):
            raise read.InvalidError("请选择有效的叙事位置")
    scene = records._row_by_id(db, "T3_2_scene", scene_id) if scene_id else None
    if scene_id and not scene:
        raise read.InvalidError("所选上下文场景已不存在")
    if not beat_id and scene:
        found = db.execute(
            """SELECT b.id FROM T2_1_beat b JOIN T3_3_scene_beat sb ON sb.beat_id=b.id
               JOIN T3_2_scene s ON s.id=sb.scene_id JOIN T3_1_episode e ON e.id=s.episode_id
               JOIN T3_2_scene target ON target.id=? JOIN T3_1_episode te ON te.id=target.episode_id
               WHERE e.manuscript_id=te.manuscript_id AND (e.no<te.no OR (e.no=te.no AND s.ordinal<=target.ordinal))
               ORDER BY e.no DESC,s.ordinal DESC,b.ordinal DESC LIMIT 1""", (scene_id,),
        ).fetchone()
        beat_id = found["id"] if found else None
    anchor = records._row_by_id(db, "T2_1_beat", beat_id) if beat_id else None
    if beat_id and not anchor:
        raise read.InvalidError("所选上下文拍已不存在")
    if anchor:
        through = anchor["ordinal"] - (1 if before and anchor["id"] == before else 0)
    elif scene:
        through = 0
    else:
        through = db.execute("SELECT COALESCE(MAX(ordinal),0) FROM T2_1_beat").fetchone()[0]
    pov = options.get("povId") or (args.get("fields") or {}).get("pov_entity_id") or (scene or {}).get("pov_entity_id") or (anchor or {}).get("pov_entity_id")
    location = (scene or {}).get("location_entity_id") or (anchor or {}).get("location_entity_id")
    view = options.get("view", "auto")
    if view not in ("auto", "objective", "reader", "character"):
        raise read.InvalidError("上下文视角无效")
    if view == "auto":
        view = "character" if pov else ("reader" if anchor or scene else "objective")
    if view == "character" and (type(pov) is not int or not records._row_by_id(db, "T1_2_entity", pov)):
        raise read.InvalidError("请选择角色视角")
    pins, exclude = options.get("pins", []), options.get("exclude", [])
    for keys in (pins, exclude):
        if not isinstance(keys, list) or len(keys) > 200 or any(not isinstance(key, str) or len(key) > 64 for key in keys):
            raise read.InvalidError("上下文条目列表无效")
    edits = _context_edits(db, options.get("edits", {}))
    entries = {}

    # Full-book fields (including titles and summaries) have no disclosure
    # timestamp. Only project anchored identifiers and visible statements.
    safe_fields = {
        "beat": ("id", "ordinal"),
        "entity": ("id", "kind", "name"),
        "scene": ("id", "ordinal"),
        "fact": ("id", "kind", "statement"),
    }

    def add(kind, row, reason):
        row = dict(row)
        identity = f"{kind}:{row['id']}"
        if identity in exclude:
            return
        changes = edits.get(identity, {})
        if view != "objective" and kind == "beat" and row["ordinal"] > through:
            return
        row.update(changes)
        if view != "objective":
            if kind not in safe_fields:
                return
            if kind == "beat" and args.get("beat_id") == row["id"] and options.get("view", "auto") == "auto":
                # The active editor supplies these fields explicitly. Never reveal other stored prose.
                before = args.get("beforeFields")
                supplied = [k for k, v in before.items() if row.get(k) == v] if isinstance(before, dict) else []
                row = {name: row.get(name) for name in (*safe_fields[kind], *supplied)}
            else:
                row = {name: row.get(name) for name in safe_fields[kind]}
            # Pins must never manufacture visibility of an unknown character or scene.
            if reason == "作者选择的节点" and kind in ("entity", "scene") and identity not in entries:
                return
        label = records._label(kind, row)
        entries.setdefault(identity, {
            "key": identity, "type": kind, "id": row["id"], "label": label, "reason": reason,
            "details": {name: value[:450] if isinstance(value, str) and name not in changes else value for name, value in row.items()
                        if value is not None and name not in ("created_at", "updated_at", "body_md")},
        })

    for row in db.execute("SELECT * FROM T2_1_beat WHERE ordinal<=? ORDER BY ordinal DESC LIMIT 8", (through,)):
        add("beat", row, "当前叙事位置之前的拍" if row["id"] != beat_id else "当前拍")
    for row in db.execute("""
        SELECT e.* FROM T1_2_entity e WHERE e.id IN (?, ?)
           OR EXISTS (
             SELECT 1 FROM T2_2_beat_entity p JOIN T2_1_beat b ON b.id=p.beat_id
             WHERE p.entity_id=e.id AND b.ordinal BETWEEN ? AND ?
           ) ORDER BY (e.id=? OR e.id=?) DESC, e.id LIMIT 18
    """, (pov, location, through - 7, through, pov, location)):
        add("entity", row, "当前视角、场所或近期出场")

    if scene:
        add("scene", scene, "当前场景")

    visible_facts = set()
    selected_ids = []
    references = args.get("references") or []
    if not isinstance(references, list) or len(references) > 100:
        raise read.InvalidError("最多引用 100 个故事节点")
    for item in references:
        if isinstance(item, dict) and isinstance(item.get("type"), str) and type(item.get("id")) is int:
            selected_ids.append(f"{item['type']}:{item['id']}")
    selected_ids.extend(pins)
    selected_facts = [int(key.split(":")[1]) for key in selected_ids if key.startswith("fact:") and key.split(":")[1].isascii()
                      and key.split(":")[1].isdigit() and len(key.split(":")[1]) <= 18]

    for row in db.execute("""
        WITH latest AS (
          SELECT k.*, ROW_NUMBER() OVER (PARTITION BY k.fact_id ORDER BY b.ordinal DESC,k.id DESC) AS rank
          FROM T2_6_knowledge k JOIN T2_1_beat b ON b.id=k.since_beat_id
          WHERE k.entity_id=? AND b.ordinal<=?
        )
        SELECT f.*, b.ordinal AS reveal_ordinal, k.id AS knowledge_id, k.state AS knowledge_state
          FROM T2_5_fact f LEFT JOIN T2_1_beat b ON b.id=f.reader_reveal_beat_id
          LEFT JOIN latest k ON k.fact_id=f.id AND k.rank=1
         WHERE ?='objective' OR (?='reader' AND b.ordinal<=?) OR (?='character' AND k.state='knows')
         ORDER BY f.importance DESC, f.id
    """, (pov, through, view, view, through, view)):
        visible_facts.add(row["id"])
        if len(visible_facts) <= 24 or row["id"] in selected_facts:
            reason = {"objective": "客观事实", "reader": "读者已在此拍或之前得知", "character": "视角角色此时已知"}[view]
            add("fact", row, reason)
    for row in db.execute("""
        SELECT f.* FROM T2_4_foreshadow f WHERE EXISTS (
          SELECT 1 FROM T2_8_foreshadow_beat x JOIN T2_1_beat b ON b.id=x.beat_id
          WHERE x.foreshadow_id=f.id AND x.status='planted' AND b.ordinal<=?
        ) AND NOT EXISTS (
          SELECT 1 FROM T2_8_foreshadow_beat x JOIN T2_1_beat b ON b.id=x.beat_id
          WHERE x.foreshadow_id=f.id AND x.status IN ('paid','subverted') AND b.ordinal<=?
        ) ORDER BY f.importance DESC, f.id LIMIT 18
    """, (through, through)):
        add("foreshadow", row, "已埋设且在当前拍尚未收尾")
    for key in selected_ids:
        kind, _, identity = key.partition(":")
        if kind not in data.NODE_TYPES or not identity.isascii() or not identity.isdigit() or len(identity) > 18:
            continue
        record_id = int(identity)
        if kind == "fact" and record_id not in visible_facts:
            continue
        if kind in ("knowledge", "foreshadow") and view != "objective" and key not in entries:
            continue
        row = records._row_by_id(db, data.NODE_TYPES[kind]["table"], record_id)
        if row:
            add(kind, row, "作者选择的节点")
            if key in entries:
                entries[key]["reason"] = "作者选择的节点"
    ordered = {**{key: entries[key] for key in selected_ids if key in entries}, **entries}
    return {"scope": {"beatId": beat_id, "sceneId": scene_id, "ordinal": through, "view": view, "povId": pov}, "entries": list(ordered.values())}


def allows_context(kind: str, row: dict, memory: dict, args: dict) -> bool:
    excluded = (args.get("memory") or {}).get("exclude", [])
    if f"{kind}:{row['id']}" in excluded:
        return False
    if memory["scope"]["view"] == "objective":
        return True
    return any(entry["type"] == kind and entry["id"] == row["id"] for entry in memory["entries"])


def context_row(kind, row, result, args, *, display_label=False):
    row = {key: value for key, value in row.items() if key != "body_md"}
    if not allows_context(kind, row, result, args):
        return None
    key = f"{kind}:{row['id']}"
    if result["scope"]["view"] != "objective":
        entry = next(entry for entry in result["entries"] if entry["key"] == key)
        if display_label and "type" in row:
            return {"id": row["id"], "type": kind, "label": entry["label"]}
        projected = dict(entry["details"])
        if display_label:
            projected["label"] = entry["label"]
        return projected
    edits = (args.get("memory") or {}).get("edits", {}).get(key)
    if not edits:
        return row
    entry = next((entry for entry in result["entries"] if entry["key"] == key), None)
    if not entry:
        return row
    projected = {**row, **{name: entry["details"].get(name) for name in edits if name in row}}
    if display_label:
        projected["label"] = entry["label"]
    return projected


def related_rows(meta, rows, args):
    excluded = set((args.get("memory") or {}).get("exclude", []))
    if not excluded:
        return rows
    references = [
        (column["name"], _KIND_BY_TABLE[target])
        for column in meta["columns"]
        if (target := column.get("foreignKey", {}).get("table")) in _KIND_BY_TABLE
    ]
    return [row for row in rows if all(f"{kind}:{row.get(name)}" not in excluded for name, kind in references)]
