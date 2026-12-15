"""图谱、搜索、故事库探测与概览统计（serve v2 只读层）。"""
from __future__ import annotations

import os
import sqlite3
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

from ..db.database import SCHEMA_VERSION, sqlite_file_uri
from . import data as data_module
from . import read as read_module
from .records import _label as record_label

# Graph attributes exposed as filter values, keyed by node type.
NODE_DEFS: dict[str, dict[str, Any]] = {
    "entity": {"attrs": ("kind", "importance", "original")},
    "beat": {"attrs": ("ordinal", "emotion", "tension", "timeline_id", "location_entity_id", "pov_entity_id", "function_tag", "value_from", "value_to")},
    "relation": {"attrs": ("kind", "directed", "strength")},
    "alias": {"attrs": ("type", "from_entity_id", "target_entity_id")},
    "fact": {"attrs": ("kind", "truth", "importance")},
    "knowledge": {"attrs": ("state",)},
    "timeline": {"attrs": ("kind",)},
    "plotline": {"attrs": ("kind",)},
    "theme": {"attrs": ()},
    "state_change": {"attrs": ("field", "old_value", "new_value")},
    "world_rule": {"attrs": ("kind",)},
    "foreshadow": {"attrs": ("kind", "importance")},
    "shot": {"attrs": ("ordinal", "shot_size", "start_ms", "end_ms", "camera_mov", "camera_angle")},
    "scene": {"attrs": ("ordinal", "slugline", "int_ext", "time_of_day")},
    "episode": {"attrs": ("no", "title")},
    "manuscript": {"attrs": ("title", "form")},
}

ALL_TYPES = tuple(NODE_DEFS)
ALL_EDGE_TYPES = (
    "entity_relation", "relation_beat", "entity_alias", "alias_beat", "beat_edge",
    "beat_entity", "state_change", "fact_entity", "fact_reveal", "knowledge_fact",
    "knowledge_entity", "knowledge_beat", "foreshadow_beat", "beat_plotline",
    "shot_scene", "scene_beat", "scene_episode", "episode_manuscript", "beat_timeline",
    "beat_location", "beat_pov", "scene_location", "scene_pov", "faction_leader",
    "faction_territory", "location_parent", "manuscript_parent", "state_change_entity", "state_change_beat",
)


def _split(value: Any, allowed: Iterable[str], *, name: str) -> list[str]:
    if value in (None, ""):
        return list(allowed)
    parts = [part.strip() for part in str(value).split(",") if part.strip()]
    unknown = [part for part in parts if part not in allowed]
    if unknown:
        raise read_module.InvalidError(f"{name} 含有未知值", details={name: unknown})
    return parts


def _node_id(kind: str, row_id: Any) -> str:
    return f"{kind}:{row_id}"


