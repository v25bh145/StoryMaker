"""Shared story context for preview and model calls."""
from __future__ import annotations

import math
import re

from . import data, read, records


_ORDINAL = re.compile(r"第\s*([0-9一二两三四五六七八九十百千零〇]{1,8})\s*(?:个\s*)?拍")
_NODE_KEY = re.compile(r"([a-z_]+):([0-9]{1,18})")
_KIND_BY_TABLE = {definition["table"]: kind for kind, definition in data.NODE_TYPES.items()}
_BODY_KINDS = ("beat", "shot", "scene", "episode", "manuscript")
_BODY_JOIN = "\n\n"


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
    if not isinstance(edits, dict):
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


def draft_context(draft):
    return {"episode": draft["episode"], "title": draft.get("title"),
            "current": [{"paragraph": i, "md": b["md"], "owner": b["owner"]}
                        for i, b in enumerate(draft["blocks"], 1)]}


def chapter_keys(db, writing):
    """Walk from the chapter to its scenes and beats, never through a shared entity into other chapters."""
    from .graph import graph_payload

    graph = graph_payload(db)
    episode = f"episode:{writing['episode']}"
    edges = [e for e in graph["edges"] if not e.get("flags", {}).get("missing")]
    scenes = {e["source"] for e in edges if e["type"] == "scene_episode" and e["target"] == episode}
    beats = {e["target"] for e in edges if e["type"] == "scene_beat" and e["source"] in scenes}
    local = scenes | beats | {episode}
    selected = local.copy()
    for edge in edges:
        if edge["type"] in ("beat_edge", "scene_beat"):
            continue
        if edge["source"] in local or edge["target"] in local:
            selected.update((edge["source"], edge["target"]))
    for link in writing.get("references", []):
        if isinstance(link, dict) and isinstance(link.get("key"), str):
            selected.add(link["key"])
    text = "\n".join(b["md"] for b in writing.get("current", writing.get("blocks", [])))
    selected.update(n["id"] for n in graph["nodes"] if n["type"] == "entity" and n["label"] and n["label"] in text)
    # Also resolve the endpoints of local knowledge, aliases and relationships.
    for edge in edges:
        source, target = edge["source"], edge["target"]
        if edge["type"] in ("knowledge_fact", "knowledge_entity") and source in selected:
            selected.add(target)
    # Do not pull in every fact from every chapter about a recurring character.
    participants = selected.copy()
    for edge in edges:
        source, target = edge["source"], edge["target"]
        if edge["type"] == "fact_entity" and source in participants:
            selected.add(target)
        if edge["type"] in ("entity_relation", "entity_alias") and (
            source in participants or target in participants
        ):
            selected.update((source, target))
    return [n["id"] for n in graph["nodes"] if n["id"] in selected]


def _attach_bodies(db, entries, selected, excluded):
    """Attach prose once, narrowing each selected parent to its selected descendants."""
    available = {k for k, v in entries.items() if v["type"] in _BODY_KINDS}
    # Implicit recent beats must not expand an explicit chapter/scene selection.
    keys = available.intersection(selected) or available
    if not keys:
        return
    beats = {}
    for scene, beat in db.execute("SELECT scene_id,beat_id FROM T3_3_scene_beat ORDER BY beat_id"):
        key = f"beat:{beat}"
        if key in keys:
            beats.setdefault(scene, []).append(key)

    units, narrowed = [], set()
    for book, episode, scene, shot in db.execute("""
        SELECT e.manuscript_id,e.id,s.id,t.id FROM T3_1_episode e
        LEFT JOIN T3_2_scene s ON s.episode_id=e.id LEFT JOIN T3_4_shot t ON t.scene_id=s.id
        ORDER BY e.manuscript_id,e.no,s.ordinal,t.ordinal"""):
        # Even an empty selected chapter must narrow its manuscript.
        parents = [f"manuscript:{book}", f"episode:{episode}"]
        if parents[1] in keys:
            narrowed.add(parents[0])
        if scene is None:
            continue
        owners = [f"scene:{scene}"]
        if shot is not None:
            owners.append(f"shot:{shot}")
        linked = beats.get(scene, [])
        if linked or not keys.isdisjoint(owners):
            narrowed.update(parents)
        if not keys.isdisjoint(owners):
            narrowed.update(linked)
        if shot is not None and owners[-1] in keys:
            narrowed.add(owners[0])
        # Multiple beats can share a scene. They are peers, not ancestors of each other.
        if linked or not keys.isdisjoint(parents + owners):
            units.append((parents + owners, linked))

    parts = {}
    for path, linked in units:
        order = [*reversed(path[2:]), *linked, *reversed(path[:2])]
        key = next((k for k in order if k in keys and k not in narrowed), None)
        if not key:
            continue
        start = path.index(key) if key in path else 2
        if excluded.intersection(path[start:]):
            continue
        kind, identity = path[-1].split(":")
        row = records._row_by_id(db, data.NODE_TYPES[kind]["table"], int(identity))
        body = row["body_md"]
        if body and body.strip():
            parts.setdefault(key, []).append(body)
    for key, texts in parts.items():
        entries[key]["details"]["body_md"] = _BODY_JOIN.join(texts)


