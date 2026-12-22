"""把抽取结果写入一个新的 storyDB；T0/T1/T2 必写，T3 仅在 build_story 时写。"""
from __future__ import annotations

import os
import sqlite3
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from ..db import StoryDB, create_db
from ..errors import PersistenceError
from ..fsutil import fsync_dir, fsync_file
from ..source.model import SourceBook
from ..types import Counts
from ..extract.model import Entity, Prototype


@dataclass
class Persisted:
    manuscript_ids: tuple[int, ...]
    counts: Counts


def _bool_int(value: bool) -> int:
    return 1 if value else 0


def _insert(db: StoryDB, sql: str, params: tuple[Any, ...] = ()) -> int:
    cursor = db.execute(sql, params)
    return int(cursor.lastrowid)


def persist(
    prototype: Prototype,
    source: SourceBook | None,
    target: str | Path,
    *,
    story: bool,
    overwrite: bool = False,
    finalize: Callable[[StoryDB], None] | None = None,
) -> Persisted:
    if story and source is None:
        raise PersistenceError("build_story 需要 SourceBook 才能写 T3")
    target_path = Path(target).expanduser()
    if target_path.exists() and not overwrite:
        raise PersistenceError("目标库已存在")
    tmp = target_path.with_name(f".{target_path.name}.{uuid.uuid4().hex}.tmp")
    db: StoryDB | None = None
    try:
        db = create_db(tmp)
        with db.transaction():
            _write_meta(db, prototype)
            entity_ids = _write_entities(db, prototype)
            timeline_ids = _write_timelines(db, prototype)
            plotline_ids = _write_plotlines(db, prototype)
            beat_ids = _write_beats(db, prototype, entity_ids, timeline_ids)
            alias_ids = _write_aliases(db, prototype, entity_ids)
            relation_ids = _write_relations(db, prototype, entity_ids)
            _write_world_rules(db, prototype)
            _write_themes(db, prototype)
            _write_beat_links(db, prototype, entity_ids, beat_ids, plotline_ids, relation_ids, alias_ids)
            manuscript_ids = (
                _write_faithful_t3(db, prototype, source, entity_ids, beat_ids)
                if story and source is not None
                else ()
            )
            if finalize is not None:
                finalize(db)
        foreign = db.execute("PRAGMA foreign_key_check").fetchall()
        if foreign:
            raise PersistenceError(
                "外键校验失败", details={"rows": [tuple(row) for row in foreign[:10]]}
            )
        integrity = db.execute("PRAGMA integrity_check").fetchone()
        if integrity is None or str(integrity[0]) != "ok":
            raise PersistenceError(
                "SQLite integrity_check 失败",
                details={"result": str(integrity[0]) if integrity else "empty"},
            )
        db.close()
        db = None
        # 库文件先落盘再换名：否则断电后可能换上一个内容为空的库。
        fsync_file(tmp)
        if overwrite:
            os.replace(tmp, target_path)
        else:
            os.link(tmp, target_path)
        fsync_dir(target_path.parent)
        counts = _counts(target_path)
        return Persisted(manuscript_ids=manuscript_ids, counts=counts)
    except PersistenceError:
        raise
    except (sqlite3.Error, OSError) as exc:
        raise PersistenceError(
            f"写库失败：{type(exc).__name__}: {exc}",
            details={"path": str(target_path)},
        ) from exc
    finally:
        if db is not None:
            db.close()
        tmp.unlink(missing_ok=True)


def _write_meta(db: StoryDB, prototype: Prototype) -> None:
    meta = prototype.meta
    allowed = {
        "novel",
        "short_story",
        "script",
        "treatment",
        "outline",
        "synopsis",
        "template",
    }
    kind = meta.kind
    if kind not in allowed:
        raise PersistenceError(f"meta.kind 不是合法的作品形态：{kind!r}")
    title = meta.title
    if kind != "template" and not title.strip():
        raise PersistenceError("meta.title 不能为空")
    db.execute(
        """
        INSERT INTO T0_1_meta
          (id, title, kind, language)
        VALUES (1, ?, ?, ?)
        """,
        (title, kind, meta.language),
    )


def _write_entities(db: StoryDB, prototype: Prototype) -> dict[str, int]:
    ids: dict[str, int] = {}
    for entity in prototype.entities:
        ids[entity.key] = _insert(
            db,
            """
            INSERT INTO T1_2_entity (kind, name, description, importance)
            VALUES (?, ?, ?, ?)
            """,
            (entity.kind, entity.name, entity.description, entity.importance),
        )
    for entity in prototype.entities:
        _update_profile(db, entity, ids[entity.key], ids)
    return ids


