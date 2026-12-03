"""模板摘要：只给结构、功能位和抽象文本，不给原文/evidence。"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from ..db import StoryDB, open_db
from ..errors import TemplateValidationError


def load_digest(db_path: str | Path) -> dict[str, Any]:
    path = Path(db_path).expanduser()
    try:
        db = open_db(path, readonly=True)
    except Exception as exc:
        raise TemplateValidationError(
            f"无法打开 DB：{exc}", details={"path": str(path)}
        ) from exc
    try:
        return _digest(db)
    finally:
        db.close()


def _clip(value: Any, limit: int = 200) -> str | None:
    if value is None:
        return None
    text = " ".join(str(value).split())
    if not text:
        return None
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _digest(db: StoryDB) -> dict[str, Any]:
    meta_row = db.execute("SELECT * FROM T0_1_meta WHERE id=1").fetchone()
    meta = dict(meta_row) if meta_row else {}

    aliases: dict[int, list[str]] = {}
    for row in db.execute("SELECT target_entity_id, alias FROM T1_3_alias"):
        aliases.setdefault(int(row["target_entity_id"]), []).append(str(row["alias"]))

    characters: list[dict[str, Any]] = []
    entities: list[dict[str, Any]] = []
    for row in db.execute(
        "SELECT e.id, e.kind, e.name, e.description, e.importance, "
        "p.role, p.want, p.need, p.wound, p.lie, p.arc_start, p.arc_end "
        "FROM T1_2_entity e LEFT JOIN T1_4_character_profile p ON p.entity_id=e.id "
        "ORDER BY e.importance DESC, e.id"
    ):
        item = {
            "name": row["name"],
            "importance": int(row["importance"]),
            "description": _clip(row["description"], 180),
        }
        if row["kind"] == "character":
            item.update(
                {
                    "role": row["role"],
                    "want": _clip(row["want"], 120),
                    "need": _clip(row["need"], 120),
                    "wound": _clip(row["wound"], 120),
                    "lie": _clip(row["lie"], 120),
                    "arc_start": _clip(row["arc_start"], 100),
                    "arc_end": _clip(row["arc_end"], 100),
                    "aliases": aliases.get(int(row["id"]), []),
                }
            )
            characters.append(item)
        else:
            item["kind"] = row["kind"]
            entities.append(item)

    relations = [
        {
            "from": row["a"],
            "to": row["b"],
            "kind": row["kind"],
            "label": row["label"],
            "directed": bool(row["directed"]),
            "strength": int(row["strength"]),
            "publicity": row["publicity"],
        }
        for row in db.execute(
            "SELECT a.name AS a, b.name AS b, r.kind, r.label, r.directed, "
            "r.strength, COALESCE((SELECT rb.publicity FROM T2_9_relation_beat rb "
            "WHERE rb.relation_id=r.id AND rb.status IN ('start','changed') "
            "ORDER BY rb.beat_id DESC LIMIT 1), 'public') AS publicity "
            "FROM T1_7_relation r "
            "JOIN T1_2_entity a ON a.id=r.from_entity_id "
            "JOIN T1_2_entity b ON b.id=r.to_entity_id ORDER BY r.id"
        )
    ]

    plotlines = [
        {
            "name": row["name"],
            "kind": row["kind"],
            "premise": _clip(row["premise"], 220),
        }
        for row in db.execute("SELECT name, kind, premise FROM T1_9_plotline ORDER BY id")
    ]

    beat_entities: dict[int, list[dict[str, str]]] = {}
    for row in db.execute(
        "SELECT be.beat_id, e.name, be.role FROM T2_2_beat_entity be "
        "JOIN T1_2_entity e ON e.id=be.entity_id ORDER BY be.beat_id, e.id"
    ):
        beat_entities.setdefault(int(row["beat_id"]), []).append(
            {"name": row["name"], "role": row["role"]}
        )
    beat_plotlines: dict[int, list[str]] = {}
    for row in db.execute(
        "SELECT bp.beat_id, p.name FROM T2_11_beat_plotline bp "
        "JOIN T1_9_plotline p ON p.id=bp.plotline_id"
    ):
        beat_plotlines.setdefault(int(row["beat_id"]), []).append(str(row["name"]))

    beats: list[dict[str, Any]] = []
    beat_by_id: dict[int, int] = {}
    for row in db.execute("SELECT * FROM T2_1_beat ORDER BY ordinal"):
        beat_id = int(row["id"])
        ordinal = int(row["ordinal"])
        beat_by_id[beat_id] = ordinal
        beats.append(
            {
                "ordinal": ordinal,
                "title": row["title"],
                "summary": _clip(row["summary"], 90),
                "function_tag": row["function_tag"],
                "goal": _clip(row["goal"], 100),
                "obstacle": _clip(row["obstacle"], 100),
                "outcome": _clip(row["outcome"], 100),
                "value_from": _clip(row["value_from"], 80),
                "value_to": _clip(row["value_to"], 80),
                "emotion": int(row["emotion"]),
                "tension": int(row["tension"]),
                "story_time_text": _clip(row["story_time_text"], 80),
                "entities": beat_entities.get(beat_id, []),
                "plotlines": beat_plotlines.get(beat_id, []),
            }
        )

    edges = [
        {
            "from": beat_by_id[int(row["from_beat_id"])],
            "to": beat_by_id[int(row["to_beat_id"])],
            "kind": row["kind"],
            "description": _clip(row["description"], 100),
        }
        for row in db.execute("SELECT * FROM T2_3_beat_edge ORDER BY id")
        if int(row["from_beat_id"]) in beat_by_id and int(row["to_beat_id"]) in beat_by_id
    ]

    foreshadow_events: dict[int, dict[str, int]] = {}
    for row in db.execute("SELECT * FROM T2_8_foreshadow_beat ORDER BY beat_id, status"):
        beat_ordinal = beat_by_id.get(int(row["beat_id"]))
        if beat_ordinal is None:
            continue
        item = foreshadow_events.setdefault(int(row["foreshadow_id"]), {})
        if row["status"] == "planted":
            item.setdefault("plant", beat_ordinal)
        elif row["status"] in {"paid", "subverted"}:
            item.setdefault("payoff", beat_ordinal)
    foreshadows = []
    for row in db.execute("SELECT * FROM T2_4_foreshadow ORDER BY id"):
        events = foreshadow_events.get(int(row["id"]), {})
        foreshadows.append(
            {
                "subject": row["subject"],
                "kind": row["kind"],
                "importance": int(row["importance"]),
                "description": _clip(row["description"], 120),
                "plant_beat": events.get("plant"),
                "payoff_beat": events.get("payoff"),
            }
        )

    world_rules = [
        {
            "kind": row["kind"],
            "name": row["name"],
            "statement": _clip(row["statement"], 220),
        }
        for row in db.execute("SELECT kind, name, statement FROM T1_8_world_rule ORDER BY id")
    ]
    themes = [
        {
            "name": row["name"],
            "statement": _clip(row["statement"], 180),
            "motif": _clip(row["motif"], 80),
        }
        for row in db.execute("SELECT name, statement, motif FROM T1_10_theme ORDER BY id")
    ]

    return {
        "meta": {
            "title": meta.get("title"),
            "kind": meta.get("kind"),
            "language": meta.get("language"),
        },
        "characters": characters,
        "entities": entities,
        "relations": relations,
        "plotlines": plotlines,
        "beats": beats,
        "edges": edges,
        "foreshadows": foreshadows,
        "world_rules": world_rules,
        "themes": themes,
    }


__all__ = ["load_digest"]
