"""渲染上下文：故事圣经、DB 状态切片、本集计划。"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..db import StoryDB
from ..errors import RenderError


@dataclass(frozen=True)
class ShotRow:
    ordinal: int
    start_ms: int
    end_ms: int
    time_ms: int
    shot_size: str
    camera_pos: str | None
    camera_mov: str | None
    camera_zoom: str | None
    camera_angle: str | None
    effect: str | None
    description: str | None


@dataclass(frozen=True)
class BeatEntityRow:
    beat_id: int
    beat_ordinal: int | None
    entity_id: int
    name: str
    kind: str
    role: str
    appearance: str | None
    emotion: str | None


@dataclass(frozen=True)
class SceneRow:
    id: int
    ordinal: int
    slugline: str | None
    location_id: int | None
    location_name: str | None
    summary: str | None
    pov_id: int | None
    pov_name: str | None
    beat_ids: tuple[int, ...] = ()
    shots: tuple[ShotRow, ...] = ()
    beat_entities: tuple[BeatEntityRow, ...] = ()


@dataclass(frozen=True)
class EpisodeRow:
    id: int
    no: int
    title: str
    logline: str | None
    hook: str | None
    cliffhanger: str | None
    reversal: str | None = None
    scenes: tuple[SceneRow, ...] = ()
    beat_ids: tuple[int, ...] = ()
    first_ordinal: int | None = None
    last_ordinal: int | None = None
    duration_sec: int | None = None


@dataclass(frozen=True)
class ManuscriptRow:
    id: int
    title: str | None
    logline: str | None
    form: str
    episodes: tuple[EpisodeRow, ...] = ()


def _clip(value: Any, limit: int) -> str:
    text = "" if value is None else str(value).strip()
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def load_manuscripts(db: StoryDB, manuscript_ids: list[int]) -> list[ManuscriptRow]:
    placeholders = ",".join("?" for _ in manuscript_ids)
    manuscripts: dict[int, ManuscriptRow] = {}
    for row in db.execute(
        f"SELECT id, title, logline, form FROM T3_5_manuscript WHERE id IN ({placeholders})",
        tuple(manuscript_ids),
    ):
        manuscripts[int(row["id"])] = ManuscriptRow(
            id=int(row["id"]),
            title=row["title"],
            logline=row["logline"],
            form=str(row["form"]),
        )
    missing = [manuscript_id for manuscript_id in manuscript_ids if manuscript_id not in manuscripts]
    if missing:
        raise RenderError(
            "manuscript 不存在", details={"manuscript_ids": missing}
        )

    beat_ordinals = {
        int(row["id"]): int(row["ordinal"])
        for row in db.execute("SELECT id, ordinal FROM T2_1_beat")
    }
    entity_names = {
        int(row["id"]): str(row["name"])
        for row in db.execute("SELECT id, name FROM T1_2_entity")
    }

    result: list[ManuscriptRow] = []
    for manuscript_id in manuscript_ids:
        manuscript = manuscripts[manuscript_id]
        scene_links: dict[int, list[int]] = {}
        links = db.execute(
            "SELECT sb.scene_id, sb.beat_id FROM T3_3_scene_beat sb JOIN T3_2_scene s ON s.id=sb.scene_id JOIN T3_1_episode e ON e.id=s.episode_id WHERE e.manuscript_id=?",
            (manuscript_id,),
        ).fetchall()
        for row in links:
            scene_links.setdefault(int(row["scene_id"]), []).append(int(row["beat_id"]))

        beat_entities_by_beat: dict[int, list[BeatEntityRow]] = {}
        all_beat_ids = {beat for beats in scene_links.values() for beat in beats}
        if all_beat_ids:
            placeholders = ",".join("?" for _ in all_beat_ids)
            for row in db.execute(
                "SELECT be.beat_id, be.entity_id, be.role, be.appearance, be.emotion, "
                "e.name, e.kind FROM T2_2_beat_entity be "
                "JOIN T1_2_entity e ON e.id=be.entity_id "
                f"WHERE be.beat_id IN ({placeholders}) ORDER BY be.beat_id, be.entity_id",
                tuple(sorted(all_beat_ids)),
            ):
                beat_id = int(row["beat_id"])
                beat_entities_by_beat.setdefault(beat_id, []).append(
                    BeatEntityRow(
                        beat_id=beat_id,
                        beat_ordinal=beat_ordinals.get(beat_id),
                        entity_id=int(row["entity_id"]),
                        name=str(row["name"]),
                        kind=str(row["kind"]),
                        role=str(row["role"]),
                        appearance=row["appearance"],
                        emotion=row["emotion"],
                    )
                )

        episode_rows: dict[int, EpisodeRow] = {}
        for row in db.execute(
            "SELECT id, no, title, logline, hook, cliffhanger, reversal, duration_sec "
            "FROM T3_1_episode WHERE manuscript_id=? ORDER BY no, id",
            (manuscript_id,),
        ):
            episode_rows[int(row["id"])] = EpisodeRow(
                id=int(row["id"]),
                no=int(row["no"]),
                title=str(row["title"]),
                logline=row["logline"],
                hook=row["hook"],
                cliffhanger=row["cliffhanger"],
                reversal=row["reversal"],
                duration_sec=row["duration_sec"],
            )

        shots_by_scene: dict[int, list[ShotRow]] = {}
        has_shot_table = bool(
            db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='T3_4_shot'"
            ).fetchone()
        )
        if has_shot_table:
            for row in db.execute(
                "SELECT sh.scene_id, sh.ordinal, sh.start_ms, sh.end_ms, sh.time_ms, "
                "sh.shot_size, sh.camera_pos, sh.camera_mov, sh.camera_zoom, "
                "sh.camera_angle, sh.effect, sh.description "
                "FROM T3_4_shot sh JOIN T3_2_scene s ON s.id=sh.scene_id JOIN T3_1_episode e ON e.id=s.episode_id "
                "WHERE e.manuscript_id=? ORDER BY sh.scene_id, sh.ordinal",
                (manuscript_id,),
            ):
                shots_by_scene.setdefault(int(row["scene_id"]), []).append(
                    ShotRow(
                        ordinal=int(row["ordinal"]),
                        start_ms=int(row["start_ms"]),
                        end_ms=int(row["end_ms"]),
                        time_ms=int(row["time_ms"]),
                        shot_size=str(row["shot_size"]),
                        camera_pos=row["camera_pos"],
                        camera_mov=row["camera_mov"],
                        camera_zoom=row["camera_zoom"],
                        camera_angle=row["camera_angle"],
                        effect=row["effect"],
                        description=row["description"],
                    )
                )

        scene_rows: dict[int, list[SceneRow]] = {}
        for row in db.execute(
            "SELECT s.id, s.episode_id, s.ordinal, s.slugline, s.location_entity_id, "
            "s.summary, s.pov_entity_id FROM T3_2_scene s JOIN T3_1_episode e ON e.id=s.episode_id "
            "WHERE e.manuscript_id=? ORDER BY s.episode_id, s.ordinal, s.id",
            (manuscript_id,),
        ):
            scene_id = int(row["id"])
            scene_rows.setdefault(int(row["episode_id"]), []).append(
                SceneRow(
                    id=scene_id,
                    ordinal=int(row["ordinal"]),
                    slugline=row["slugline"],
                    location_id=row["location_entity_id"],
                    location_name=entity_names.get(row["location_entity_id"]),
                    summary=row["summary"],
                    pov_id=row["pov_entity_id"],
                    pov_name=entity_names.get(row["pov_entity_id"]),
                    beat_ids=tuple(scene_links.get(scene_id, ())),
                    shots=tuple(shots_by_scene.get(scene_id, ())),
                    beat_entities=tuple(
                        be
                        for beat in scene_links.get(scene_id, ())
                        for be in beat_entities_by_beat.get(beat, ())
                    ),
                )
            )

        episodes: list[EpisodeRow] = []
        for episode in episode_rows.values():
            scenes = tuple(scene_rows.get(episode.id, ()))
            beat_ids = tuple(
                dict.fromkeys(beat for scene in scenes for beat in scene.beat_ids)
            )
            ordinals = [beat_ordinals[beat] for beat in beat_ids if beat in beat_ordinals]
            episodes.append(
                EpisodeRow(
                    id=episode.id,
                    no=episode.no,
                    title=episode.title,
                    logline=episode.logline,
                    hook=episode.hook,
                    cliffhanger=episode.cliffhanger,
                    reversal=episode.reversal,
                    scenes=scenes,
                    beat_ids=beat_ids,
                    first_ordinal=min(ordinals) if ordinals else None,
                    last_ordinal=max(ordinals) if ordinals else None,
                    duration_sec=episode.duration_sec,
                )
            )
        result.append(
            ManuscriptRow(
                id=manuscript.id,
                title=manuscript.title,
                logline=manuscript.logline,
                form=manuscript.form,
                episodes=tuple(episodes),
            )
        )
    return result


def build_story_bible(db: StoryDB) -> str:
    parts: list[str] = []
    meta = db.execute("SELECT * FROM T0_1_meta WHERE id=1").fetchone()
    manuscript = db.execute(
        "SELECT logline, premise, theme_line FROM T3_5_manuscript ORDER BY id LIMIT 1"
    ).fetchone()
    if meta:
        parts.append(
            "# 故事圣经\n"
            f"标题：{meta['title']}\n"
            f"体裁：{meta['kind']}\n"
            f"一句话：{(manuscript['logline'] if manuscript else None) or '-'}\n"
            f"前提：{_clip(manuscript['premise'] if manuscript else None, 500) or '-'}\n"
            f"主题线：{(manuscript['theme_line'] if manuscript else None) or '-'}"
        )

    aliases: dict[int, list[str]] = {}
    for row in db.execute("SELECT target_entity_id, alias FROM T1_3_alias"):
        aliases.setdefault(int(row["target_entity_id"]), []).append(str(row["alias"]))

    characters = db.execute(
        "SELECT e.id, e.name, e.description, e.importance, "
        "p.role, p.occupation, p.identity, p.true_identity, p.appearance, "
        "p.want, p.need, p.wound, p.lie, p.arc_start, p.arc_end, p.voice, p.verbal_tics "
        "FROM T1_2_entity e LEFT JOIN T1_4_character_profile p ON p.entity_id=e.id "
        "WHERE e.kind='character' ORDER BY e.importance DESC, e.id LIMIT 20"
    ).fetchall()
    if characters:
        lines = ["## 人物"]
        for row in characters:
            alias_text = "、".join(aliases.get(int(row["id"]), []))
            lines.append(
                f"- {row['name']}"
                + (f"（{row['role']}）" if row["role"] else "")
                + f"：{_clip(row['description'], 180) or '-'}"
                + (f"；别名：{alias_text}" if alias_text else "")
                + (f"；身份：{_clip(row['identity'], 80)}" if row["identity"] else "")
                + (f"；真身份：{_clip(row['true_identity'], 80)}" if row["true_identity"] else "")
                + (f"；职业：{_clip(row['occupation'], 60)}" if row["occupation"] else "")
                + (f"；外貌：{_clip(row['appearance'], 140)}" if row["appearance"] else "")
                + (f"；想要：{_clip(row['want'], 120)}" if row["want"] else "")
                + (f"；需要：{_clip(row['need'], 120)}" if row["need"] else "")
                + (f"；创伤：{_clip(row['wound'], 120)}" if row["wound"] else "")
                + (f"；谎言：{_clip(row['lie'], 120)}" if row["lie"] else "")
                + (f"；弧光：{_clip(row['arc_start'], 80)}→{_clip(row['arc_end'], 80)}"
                   if row["arc_start"] or row["arc_end"] else "")
                + (f"；口吻：{_clip(row['voice'], 100)}" if row["voice"] else "")
                + (f"；口癖：{_clip(row['verbal_tics'], 60)}" if row["verbal_tics"] else "")
            )
        parts.append("\n".join(lines))

    others = db.execute(
        "SELECT e.kind, e.name, e.description, e.importance, "
        "lp.geography, lp.atmosphere FROM T1_2_entity e "
        "LEFT JOIN T1_5_location_profile lp ON lp.entity_id=e.id "
        "WHERE e.kind <> 'character' ORDER BY e.importance DESC, e.id LIMIT 20"
    ).fetchall()
    if others:
        parts.append(
            "## 地点/物品/组织\n"
            + "\n".join(
                f"- [{row['kind']}] {row['name']}：{_clip(row['description'], 160) or '-'}"
                + (f"；地理：{_clip(row['geography'], 100)}" if row["geography"] else "")
                + (f"；气氛：{_clip(row['atmosphere'], 100)}" if row["atmosphere"] else "")
                for row in others
            )
        )

    relations = db.execute(
        "SELECT a.name AS a, b.name AS b, r.kind, r.label, r.description "
        "FROM T1_7_relation r JOIN T1_2_entity a ON a.id=r.from_entity_id "
        "JOIN T1_2_entity b ON b.id=r.to_entity_id ORDER BY r.strength DESC, r.id LIMIT 30"
    ).fetchall()
    if relations:
        parts.append(
            "## 关系\n"
            + "\n".join(
                f"- {row['a']} → {row['b']}（{row['kind']}"
                + (f"/{row['label']}" if row["label"] else "")
                + "）"
                for row in relations
            )
        )

    rules = db.execute(
        "SELECT name, statement, limits, cost FROM T1_8_world_rule LIMIT 10"
    ).fetchall()
    if rules:
        parts.append(
            "## 世界规则\n"
            + "\n".join(
                f"- {row['name']}：{_clip(row['statement'], 220)}"
                + (f"；限制：{_clip(row['limits'], 80)}" if row["limits"] else "")
                + (f"；代价：{_clip(row['cost'], 80)}" if row["cost"] else "")
                for row in rules
            )
        )

    themes = db.execute("SELECT name, statement, motif FROM T1_10_theme LIMIT 5").fetchall()
    if themes:
        parts.append(
            "## 主题\n"
            + "\n".join(
                f"- {row['name']}：{_clip(row['statement'], 180) or '-'}"
                + (f"；母题：{_clip(row['motif'], 80)}" if row["motif"] else "")
                for row in themes
            )
        )

    plotlines = db.execute(
        "SELECT name, kind, premise FROM T1_9_plotline ORDER BY kind, id LIMIT 12"
    ).fetchall()
    if plotlines:
        parts.append(
            "## 情节线\n"
            + "\n".join(
                f"- {row['name']}（{row['kind']}）："
                f"{_clip(row['premise'], 200) or '-'}"
                for row in plotlines
            )
        )

    foreshadows = db.execute(
        "SELECT f.subject, f.kind, f.importance, b.ordinal AS planted_ordinal "
        "FROM T2_4_foreshadow f LEFT JOIN T2_8_foreshadow_beat fb "
        "ON fb.foreshadow_id=f.id AND fb.status='planted' "
        "LEFT JOIN T2_1_beat b ON b.id=fb.beat_id ORDER BY b.ordinal, f.id LIMIT 15"
    ).fetchall()
    if foreshadows:
        parts.append(
            "## 伏笔\n"
            + "\n".join(
                f"- {row['subject']}（{row['kind']}，强度 {row['importance']}"
                + (f"，第 {row['planted_ordinal']} 拍埋下" if row["planted_ordinal"] else "")
                + "）"
                for row in foreshadows
            )
        )

    return _clip("\n\n".join(parts), 7000)


def _facts_at(db: StoryDB, episode: EpisodeRow) -> dict[str, Any]:
    first = episode.first_ordinal
    last = episode.last_ordinal
    rows = db.execute(
        "SELECT f.id, f.statement, f.kind, f.reader_reveal_beat_id, "
        "b.ordinal AS reveal_ordinal FROM T2_5_fact f "
        "LEFT JOIN T2_1_beat b ON b.id=f.reader_reveal_beat_id ORDER BY f.id"
    ).fetchall()
    revealed: list[dict[str, Any]] = []
    to_reveal: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []
    beat_set = set(episode.beat_ids)
    for row in rows:
        ordinal = row["reveal_ordinal"]
        item = {
            "fact_id": int(row["id"]),
            "statement": row["statement"],
            "kind": row["kind"],
            "reveal_ordinal": ordinal,
        }
        if first is not None and ordinal is not None and ordinal < first:
            revealed.append(item)
        elif int(row["reader_reveal_beat_id"]) in beat_set:
            to_reveal.append(item)
        else:
            pending.append(item)
    return {
        "revealed": revealed[:20],
        "to_reveal": to_reveal[:20],
        "pending": pending[:20],
    }


def _knowledge_at_start(db: StoryDB, episode: EpisodeRow) -> list[dict[str, Any]]:
    if episode.first_ordinal is None:
        return []
    rows = db.execute(
        "SELECT k.fact_id, k.entity_id, e.name AS entity, f.statement, k.state, "
        "k.since_beat_id, b.ordinal AS since_ordinal "
        "FROM T2_6_knowledge k JOIN T1_2_entity e ON e.id=k.entity_id "
        "JOIN T2_5_fact f ON f.id=k.fact_id JOIN T2_1_beat b ON b.id=k.since_beat_id "
        "WHERE b.ordinal <= ? ORDER BY b.ordinal DESC, k.id DESC",
        (episode.first_ordinal,),
    ).fetchall()
    seen: set[tuple[int, int]] = set()
    result: list[dict[str, Any]] = []
    for row in rows:
        key = (int(row["fact_id"]), int(row["entity_id"]))
        if key in seen:
            continue
        seen.add(key)
        result.append(
            {
                "entity": row["entity"],
                "fact": row["statement"],
                "state": row["state"],
                "since_ordinal": row["since_ordinal"],
            }
        )
    return result[:25]


def _state_at_start(db: StoryDB, episode: EpisodeRow) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    if episode.first_ordinal is None:
        return [], []
    rows = db.execute(
        "SELECT s.entity_id, e.name AS entity, s.field, s.old_value, s.new_value, "
        "s.cause, s.beat_id, b.ordinal "
        "FROM T2_7_state_change s JOIN T1_2_entity e ON e.id=s.entity_id "
        "JOIN T2_1_beat b ON b.id=s.beat_id WHERE b.ordinal < ? "
        "ORDER BY b.ordinal DESC, s.id DESC",
        (episode.first_ordinal,),
    ).fetchall()
    seen: set[tuple[int, str]] = set()
    at_start: list[dict[str, Any]] = []
    for row in rows:
        key = (int(row["entity_id"]), str(row["field"]))
        if key in seen:
            continue
        seen.add(key)
        at_start.append(
            {
                "entity": row["entity"],
                "field": row["field"],
                "old": row["old_value"],
                "new": row["new_value"],
                "cause": row["cause"],
                "ordinal": row["ordinal"],
            }
        )
    in_episode_rows = db.execute(
        "SELECT s.entity_id, e.name AS entity, s.field, s.old_value, s.new_value, "
        "s.cause, b.ordinal FROM T2_7_state_change s "
        "JOIN T1_2_entity e ON e.id=s.entity_id JOIN T2_1_beat b ON b.id=s.beat_id "
        "WHERE b.ordinal BETWEEN ? AND ? ORDER BY b.ordinal, s.id",
        (episode.first_ordinal, episode.last_ordinal),
    ).fetchall()
    in_episode = [
        {
            "entity": row["entity"],
            "field": row["field"],
            "old": row["old_value"],
            "new": row["new_value"],
            "cause": row["cause"],
            "ordinal": row["ordinal"],
        }
        for row in in_episode_rows
    ]
    return at_start[:25], in_episode[:25]


def _foreshadows(db: StoryDB, episode: EpisodeRow) -> dict[str, Any]:
    rows = db.execute(
        "SELECT f.id, f.subject, f.kind, f.importance, fb.status, fb.beat_id, "
        "b.ordinal FROM T2_4_foreshadow f JOIN T2_8_foreshadow_beat fb "
        "ON fb.foreshadow_id=f.id JOIN T2_1_beat b ON b.id=fb.beat_id "
        "ORDER BY b.ordinal, f.id"
    ).fetchall()
    by_id: dict[int, dict[str, Any]] = {}
    for row in rows:
        item = by_id.setdefault(
            int(row["id"]),
            {
                "subject": row["subject"],
                "kind": row["kind"],
                "importance": int(row["importance"]),
                "events": [],
            },
        )
        item["events"].append(
            {"status": row["status"], "ordinal": int(row["ordinal"]), "beat_id": int(row["beat_id"])}
        )
    first = episode.first_ordinal
    in_play: list[dict[str, Any]] = []
    planned_pay: list[dict[str, Any]] = []
    for item in by_id.values():
        planted = [event for event in item["events"] if event["status"] == "planted"]
        paid = [
            event
            for event in item["events"]
            if event["status"] in {"paid", "subverted"}
        ]
        if planted and first is not None and min(event["ordinal"] for event in planted) <= first:
            if not paid or min(event["ordinal"] for event in paid) > first:
                in_play.append(item)
        for event in paid:
            if event["beat_id"] in episode.beat_ids:
                planned_pay.append({**item, "payoff": event})
    return {"in_play": in_play[:15], "planned_payoff": planned_pay[:10]}


def _relations(db: StoryDB, episode: EpisodeRow) -> list[dict[str, Any]]:
    if episode.first_ordinal is None:
        return []
    rows = db.execute(
        "SELECT r.id, a.name AS a, b.name AS b, r.kind, r.label, rb.status, "
        "bt.ordinal FROM T1_7_relation r "
        "JOIN T1_2_entity a ON a.id=r.from_entity_id "
        "JOIN T1_2_entity b ON b.id=r.to_entity_id "
        "JOIN T2_9_relation_beat rb ON rb.relation_id=r.id "
        "JOIN T2_1_beat bt ON bt.id=rb.beat_id ORDER BY bt.ordinal, r.id"
    ).fetchall()
    by_relation: dict[int, dict[str, Any]] = {}
    for row in rows:
        item = by_relation.setdefault(
            int(row["id"]),
            {
                "from": row["a"],
                "to": row["b"],
                "kind": row["kind"],
                "label": row["label"],
                "start": None,
                "end": None,
            },
        )
        if row["status"] == "start":
            item["start"] = int(row["ordinal"])
        elif row["status"] == "end":
            item["end"] = int(row["ordinal"])
    result = []
    for item in by_relation.values():
        start = item["start"]
        end = item["end"]
        if start is not None and start <= episode.first_ordinal and (end is None or end > episode.first_ordinal):
            result.append(item)
    return result[:25]


def build_episode_payload(
    db: StoryDB,
    manuscript: ManuscriptRow,
    episode: EpisodeRow,
    *,
    user_prompt: str,
    story_bible: str,
    story_so_far: str,
    previous_tail: str,
    target_words: int | None,
) -> dict[str, Any]:
    facts = _facts_at(db, episode)
    knowledge = _knowledge_at_start(db, episode)
    state_at_start, state_in_episode = _state_at_start(db, episode)
    foreshadows = _foreshadows(db, episode)
    relations = _relations(db, episode)
    scenes = [
        {
            "scene_id": scene.id,
            "ordinal": scene.ordinal,
            "slugline": scene.slugline,
            "location": scene.location_name,
            "pov": scene.pov_name,
            "summary": scene.summary,
            "beat_ids": list(scene.beat_ids),
            "beat_entities": [
                {
                    "beat_id": item.beat_id,
                    "beat_ordinal": item.beat_ordinal,
                    "name": item.name,
                    "kind": item.kind,
                    "role": item.role,
                    "appearance": item.appearance,
                    "emotion": item.emotion,
                }
                for item in scene.beat_entities
            ],
            "shots": [
                {
                    "label": f"{scene.ordinal}-{shot.ordinal}",
                    "ordinal": shot.ordinal,
                    "start_ms": shot.start_ms,
                    "end_ms": shot.end_ms,
                    "time_ms": shot.time_ms,
                    "shot_size": shot.shot_size,
                    "camera_pos": shot.camera_pos,
                    "camera_mov": shot.camera_mov,
                    "camera_zoom": shot.camera_zoom,
                    "camera_angle": shot.camera_angle,
                    "effect": shot.effect,
                    "description": shot.description,
                }
                for shot in scene.shots
            ],
        }
        for scene in episode.scenes
    ]
    return {
        "user_prompt": user_prompt,
        "story_bible": story_bible,
        "episode": {
            "no": episode.no,
            "title": episode.title,
            "logline": episode.logline,
            "hook": episode.hook,
            "cliffhanger": episode.cliffhanger,
            "reversal": episode.reversal,
            "duration_sec": episode.duration_sec,
            "target_words": target_words,
            "scenes": scenes,
        },
        "db_state": {
            "facts_revealed": facts["revealed"],
            "facts_to_reveal": facts["to_reveal"],
            "facts_pending": facts["pending"],
            "knowledge_at_start": knowledge,
            "state_at_start": state_at_start,
            "state_in_episode": state_in_episode,
            "foreshadows": foreshadows,
            "relations_at_start": relations,
        },
        "story_so_far": story_so_far,
        "previous_tail": previous_tail,
    }


__all__ = [
    "BeatEntityRow",
    "ManuscriptRow",
    "EpisodeRow",
    "SceneRow",
    "build_episode_payload",
    "build_story_bible",
    "load_manuscripts",
]