def _update_profile(
    db: StoryDB, entity: Entity, entity_id: int, entity_ids: dict[str, int]
) -> None:
    def ref(value: object) -> int | None:
        if value is None:
            return None
        if isinstance(value, int) and value in entity_ids.values():
            return value
        return entity_ids.get(str(value))
    profile = entity.profile
    if entity.kind == "character":
        allowed = {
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
        }
        values = {key: profile.get(key) for key in allowed if key in profile}
        values["role"] = entity.role or profile.get("role")
        fields = [key for key in allowed if key in values]
        if fields:
            assignments = ", ".join(f"{field}=?" for field in fields)
            db.execute(
                f"UPDATE T1_4_character_profile SET {assignments} WHERE entity_id=?",
                tuple(values[field] for field in fields) + (entity_id,),
            )
    elif entity.kind == "location":
        allowed = {"kind", "geography", "atmosphere", "rules_note"}
        values = {key: profile.get(key) for key in allowed if key in profile}
        if "parent" in profile:
            values["parent_id"] = ref(profile.get("parent"))
        if values:
            assignments = ", ".join(f"{field}=?" for field in values)
            db.execute(
                f"UPDATE T1_5_location_profile SET {assignments} WHERE entity_id=?",
                tuple(values.values()) + (entity_id,),
            )
    elif entity.kind == "faction":
        allowed = {"goal", "resources", "ideology", "rules_text"}
        values = {key: profile.get(key) for key in allowed if key in profile}
        if "leader" in profile:
            values["leader_entity_id"] = ref(profile.get("leader"))
        if "territory" in profile:
            values["territory_entity_id"] = ref(profile.get("territory"))
        if values:
            assignments = ", ".join(f"{field}=?" for field in values)
            db.execute(
                f"UPDATE T1_6_faction_profile SET {assignments} WHERE entity_id=?",
                tuple(values.values()) + (entity_id,),
            )


def _write_timelines(db: StoryDB, prototype: Prototype) -> dict[str, int]:
    ids: dict[str, int] = {}
    for index, timeline in enumerate(prototype.timelines, start=1):
        ids[timeline.key] = _insert(
            db,
            "INSERT INTO T1_1_timeline (name, kind, ordinal, description) VALUES (?, ?, ?, ?)",
            (timeline.name, timeline.kind, index, timeline.description),
        )
    return ids


def _write_plotlines(db: StoryDB, prototype: Prototype) -> dict[str, int]:
    ids: dict[str, int] = {}
    for plotline in prototype.plotlines:
        ids[plotline.key] = _insert(
            db,
            "INSERT INTO T1_9_plotline (kind, name, premise) VALUES (?, ?, ?)",
            (plotline.kind, plotline.name, plotline.description),
        )
    return ids


def _write_beats(
    db: StoryDB,
    prototype: Prototype,
    entity_ids: dict[str, int],
    timeline_ids: dict[str, int],
) -> dict[str, int]:
    ids: dict[str, int] = {}
    for beat in sorted(prototype.beats, key=lambda item: item.ordinal):
        ids[beat.key] = _insert(
            db,
            """
            INSERT INTO T2_1_beat
              (timeline_id, ordinal, title, summary, function_tag, goal, obstacle, outcome,
               value_from, value_to, emotion, tension, story_time_text, story_time_order,
               location_entity_id, pov_entity_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                timeline_ids.get(beat.timeline_key or ""),
                beat.ordinal,
                beat.title,
                beat.summary,
                beat.function_tag,
                beat.goal,
                beat.obstacle,
                beat.outcome,
                beat.value_from,
                beat.value_to,
                beat.emotion,
                beat.tension,
                beat.story_time_text,
                beat.story_time_order,
                entity_ids.get(beat.location_key or ""),
                entity_ids.get(beat.pov_key or ""),
            ),
        )
    return ids


def _write_aliases(
    db: StoryDB, prototype: Prototype, entity_ids: dict[str, int]
) -> dict[str, int]:
    ids: dict[str, int] = {}
    for alias in prototype.aliases:
        target = entity_ids.get(alias.entity_key)
        source = entity_ids.get(alias.from_key or "")
        if target is None or source == target:
            continue
        ids[alias.key] = _insert(
            db,
            "INSERT INTO T1_3_alias (target_entity_id, from_entity_id, type, alias) VALUES (?, ?, ?, ?)",
            (target, source, alias.alias_type, alias.alias),
        )
    return ids


def _write_relations(
    db: StoryDB, prototype: Prototype, entity_ids: dict[str, int]
) -> dict[str, int]:
    ids: dict[str, int] = {}
    for relation in prototype.relations:
        from_id = entity_ids.get(relation.from_key)
        to_id = entity_ids.get(relation.to_key)
        if from_id is None or to_id is None or from_id == to_id:
            continue
        ids[relation.key] = _insert(
            db,
            """
            INSERT INTO T1_7_relation
              (from_entity_id, to_entity_id, kind, label, directed, strength, description)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                from_id,
                to_id,
                relation.kind,
                relation.label,
                _bool_int(relation.directed),
                relation.strength,
                relation.description,
            ),
        )
    return ids


