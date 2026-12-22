"""从原型 DB 读取 arrange 需要的只读快照。"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass, field
from pathlib import Path

from ..db import open_db
from ..errors import ArrangementValidationError


@dataclass(frozen=True)
class EntityInfo:
    id: int
    kind: str
    name: str
    aliases: tuple[str, ...] = ()
    description: str | None = None
    profile: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class BeatEntity:
    """一个实体在某拍里的参与方式，保留 appearance/emotion 供场景与镜头补连贯性。"""

    entity_id: int
    role: str
    appearance: str | None = None
    emotion: str | None = None


@dataclass(frozen=True)
class SnapshotBeat:
    id: int
    ordinal: int
    title: str
    summary: str
    function_tag: str | None = None
    goal: str | None = None
    obstacle: str | None = None
    outcome: str | None = None
    value_from: str | None = None
    value_to: str | None = None
    emotion: int = 0
    tension: int = 5
    story_time_text: str | None = None
    location_id: int | None = None
    pov_id: int | None = None
    entities: tuple[BeatEntity, ...] = ()
    plotlines: tuple[int, ...] = ()


@dataclass(frozen=True)
class PrototypeSnapshot:
    db_path: Path
    meta: dict[str, str | None]
    beats: tuple[SnapshotBeat, ...]
    entities: dict[int, EntityInfo] = field(default_factory=dict)
    plotlines: dict[int, str] = field(default_factory=dict)

    def beat_by_ordinal(self) -> dict[int, SnapshotBeat]:
        return {beat.ordinal: beat for beat in self.beats}

    def entity_name(self, entity_id: int | None) -> str | None:
        if entity_id is None:
            return None
        item = self.entities.get(entity_id)
        return item.name if item else None

    def entity(self, entity_id: int | None) -> EntityInfo | None:
        if entity_id is None:
            return None
        return self.entities.get(entity_id)

    def resolve_entity(self, value: str | None) -> EntityInfo | None:
        if not value:
            return None
        key = value.strip()
        for item in self.entities.values():
            if item.name == key or key in item.aliases:
                return item
        return None


def load_snapshot(db_path: str | Path) -> PrototypeSnapshot:
    path = Path(db_path).expanduser()
    try:
        db = open_db(path, readonly=True)
    except Exception as exc:
        raise ArrangementValidationError(
            f"无法打开原型 DB：{exc}",
            details={"path": str(path)},
        ) from exc
    try:
        db.connection.row_factory = sqlite3.Row
        meta_row = db.execute("SELECT * FROM T0_1_meta WHERE id = 1").fetchone()
        meta = dict(meta_row) if meta_row else {}
        base_entities: dict[int, tuple[str, str, str | None]] = {}
        for row in db.execute("SELECT id, kind, name, description FROM T1_2_entity"):
            base_entities[int(row["id"])] = (
                str(row["kind"]),
                str(row["name"]),
                row["description"],
            )
        aliases: dict[int, list[str]] = {}
        for row in db.execute("SELECT target_entity_id, alias FROM T1_3_alias"):
            aliases.setdefault(int(row["target_entity_id"]), []).append(str(row["alias"]))
        profiles: dict[int, dict[str, str]] = {}
        profile_tables = (
            (
                "T1_4_character_profile",
                (
                    "role",
                    "occupation",
                    "identity",
                    "true_identity",
                    "appearance",
                    "want",
                    "need",
                    "wound",
                    "lie",
                    "arc_start",
                    "arc_end",
                    "voice",
                    "verbal_tics",
                    "backstory",
                ),
            ),
            ("T1_5_location_profile", ("kind", "geography", "atmosphere", "rules_note")),
            ("T1_6_faction_profile", ("goal", "resources", "ideology", "rules_text")),
        )
        for table, columns in profile_tables:
            for row in db.execute(
                f"SELECT entity_id, {', '.join(columns)} FROM {table}"
            ):
                values = {
                    column: str(row[column]).strip()
                    for column in columns
                    if row[column] is not None and str(row[column]).strip()
                }
                if values:
                    profiles.setdefault(int(row["entity_id"]), {}).update(values)
        entities = {
            key: EntityInfo(
                id=key,
                kind=kind,
                name=name,
                aliases=tuple(aliases.get(key, ())),
                description=description,
                profile=profiles.get(key, {}),
            )
            for key, (kind, name, description) in base_entities.items()
        }
        plotlines = {
            int(row["id"]): str(row["name"])
            for row in db.execute("SELECT id, name FROM T1_9_plotline")
        }
        beat_entities: dict[int, list[BeatEntity]] = {}
        for row in db.execute(
            "SELECT beat_id, entity_id, role, appearance, emotion "
            "FROM T2_2_beat_entity ORDER BY beat_id, entity_id"
        ):
            beat_entities.setdefault(int(row["beat_id"]), []).append(
                BeatEntity(
                    entity_id=int(row["entity_id"]),
                    role=str(row["role"]),
                    appearance=row["appearance"],
                    emotion=row["emotion"],
                )
            )
        beat_plotlines: dict[int, list[int]] = {}
        for row in db.execute("SELECT beat_id, plotline_id FROM T2_11_beat_plotline"):
            beat_plotlines.setdefault(int(row["beat_id"]), []).append(int(row["plotline_id"]))
        beats: list[SnapshotBeat] = []
        for row in db.execute("SELECT * FROM T2_1_beat ORDER BY ordinal"):
            beat_id = int(row["id"])
            beats.append(
                SnapshotBeat(
                    id=beat_id,
                    ordinal=int(row["ordinal"]),
                    title=str(row["title"]),
                    summary=str(row["summary"]),
                    function_tag=row["function_tag"],
                    goal=row["goal"],
                    obstacle=row["obstacle"],
                    outcome=row["outcome"],
                    value_from=row["value_from"],
                    value_to=row["value_to"],
                    emotion=int(row["emotion"]),
                    tension=int(row["tension"]),
                    story_time_text=row["story_time_text"],
                    location_id=row["location_entity_id"],
                    pov_id=row["pov_entity_id"],
                    entities=tuple(beat_entities.get(beat_id, ())),
                    plotlines=tuple(beat_plotlines.get(beat_id, ())),
                )
            )
        if not beats:
            raise ArrangementValidationError(
                "原型 DB 没有拍，无法编排",
                details={"path": str(path)},
            )
        return PrototypeSnapshot(
            db_path=path,
            meta=meta,
            beats=tuple(beats),
            entities=entities,
            plotlines=plotlines,
        )
    finally:
        db.close()


__all__ = [
    "BeatEntity",
    "EntityInfo",
    "PrototypeSnapshot",
    "SnapshotBeat",
    "load_snapshot",
]