def build(db, args: dict, *, preview=False) -> dict:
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
    bodies = options.get("bodies", False)
    if type(bodies) is not bool:
        raise read.InvalidError("上下文选项无效")
    pins, exclude = options.get("pins", []), options.get("exclude", [])
    for keys in (pins, exclude):
        if not isinstance(keys, list) or any(not isinstance(key, str) or len(key) > 64 for key in keys):
            raise read.InvalidError("上下文条目列表无效")
    writing = args.get("writing") or {}
    chapter = isinstance(writing, dict) and type(writing.get("episode")) is int
    if chapter and "pins" not in options:
        pins = chapter_keys(db, writing)
    exclude = set(exclude)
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
        details = {name: value
                   for name, value in row.items()
                   if value is not None and name not in ("created_at", "updated_at", "body_md")}
        entries.setdefault(identity, {
            "key": identity, "type": kind, "id": row["id"], "label": label, "reason": reason,
            "details": details,
        })

    anchored = bool(anchor or scene or position_mode == "end")
    local_only = chapter and not anchored and view == "objective"
    for row in db.execute("SELECT * FROM T2_1_beat WHERE ordinal<=? ORDER BY ordinal DESC LIMIT ?",
                          (through, -1 if anchored else 0 if local_only else 8)):
        add("beat", row, "当前叙事位置之前的拍" if row["id"] != beat_id else "当前拍")
    for row in db.execute("""
        SELECT e.* FROM T1_2_entity e WHERE e.id IN (?, ?)
           OR EXISTS (
             SELECT 1 FROM T2_2_beat_entity p JOIN T2_1_beat b ON b.id=p.beat_id
             WHERE p.entity_id=e.id AND b.ordinal BETWEEN ? AND ?
           ) ORDER BY (e.id=? OR e.id=?) DESC, e.id LIMIT 18
    """, (pov, location, through - 7, through, pov, location)):
        if not local_only:
            add("entity", row, "当前视角、场所或近期出场")

    if scene:
        add("scene", scene, "当前场景")

    visible_facts = set()
    selected_ids = []
    references = args.get("references") or []
    if not isinstance(references, list):
        raise read.InvalidError("故事节点引用无效")
    for item in references:
        if isinstance(item, dict) and isinstance(item.get("type"), str) and type(item.get("id")) is int:
            selected_ids.append(f"{item['type']}:{item['id']}")
    selected_ids.extend(pins)
    selected = set(selected_ids)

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
        if (not local_only and len(visible_facts) <= 24) or f"fact:{row['id']}" in selected:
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
        if not local_only:
            add("foreshadow", row, "已埋设且在当前拍尚未收尾")
    for key in dict.fromkeys(selected_ids):
        if key in entries:
            entries[key]["reason"] = "作者选择的节点"
            continue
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
    if bodies and view == "objective":
        _attach_bodies(db, entries, selected, exclude)
    ordered = {**{key: entries[key] for key in selected_ids if key in entries}, **entries}
    return {**({"defaultPins": pins} if preview and chapter and "pins" not in options else {}),
            "scope": {"beatId": beat_id, "sceneId": scene_id, "ordinal": through, "view": view, "povId": pov}, "entries": list(ordered.values())}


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