def _write_world_rules(db: StoryDB, prototype: Prototype) -> None:
    for rule in prototype.world_rules:
        db.execute(
            """INSERT INTO T1_8_world_rule
               (kind, name, statement, description, cost, limits, exceptions, enforcement)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (rule.kind, rule.name,
             rule.statement or rule.description or rule.name,
             rule.description if rule.statement else "",
             rule.cost, rule.limits, rule.exceptions, rule.enforcement),
        )


def _write_themes(db: StoryDB, prototype: Prototype) -> None:
    for theme in prototype.themes:
        db.execute(
            "INSERT INTO T1_10_theme (name, statement, motif, description) VALUES (?, ?, ?, ?)",
            (theme.name, theme.statement or None, theme.motif,
             theme.description if theme.statement else None),
        )


def _write_beat_links(
    db: StoryDB,
    prototype: Prototype,
    entity_ids: dict[str, int],
    beat_ids: dict[str, int],
    plotline_ids: dict[str, int],
    relation_ids: dict[str, int],
    alias_ids: dict[str, int],
) -> None:
    for item in prototype.beat_entities:
        beat_id = beat_ids.get(item.beat_key)
        entity_id = entity_ids.get(item.entity_key)
        if beat_id is None or entity_id is None:
            continue
        db.execute(
            """INSERT OR IGNORE INTO T2_2_beat_entity
               (beat_id, entity_id, role, appearance, emotion)
               VALUES (?, ?, ?, ?, ?)""",
            (beat_id, entity_id, item.role, item.appearance, item.emotion),
        )
    for item in prototype.beat_edges:
        from_id = beat_ids.get(item.from_beat)
        to_id = beat_ids.get(item.to_beat)
        if from_id is None or to_id is None or from_id == to_id:
            continue
        db.execute(
            "INSERT INTO T2_3_beat_edge (from_beat_id, to_beat_id, kind, description) VALUES (?, ?, ?, ?)",
            (from_id, to_id, item.kind, item.description),
        )
    foreshadow_ids: dict[str, int] = {}
    for item in prototype.foreshadows:
        foreshadow_ids[item.key] = _insert(
            db,
            "INSERT INTO T2_4_foreshadow (subject, kind, importance, description) VALUES (?, ?, ?, ?)",
            (item.subject, item.kind, item.importance, item.description or item.payoff_expectation),
        )
    fact_ids: dict[str, int] = {}
    for item in prototype.facts:
        reveal_id = beat_ids.get(item.reveal_beat or "")
        about_id = entity_ids.get(item.about_key or "")
        fact_ids[item.key] = _insert(
            db,
            """INSERT INTO T2_5_fact
               (statement, kind, truth, about_entity_id, reader_reveal_beat_id, importance, description)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (item.statement, item.kind, _bool_int(item.truth), about_id,
             reveal_id if reveal_id is not None else -1, item.importance, item.description),
        )
    for item in prototype.knowledge:
        fact_id = fact_ids.get(item.fact_key)
        entity_id = entity_ids.get(item.entity_key)
        since_id = beat_ids.get(item.since_beat or "")
        if fact_id is None or entity_id is None or since_id is None:
            continue
        db.execute(
            """
            INSERT OR IGNORE INTO T2_6_knowledge
              (fact_id, entity_id, state, since_beat_id, learned_from, description)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                fact_id,
                entity_id,
                item.state,
                since_id,
                item.learned_from or item.evidence or None,
                item.description,
            ),
        )
    for item in prototype.state_changes:
        entity_id = entity_ids.get(item.entity_key)
        beat_id = beat_ids.get(item.beat_key or "")
        if entity_id is None or beat_id is None:
            continue
        db.execute(
            """
            INSERT INTO T2_7_state_change
              (entity_id, beat_id, field, old_value, new_value, cause)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (entity_id, beat_id, item.field, item.from_value, item.to_value, item.reason),
        )
    for item in prototype.foreshadow_events:
        foreshadow_id = foreshadow_ids.get(item.foreshadow_key)
        beat_id = beat_ids.get(item.beat_key)
        if foreshadow_id is None or beat_id is None:
            continue
        description = (item.description or "").strip()
        if not description and prototype.meta.kind != "template":
            raise PersistenceError(f"伏笔 {item.foreshadow_key} 的 {item.status} 缺少 description")
        db.execute(
            "INSERT OR IGNORE INTO T2_8_foreshadow_beat (foreshadow_id, status, beat_id, description) VALUES (?, ?, ?, ?)",
            (foreshadow_id, item.status, beat_id, description),
        )
    for item in prototype.relation_events:
        relation_id = relation_ids.get(item.relation_key)
        beat_id = beat_ids.get(item.beat_key)
        if relation_id is None or beat_id is None:
            continue
        description = (item.description or "").strip()
        if not description and prototype.meta.kind != "template":
            raise PersistenceError(f"关系 {item.relation_key} 的 {item.status} 缺少 description")
        db.execute(
            "INSERT OR IGNORE INTO T2_9_relation_beat "
            "(relation_id, status, beat_id, publicity, description) VALUES (?, ?, ?, ?, ?)",
            (relation_id, item.status, beat_id, item.publicity, description),
        )
    for item in prototype.alias_events:
        alias_id = alias_ids.get(item.alias_key)
        beat_id = beat_ids.get(item.beat_key)
        if alias_id is None or beat_id is None:
            continue
        description = (item.description or "").strip()
        if not description and prototype.meta.kind != "template":
            raise PersistenceError(f"称呼 {item.alias_key} 的 {item.status} 缺少 description")
        db.execute(
            "INSERT OR IGNORE INTO T2_10_alias_beat (alias_id, status, beat_id, description) VALUES (?, ?, ?, ?)",
            (alias_id, item.status, beat_id, description),
        )
    for item in prototype.beat_plotlines:
        beat_id = beat_ids.get(item.beat_key)
        plotline_id = plotline_ids.get(item.plotline_key)
        if beat_id is None or plotline_id is None:
            continue
        db.execute(
            "INSERT OR IGNORE INTO T2_11_beat_plotline (beat_id, plotline_id, description) VALUES (?, ?, ?)",
            (beat_id, plotline_id, item.description or ""),
        )