def _attrs(kind: str, row: dict[str, Any]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for name in NODE_DEFS[kind]["attrs"]:
        if name in row:
            result[name] = row[name]
    return result


def _table_exists(db, name: str) -> bool:
    return db.execute(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1",
        (name,),
    ).fetchone() is not None


def _load_nodes(db, types: list[str]) -> tuple[list[dict[str, Any]], dict[str, set[str]]]:
    nodes: list[dict[str, Any]] = []
    ids: dict[str, set[str]] = {kind: set() for kind in types}
    shot_counts = _scene_shot_counts(db) if "scene" in types else {}
    for kind in types:
        table = data_module.NODE_TYPES[kind]["table"]
        if not _table_exists(db, table):
            continue
        rows = db.execute(f"SELECT * FROM {data_module._quote(table)}").fetchall()
        for raw in rows:
            row = dict(raw)
            node_id = _node_id(kind, row["id"])
            ids[kind].add(node_id)
            nodes.append(
                {
                    "id": node_id,
                    "type": kind,
                    "label": _node_label(kind, row, shot_counts),
                    "attrs": _attrs(kind, row),
                }
            )
    return nodes, ids


def _edge(
    edge_type: str,
    source: str,
    target: str,
    *,
    directed: bool,
    label: str | None = None,
    attrs: dict[str, Any] | None = None,
    missing: bool = False,
    suffix: str = "",
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "id": f"{edge_type}:{source}:{target}:{suffix}" if suffix else f"{edge_type}:{source}:{target}",
        "type": edge_type,
        "source": source,
        "target": target,
        "directed": directed,
        "attrs": attrs or {},
    }
    if label:
        payload["label"] = label
    if missing:
        payload["flags"] = {"missing": True}
    return payload


def graph_payload(db, types: Any = None, edge_types: Any = None) -> dict[str, Any]:
    selected = _split(types, ALL_TYPES, name="types")
    selected_edges = set(_split(edge_types, ALL_EDGE_TYPES, name="edgeTypes"))
    nodes, ids = _load_nodes(db, selected)

    edges: list[dict[str, Any]] = []
    counts: dict[str, int] = {kind: len(ids[kind]) for kind in selected}
    edge_counts: dict[str, int] = {name: 0 for name in selected_edges}

    def add(edge_type: str, source: str, target: str, **kwargs: Any) -> None:
        if edge_type not in selected_edges:
            return
        source_type = source.split(":", 1)[0]
        target_type = target.split(":", 1)[0]
        if source_type not in selected or target_type not in selected:
            return
        source_ok = source in ids[source_type]
        target_ok = target in ids[target_type]
        if not source_ok or not target_ok:
            kwargs["missing"] = True
        edges.append(_edge(edge_type, source, target, **kwargs))
        edge_counts[edge_type] += 1

    if "entity" in selected and "relation" in selected:
        rows = db.execute("SELECT * FROM T1_7_relation").fetchall()
        for raw in rows:
            row = dict(raw)
            if row.get("from_entity_id") is not None:
                add(
                    "entity_relation",
                    _node_id("entity", row["from_entity_id"]),
                    _node_id("relation", row["id"]),
                    directed=bool(row.get("directed")),
                    label=row.get("kind"),
                    attrs={"kind": row.get("kind"), "strength": row.get("strength")},
                    suffix="from",
                )
            if row.get("to_entity_id") is not None:
                add(
                    "entity_relation",
                    _node_id("relation", row["id"]),
                    _node_id("entity", row["to_entity_id"]),
                    directed=bool(row.get("directed")),
                    label=row.get("kind"),
                    attrs={"kind": row.get("kind"), "strength": row.get("strength")},
                    suffix="to",
                )
    if "relation" in selected and "beat" in selected:
        for raw in (db.execute("SELECT * FROM T2_9_relation_beat").fetchall() if _table_exists(db, "T2_9_relation_beat") else []):
            row = dict(raw)
            add("relation_beat", _node_id("relation", row["relation_id"]), _node_id("beat", row["beat_id"]), directed=False, attrs={"status": row.get("status"), "publicity": row.get("publicity"), "table": "T2_9_relation_beat", "pk": {"relation_id": row["relation_id"], "beat_id": row["beat_id"], "status": row.get("status")}}, suffix=str(row.get("status")))
    if "entity" in selected and "alias" in selected:
        for raw in db.execute("SELECT * FROM T1_3_alias").fetchall():
            row = dict(raw)
            if row.get("target_entity_id") is not None:
                add("entity_alias", _node_id("entity", row["target_entity_id"]), _node_id("alias", row["id"]), directed=True, label=row.get("type"), attrs={"type": row.get("type")}, suffix="target")
            if row.get("from_entity_id") is not None:
                add("entity_alias", _node_id("entity", row["from_entity_id"]), _node_id("alias", row["id"]), directed=True, label=row.get("type"), attrs={"type": row.get("type")}, suffix="from")
    if "alias" in selected and "beat" in selected:
        for raw in (db.execute("SELECT * FROM T2_10_alias_beat").fetchall() if _table_exists(db, "T2_10_alias_beat") else []):
            row = dict(raw)
            add("alias_beat", _node_id("alias", row["alias_id"]), _node_id("beat", row["beat_id"]), directed=False, attrs={"status": row.get("status"), "table": "T2_10_alias_beat", "pk": {"alias_id": row["alias_id"], "beat_id": row["beat_id"], "status": row.get("status")}}, suffix=str(row.get("status")))
    if "beat" in selected:
        for raw in db.execute("SELECT * FROM T2_3_beat_edge").fetchall():
            row = dict(raw)
            add("beat_edge", _node_id("beat", row["from_beat_id"]), _node_id("beat", row["to_beat_id"]), directed=True, label=row.get("kind"), attrs={"kind": row.get("kind"), "table": "T2_3_beat_edge", "pk": {"id": row["id"]}}, suffix=str(row["id"]))
    if "entity" in selected and "beat" in selected:
        for raw in db.execute("SELECT * FROM T2_2_beat_entity").fetchall():
            row = dict(raw)
            add("beat_entity", _node_id("entity", row["entity_id"]), _node_id("beat", row["beat_id"]), directed=False, attrs={"role": row.get("role"), "table": "T2_2_beat_entity", "pk": {"beat_id": row["beat_id"], "entity_id": row["entity_id"]}})
        for raw in db.execute("SELECT * FROM T2_7_state_change").fetchall():
            row = dict(raw)
            add("state_change", _node_id("entity", row["entity_id"]), _node_id("beat", row["beat_id"]), directed=False, attrs={"field": row.get("field"), "table": "T2_7_state_change", "pk": {"id": row["id"]}}, suffix=str(row["id"]))
    if "state_change" in selected and _table_exists(db, "T2_7_state_change"):
        for row in db.execute("SELECT id, entity_id, beat_id FROM T2_7_state_change"):
            change_id = _node_id("state_change", row["id"])
            add("state_change_entity", change_id, _node_id("entity", row["entity_id"]), directed=False)
            add("state_change_beat", change_id, _node_id("beat", row["beat_id"]), directed=False)
    if "fact" in selected and "entity" in selected:
        for raw in db.execute("SELECT * FROM T2_5_fact WHERE about_entity_id IS NOT NULL").fetchall():
            row = dict(raw)
            add("fact_entity", _node_id("fact", row["id"]), _node_id("entity", row["about_entity_id"]), directed=False)
    if "fact" in selected and "beat" in selected:
        for raw in db.execute("SELECT * FROM T2_5_fact WHERE reader_reveal_beat_id IS NOT NULL AND reader_reveal_beat_id >= 0").fetchall():
            row = dict(raw)
            add("fact_reveal", _node_id("fact", row["id"]), _node_id("beat", row["reader_reveal_beat_id"]), directed=False)
    if "knowledge" in selected:
        for raw in db.execute("SELECT * FROM T2_6_knowledge").fetchall():
            row = dict(raw)
            kpk = {"id": row["id"]}
            add("knowledge_fact", _node_id("knowledge", row["id"]), _node_id("fact", row["fact_id"]), directed=False, attrs={"state": row.get("state"), "table": "T2_6_knowledge", "pk": kpk})
            add("knowledge_entity", _node_id("knowledge", row["id"]), _node_id("entity", row["entity_id"]), directed=False, attrs={"state": row.get("state"), "table": "T2_6_knowledge", "pk": kpk})
            add("knowledge_beat", _node_id("knowledge", row["id"]), _node_id("beat", row["since_beat_id"]), directed=False, attrs={"table": "T2_6_knowledge", "pk": kpk})
    if "foreshadow" in selected and "beat" in selected:
        for raw in db.execute("SELECT * FROM T2_8_foreshadow_beat").fetchall():
            row = dict(raw)
            add("foreshadow_beat", _node_id("foreshadow", row["foreshadow_id"]), _node_id("beat", row["beat_id"]), directed=False, attrs={"status": row.get("status"), "table": "T2_8_foreshadow_beat", "pk": {"foreshadow_id": row["foreshadow_id"], "beat_id": row["beat_id"], "status": row.get("status")}}, suffix=str(row.get("status")))
    if "plotline" in selected and "beat" in selected:
        for raw in db.execute("SELECT * FROM T2_11_beat_plotline").fetchall():
            row = dict(raw)
            add("beat_plotline", _node_id("plotline", row["plotline_id"]), _node_id("beat", row["beat_id"]), directed=False, attrs={"table": "T2_11_beat_plotline", "pk": {"beat_id": row["beat_id"], "plotline_id": row["plotline_id"]}})
    if "shot" in selected and "scene" in selected:
        for raw in (db.execute("SELECT * FROM T3_4_shot").fetchall() if _table_exists(db, "T3_4_shot") else []):
            row = dict(raw)
            add("shot_scene", _node_id("shot", row["id"]), _node_id("scene", row["scene_id"]), directed=True)
    if "scene" in selected and "beat" in selected:
        for raw in (db.execute("SELECT * FROM T3_3_scene_beat").fetchall() if _table_exists(db, "T3_3_scene_beat") else []):
            row = dict(raw)
            add("scene_beat", _node_id("scene", row["scene_id"]), _node_id("beat", row["beat_id"]), directed=False, attrs={"table": "T3_3_scene_beat", "pk": {"scene_id": row["scene_id"], "beat_id": row["beat_id"]}})
    if "scene" in selected and "episode" in selected:
        for raw in db.execute("SELECT * FROM T3_2_scene").fetchall():
            row = dict(raw)
            add("scene_episode", _node_id("scene", row["id"]), _node_id("episode", row["episode_id"]), directed=True)
    if "episode" in selected and "manuscript" in selected:
        for raw in db.execute("SELECT * FROM T3_1_episode").fetchall():
            row = dict(raw)
            add("episode_manuscript", _node_id("episode", row["id"]), _node_id("manuscript", row["manuscript_id"]), directed=True)
    if "beat" in selected and "timeline" in selected:
        for raw in db.execute("SELECT * FROM T2_1_beat WHERE timeline_id IS NOT NULL").fetchall():
            row = dict(raw)
            add("beat_timeline", _node_id("timeline", row["timeline_id"]), _node_id("beat", row["id"]), directed=False)
    if "entity" in selected and "beat" in selected:
        for raw in db.execute("SELECT * FROM T2_1_beat WHERE location_entity_id IS NOT NULL OR pov_entity_id IS NOT NULL").fetchall():
            row = dict(raw)
            if row.get("location_entity_id") is not None:
                add("beat_location", _node_id("entity", row["location_entity_id"]), _node_id("beat", row["id"]), directed=False, label="地点")
            if row.get("pov_entity_id") is not None:
                add("beat_pov", _node_id("entity", row["pov_entity_id"]), _node_id("beat", row["id"]), directed=False, label="视角")
    if "entity" in selected and "scene" in selected:
        for raw in db.execute("SELECT * FROM T3_2_scene WHERE location_entity_id IS NOT NULL OR pov_entity_id IS NOT NULL").fetchall():
            row = dict(raw)
            if row.get("location_entity_id") is not None:
                add("scene_location", _node_id("entity", row["location_entity_id"]), _node_id("scene", row["id"]), directed=False, label="地点")
            if row.get("pov_entity_id") is not None:
                add("scene_pov", _node_id("entity", row["pov_entity_id"]), _node_id("scene", row["id"]), directed=False, label="视角")
    if "entity" in selected:
        for table, edge_type, column, directed in (
            ("T1_6_faction_profile", "faction_leader", "leader_entity_id", True),
            ("T1_6_faction_profile", "faction_territory", "territory_entity_id", False),
            ("T1_5_location_profile", "location_parent", "parent_id", True),
        ):
            for raw in db.execute(f"SELECT * FROM {table} WHERE {column} IS NOT NULL").fetchall():
                row = dict(raw)
                add(edge_type, _node_id("entity", row["entity_id"]), _node_id("entity", row[column]), directed=directed)
    if "manuscript" in selected:
        for raw in db.execute("SELECT * FROM T3_5_manuscript WHERE parent_manuscript_id IS NOT NULL").fetchall():
            row = dict(raw)
            add("manuscript_parent", _node_id("manuscript", row["id"]), _node_id("manuscript", row["parent_manuscript_id"]), directed=True)

    return {
        "nodes": nodes,
        "edges": edges,
        "counts": {"byType": counts, "byEdgeType": edge_counts, "totalNodes": len(nodes), "totalEdges": len(edges)},
    }


# ---------------------------------------------------------------- 搜索
def _snippet(value: str, term: str, width: int = 80) -> str:
    if not value:
        return ""
    lower = value.lower()
    index = lower.find(term.lower())
    if index < 0:
        return value[:width]
    start = max(0, index - width // 3)
    end = min(len(value), start + width)
    prefix = "…" if start else ""
    suffix = "…" if end < len(value) else ""
    return f"{prefix}{value[start:end]}{suffix}"


def _matching_field(row: dict[str, Any], term: str) -> tuple[str, str] | None:
    for name, value in row.items():
        if value is None or isinstance(value, bytes):
            continue
        text = str(value)
        if term in text.casefold():
            return name, text
    return None


def search_payload(
    db, q: Any, scope: Any = "label", types: Any = None, limit: Any = 50,
    *, include_all: bool = False,
) -> dict[str, Any]:
    query = str(q or "").strip()
    term = query.casefold()
    if scope not in ("label", "full"):
        raise read_module.InvalidError("scope 只能是 label/full", details={"scope": scope})
    limit_value = data_module._int_query(limit, 50, name="limit", minimum=1)
    if limit_value > 100:
        raise read_module.InvalidError("limit 必须在 1..100", details={"limit": limit_value})
    result: dict[str, Any] = {"results": [], "total": 0, "query": query, "scope": scope}
    if not term:
        return result

    selected = _split(types, ALL_TYPES, name="types")
    shot_counts = _scene_shot_counts(db) if "scene" in selected else {}
    matches: dict[str, dict[str, Any]] = {}
    labels: dict[str, tuple[str, str]] = {}
    table_types = {definition["table"]: kind for kind, definition in data_module.NODE_TYPES.items()}

    def add(node_id: str, field: str, value: str, score: int) -> None:
        if node_id not in labels or node_id in matches:
            return
        kind, label = labels[node_id]
        matches[node_id] = {
            "id": node_id, "type": kind, "label": label, "matchedField": field,
            "snippet": _snippet(value, query), "score": score,
        }

    for kind in selected:
        table = data_module.NODE_TYPES[kind]["table"]
        if not _table_exists(db, table):
            continue
        for raw in db.execute(f"SELECT * FROM {data_module._quote(table)}"):
            row = dict(raw)
            node_id = _node_id(kind, row["id"])
            label = _node_label(kind, row, shot_counts)
            labels[node_id] = kind, label
            folded = label.casefold()
            if term in folded:
                score = 4 if term == folded else 3 if folded.startswith(term) else 2
                add(node_id, "label", label, score)
            elif scope == "full":
                matched = _matching_field(row, term)
                if matched:
                    add(node_id, *matched, 1)

    # Profile and junction rows can be found through their graph endpoints.
    # Standalone matches (e.g. project metadata) can be opened in Raw Data.
    raw_matches = []
    if scope == "full":
        for obj in data_module._objects(db):
            table = obj["name"]
            if obj["type"] != "table" or table in table_types:
                continue
            meta = data_module.table_meta(db, table)
            refs = [
                (column["name"], table_types[column["foreignKey"]["table"]])
                for column in meta["columns"]
                if column.get("foreignKey", {}).get("table") in table_types
            ]
            for raw in db.execute(f"SELECT * FROM {data_module._quote(table)}"):
                row = dict(raw)
                matched = _matching_field(row, term)
                if not matched:
                    continue
                field, value = matched
                for column, kind in refs:
                    add(_node_id(kind, row[column]), f"{table}.{field}", value, 1)
                if not refs and include_all:
                    raw_matches.append({"table": table, "field": field, "value": value, "snippet": _snippet(value, query)})

    ordered = sorted(matches.values(), key=lambda item: (-item["score"], item["type"], item["label"], item["id"]))
    result["results"] = ordered if include_all else ordered[:limit_value]
    result["total"] = len(ordered)
    if include_all:
        result["rawMatches"] = raw_matches
    return result


def _scene_shot_counts(db) -> dict[int, int]:
    if not _table_exists(db, "T3_4_shot"):
        return {}
    return dict(db.execute("SELECT scene_id, COUNT(*) FROM T3_4_shot GROUP BY scene_id"))


def _node_label(kind: str, row: dict[str, Any], shot_counts: dict[int, int]) -> str:
    label = record_label(kind, row)
    if kind == "scene":
        return f"{label} · 镜头 {shot_counts.get(row['id'], 0)}"
    return label


# ---------------------------------------------------------------- 统计
def _exists(db, name: str) -> bool:
    row = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1",
        (name,),
    ).fetchone()
    return row is not None


def _count(db, table: str) -> int:
    # 旧 schema 没有新表（如 v20 无 T3_4_shot），统计按 0 处理，不能 500。
    if not _exists(db, table):
        return 0
    row = db.execute(f"SELECT COUNT(*) AS n FROM {data_module._quote(table)}").fetchone()
    return int(row["n"]) if row is not None else 0


def stats_payload(db, db_path: str | Path) -> dict[str, Any]:
    meta_row = db.execute("SELECT * FROM T0_1_meta WHERE id = 1").fetchone()
    if meta_row is None:
        raise read_module.InvalidError("缺少 meta 行", details={"table": "T0_1_meta"})
    meta = dict(meta_row)
    created = [
        row["v"]
        for table in ("T0_1_meta", "T1_2_entity", "T3_5_manuscript")
        for row in [db.execute(f"SELECT MIN(created_at) AS v FROM {table}").fetchone()]
        if row is not None and row["v"] is not None
    ]
    updated = [
        row["v"]
        for table, column in (
            ("T0_1_meta", "updated_at"),
            ("T1_2_entity", "updated_at"),
            ("T3_5_manuscript", "created_at"),
        )
        for row in [db.execute(f"SELECT MAX({column}) AS v FROM {table}").fetchone()]
        if row is not None and row["v"] is not None
    ]
    counts = {
        "entities": _count(db, "T1_2_entity"),
        "beats": _count(db, "T2_1_beat"),
        "relations": _count(db, "T1_7_relation"),
        "aliases": _count(db, "T1_3_alias"),
        "facts": _count(db, "T2_5_fact"),
        "knowledge": _count(db, "T2_6_knowledge"),
        "stateChanges": _count(db, "T2_7_state_change"),
        "foreshadows": _count(db, "T2_4_foreshadow"),
        "openForeshadows": int(db.execute("SELECT COUNT(*) FROM v_review_queue WHERE issue='unpaid_foreshadow'").fetchone()[0]),
        "timelines": _count(db, "T1_1_timeline"),
        "plotlines": _count(db, "T1_9_plotline"),
        "themes": _count(db, "T1_10_theme"),
        "worldRules": _count(db, "T1_8_world_rule"),
        "manuscripts": _count(db, "T3_5_manuscript"),
        "episodes": _count(db, "T3_1_episode"),
        "scenes": _count(db, "T3_2_scene"),
        "shots": _count(db, "T3_4_shot"),
        "edges": sum(
            _count(db, table)
            for table in (
                "T2_3_beat_edge", "T2_2_beat_entity", "T2_7_state_change",
                "T2_9_relation_beat", "T2_10_alias_beat", "T2_8_foreshadow_beat",
                "T2_11_beat_plotline", "T3_3_scene_beat",
            )
        ),
    }
    by_kind = {
        row["kind"]: int(row["n"])
        for row in db.execute("SELECT kind, COUNT(*) AS n FROM T1_2_entity GROUP BY kind").fetchall()
    }
    review_rows = db.execute("SELECT severity, issue, COUNT(*) AS n FROM v_review_queue GROUP BY severity, issue").fetchall()
    by_severity: dict[str, int] = {}
    by_issue: dict[str, int] = {}
    for row in review_rows:
        by_severity[str(row["severity"])] = by_severity.get(str(row["severity"]), 0) + int(row["n"])
        by_issue[str(row["issue"])] = by_issue.get(str(row["issue"]), 0) + int(row["n"])
    review_total = sum(by_issue.values())
    words_manuscript = db.execute("SELECT COALESCE(SUM(word_count), 0) AS n FROM T3_5_manuscript").fetchone()["n"]
    words_scene = db.execute("SELECT COALESCE(SUM(word_count), 0) AS n FROM T3_2_scene").fetchone()["n"]
    duration = db.execute("SELECT COALESCE(SUM(duration_sec), 0) AS n FROM T3_5_manuscript").fetchone()["n"]
    health = {
        "beatsWithoutScene": int(db.execute("SELECT COUNT(*) AS n FROM T2_1_beat b WHERE NOT EXISTS (SELECT 1 FROM T3_3_scene_beat sb WHERE sb.beat_id = b.id)").fetchone()["n"]),
        "scenesWithoutShot": (
            int(db.execute("SELECT COUNT(*) AS n FROM T3_2_scene s WHERE NOT EXISTS (SELECT 1 FROM T3_4_shot sh WHERE sh.scene_id = s.id)").fetchone()["n"])
            if _exists(db, "T3_4_shot")
            else 0
        ),
        "entitiesWithoutProfile": int(db.execute("SELECT COUNT(*) AS n FROM T1_2_entity e WHERE NOT EXISTS (SELECT 1 FROM T1_4_character_profile p WHERE p.entity_id = e.id) AND NOT EXISTS (SELECT 1 FROM T1_5_location_profile p WHERE p.entity_id = e.id) AND NOT EXISTS (SELECT 1 FROM T1_6_faction_profile p WHERE p.entity_id = e.id)").fetchone()["n"]),
    }
    mtime = datetime.fromtimestamp(os.path.getmtime(str(db_path))).isoformat(timespec="seconds")
    return {
        "meta": {
            "title": meta.get("title"),
            "kind": meta.get("kind"),
            "language": meta.get("language"),
            "targetForm": meta.get("target_form"),
            "schemaVersion": int(db.schema_version()),
        },
        "times": {
            "recordCreated": min(created) if created else None,
            "recordUpdated": max(updated) if updated else None,
            "fileMtime": mtime,
        },
        "counts": counts,
        "byKind": {"entity": by_kind},
        "words": {"manuscript": int(words_manuscript), "scene": int(words_scene)},
        "durationSec": int(duration or 0),
        "review": {"total": review_total, "bySeverity": by_severity, "byIssue": by_issue},
        "health": health,
    }


# ---------------------------------------------------------------- 探测
def probe_payload(paths: Any) -> dict[str, Any]:
    if not isinstance(paths, list):
        raise read_module.InvalidError("paths 必须是数组")
    if len(paths) > 50:
        raise read_module.InvalidError("paths 上限 50", details={"count": len(paths)})
    started = time.perf_counter()
    results: list[dict[str, Any]] = []
    for raw in paths:
        path = str(Path(str(raw)).expanduser().resolve())
        item: dict[str, Any] = {"path": path, "kind": "error"}
        try:
            if not Path(path).is_file():
                item["error"] = "文件不存在"
                results.append(item)
                continue
            uri = sqlite_file_uri(Path(path)) + "?mode=ro"
            con = sqlite3.connect(uri, uri=True, timeout=0.5)
            try:
                con.execute("PRAGMA busy_timeout=500")
                version = int(con.execute("PRAGMA user_version").fetchone()[0])
                tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                item["schemaVersion"] = version
                if "T0_1_meta" not in tables:
                    item["kind"] = "sqlite"
                else:
                    meta = con.execute("SELECT title, kind, language FROM T0_1_meta WHERE id = 1").fetchone()
                    item["kind"] = "story"
                    item["title"] = meta[0] if meta else Path(path).stem
                    item["needsMigration"] = version < SCHEMA_VERSION
                    item["storyKind"] = meta[1] if meta else None
                    item["language"] = meta[2] if meta else None
            finally:
                con.close()
        except sqlite3.Error as exc:
            item["kind"] = "error"
            item["error"] = str(exc)
        except OSError as exc:
            item["kind"] = "error"
            item["error"] = str(exc)
        results.append(item)
    return {"results": results, "elapsedMs": round((time.perf_counter() - started) * 1000, 1)}