def _scene_bounds(text: str, beats: list) -> list[tuple[int, int]]:
    """按每拍 evidence 起点切章；同一锚点的连续拍均分区间，总和等于章长。"""
    length = len(text)
    count = len(beats)
    if count == 0:
        return []
    anchors: list[int | None] = [
        max(0, min(length, beat.source_start)) if beat.evidence else None for beat in beats
    ]
    if all(anchor is None for anchor in anchors) or all(
        anchor == 0 for anchor in anchors if anchor is not None
    ):
        lens = [max(len(beat.summary or ""), 1) for beat in beats]
        total = sum(lens)
        acc = 0
        bounds = [0]
        for value in lens[:-1]:
            acc += value
            bounds.append(round(length * acc / total))
        bounds.append(length)
        return [(bounds[index], bounds[index + 1]) for index in range(count)]

    last = 0
    for index, anchor in enumerate(anchors):
        if anchor is None:
            anchors[index] = last
        else:
            last = anchor
    anchors[0] = 0
    for index in range(1, count):
        anchors[index] = max(anchors[index] or 0, anchors[index - 1] or 0)

    bounds = [0] * (count + 1)
    bounds[count] = length
    index = 0
    while index < count:
        end_index = index
        while end_index + 1 < count and anchors[end_index + 1] == anchors[index]:
            end_index += 1
        begin = anchors[index] or 0
        stop = anchors[end_index + 1] if end_index + 1 < count else length
        width = max(0, (stop or length) - begin)
        for offset in range(index, end_index + 1):
            bounds[offset + 1] = begin + round(width * (offset - index + 1) / (end_index - index + 1))
        index = end_index + 1
    bounds[0] = 0
    for position in range(1, count + 1):
        bounds[position] = max(bounds[position], bounds[position - 1] + (0 if position == count else 1))
    if bounds[count] > length:
        bounds[count] = length
        for position in range(count - 1, 0, -1):
            bounds[position] = min(bounds[position], bounds[position + 1] - 1)
    return [(bounds[position], bounds[position + 1]) for position in range(count)]


def _write_faithful_t3(
    db: StoryDB,
    prototype: Prototype,
    source: SourceBook,
    entity_ids: dict[str, int],
    beat_ids: dict[str, int],
) -> tuple[int, ...]:
    """按 R6.1/R6.2 的结果写 T3；word_count 由 T3_2 触发器逐级汇总。"""
    if not prototype.manuscripts:
        raise PersistenceError("build_story 缺少 T3_5 稿信息")
    if not prototype.episodes:
        raise PersistenceError("build_story 缺少 T3_1 章节信息")

    manuscript_ids: dict[int, int] = {}
    episode_ids: dict[int, int] = {}
    manuscript_order: list[int] = []
    for manuscript in sorted(prototype.manuscripts, key=lambda item: item.volume_index):
        form = manuscript.form
        if form not in {"novel", "short_story", "script", "treatment", "synopsis", "outline"}:
            form = "novel"
        manuscript_id = _insert(
            db,
            """INSERT INTO T3_5_manuscript (title, logline, premise, theme_line, form, word_count)
               VALUES (?, ?, ?, ?, ?, 0)""",
            (manuscript.title or source.title, manuscript.logline, manuscript.premise, manuscript.theme_line, form),
        )
        manuscript_ids[manuscript.volume_index] = manuscript_id
        manuscript_order.append(manuscript_id)

    for episode in sorted(prototype.episodes, key=lambda item: (item.volume_index, item.chapter_index)):
        manuscript_id = manuscript_ids.get(episode.volume_index)
        if manuscript_id is None:
            continue
        episode_id = _insert(
            db,
            """
            INSERT INTO T3_1_episode
              (no, title, logline, hook, cliffhanger, word_count, manuscript_id)
            VALUES (?, ?, ?, ?, ?, 0, ?)
            """,
            (
                episode.no,
                episode.title,
                episode.logline,
                episode.hook,
                episode.cliffhanger,
                manuscript_id,
            ),
        )
        episode_ids[episode.chapter_index] = episode_id

    # Preserve all chapter text, including whitespace between adjacent beat spans.
    starts = {beat.key: beat.source_start for beat in prototype.beats}
    chapters = {chapter.index: chapter for chapter in source.chapters}
    scenes = sorted((s for s in prototype.scenes if s.beat_key in beat_ids),
                    key=lambda item: (item.chapter_index, item.ordinal))
    offsets = {}
    for index, scene in enumerate(scenes):
        episode_id = episode_ids.get(scene.chapter_index)
        if episode_id is None:
            continue
        beat_id = beat_ids.get(scene.beat_key)
        if beat_id is None:
            continue
        chapter = chapters.get(scene.chapter_index)
        body = ""
        if chapter:
            start = offsets.get(scene.chapter_index, 0)
            end = len(chapter.text)
            if index + 1 < len(scenes) and scenes[index + 1].chapter_index == scene.chapter_index:
                boundary = starts[scenes[index + 1].beat_key] - chapter.start
                end = min(end, max(start, boundary))
            body = chapter.text[start:end]
            offsets[scene.chapter_index] = end
        location_id = entity_ids.get(scene.location_key or "")
        pov_id = entity_ids.get(scene.pov_key or "")
        scene_id = _insert(
            db,
            """
            INSERT INTO T3_2_scene
              (episode_id, ordinal, slugline, int_ext, location_entity_id,
               time_of_day, story_time_text, summary, word_count, pov_entity_id, bgm, body_md)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                episode_id,
                scene.ordinal,
                scene.slugline,
                scene.int_ext,
                location_id,
                scene.time_of_day,
                scene.story_time_text or None,
                scene.summary,
                max(0, int(scene.word_count)),
                pov_id,
                scene.bgm,
                body,
            ),
        )
        db.execute(
            "INSERT OR IGNORE INTO T3_3_scene_beat (scene_id, beat_id) VALUES (?, ?)",
            (scene_id, beat_id),
        )

    return tuple(manuscript_order)


def _counts(path: Path) -> Counts:
    import sqlite3

    connection = sqlite3.connect(path)
    try:
        def count(table: str) -> int:
            row = connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()
            return int(row[0]) if row else 0

        return Counts(
            entities=count("T1_2_entity"),
            relations=count("T1_7_relation"),
            timelines=count("T1_1_timeline"),
            plotlines=count("T1_9_plotline"),
            beats=count("T2_1_beat"),
            facts=count("T2_5_fact"),
            foreshadows=count("T2_4_foreshadow"),
            manuscripts=count("T3_5_manuscript"),
            episodes=count("T3_1_episode"),
            scenes=count("T3_2_scene"),
        )
    finally:
        connection.close()


__all__ = ["Persisted", "persist"]
