"""把视频链路的产物组装成文本链路认识的 Prototype。

视频链路只负责“看到什么”（镜头/场/拍/实体图），实体归并、全局判定、章节
字段都交给 ``ExtractionPipeline.refine()``；本模块只做结构转换，不调模型。
"""
from __future__ import annotations

import re
from typing import Any, Mapping, Sequence

from ..extract.model import (
    Alias,
    Beat,
    BeatEntity,
    ManuscriptPlan,
    Entity,
    EpisodePlan,
    Meta,
    Prototype,
    Relation,
    ScenePlan,
)
from ..source.model import SourceBook, SourceChapter, SourcePartition, SourceVolume

_ENTITY_KINDS = {
    "character", "location", "faction", "item", "concept",
    "organization", "creature", "event", "other",
}
_PROFILE_FIELDS = {
    "character": (
        "occupation", "identity", "true_identity", "appearance", "want", "need",
        "wound", "lie", "arc_start", "arc_end", "voice", "verbal_tics", "backstory",
    ),
    "location": ("parent", "kind", "geography", "atmosphere", "rules_note"),
    "faction": ("goal", "resources", "ideology", "rules_text", "leader", "territory"),
}
_ALIAS_TYPES = {
    "formal", "intimate", "mocking", "official", "kinship", "hostile", "nickname",
    "title", "screen_name", "pen_name", "code_name", "misname", "other",
}
_KINSHIP = ("娘", "爹", "爸", "妈", "弟", "妹", "姐", "哥", "嫂", "叔", "婶", "爷", "奶", "儿", "女", "夫", "妻")
_TITLE = ("夫人", "小姐", "少爷", "老爷", "太太", "把头", "掌柜", "大人", "陛下", "公子", "姑娘")


def synthetic_source(title: str, beats: Sequence[Any], batch_count: int) -> SourceBook:
    """给 R6.1/persist 一个最小可用的 SourceBook：一卷、一章、N 个划分。"""
    text = "\n".join(str(getattr(beat, "summary", "") or getattr(beat, "title", "")) for beat in beats)
    if not text:
        text = title
    partitions = tuple(
        SourcePartition(
            index=index,
            chapter_index=0,
            sentence_start=1,
            sentence_end=1,
            start=0,
            end=len(text),
            chars=len(text),
            est_tokens=max(1, len(text) // 2),
        )
        for index in range(max(1, batch_count))
    )
    chapter = SourceChapter(
        index=0,
        number=1,
        title="第1集",
        text=text,
        start=0,
        end=len(text),
        partitions=partitions,
    )
    volume = SourceVolume(index=0, title=title, chapters=(chapter,))
    return SourceBook(
        path=None,
        title=title,
        author=None,
        text=text,
        volumes=(volume,),
        sentences=(),
        partitions=partitions,
    )


def build_prototype(
    graph: Mapping[str, Any],
    beats: Sequence[Any],
    scenes: Sequence[Any],
    *,
    title: str,
    batch_count: int = 1,
) -> Prototype:
    """graph 是 pipeline._entity_stage 归一化后的实体图。"""
    prototype = Prototype(meta=Meta(title=title, kind="script", language="zh"))
    raw_entities = [item for item in (graph.get("entities") or []) if isinstance(item, Mapping)]
    key_by_name: dict[str, str] = {}
    key_by_key: dict[str, str] = {}
    for index, item in enumerate(raw_entities):
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        key = str(item.get("key") or f"e{index + 1}")
        kind = str(item.get("kind") or "other").strip()
        if kind not in _ENTITY_KINDS:
            kind = "other"
        profile = _profile(kind, item.get("profile"))
        entity = Entity(
            key=key,
            kind=kind,
            name=name,
            description=str(item.get("description") or "").strip() or None,
            importance=_clamp(item.get("importance"), 3),
            role=str(item.get("role") or "").strip() or None,
            profile=profile,
        )
        prototype.entities.append(entity)
        key_by_name.setdefault(_norm(name), key)
        key_by_key[key] = key

    alias_seen: set[tuple[str, str, str]] = set()
    for item in raw_entities:
        target_key = key_by_key.get(str(item.get("key") or ""))
        if not target_key:
            continue
        for alias in item.get("aliases") or []:
            if isinstance(alias, str):
                text, alias_type, from_raw = alias.strip(), "", ""
            elif isinstance(alias, Mapping):
                text = str(alias.get("alias") or "").strip()
                alias_type = str(alias.get("type") or "").strip()
                from_raw = str(alias.get("from") or "").strip()
            else:
                continue
            if not text:
                continue
            from_key = key_by_key.get(from_raw) or key_by_name.get(_norm(from_raw))
            if from_key == target_key:
                continue
            marker = (target_key, from_key or "", text)
            if marker in alias_seen:
                continue
            alias_seen.add(marker)
            prototype.aliases.append(
                Alias(
                    key=f"alias:{len(prototype.aliases) + 1}",
                    entity_key=target_key,
                    alias=text,
                    alias_type=_alias_type(alias_type, text),
                    from_key=from_key,
                )
            )

    relation_seen: set[tuple[str, str, str]] = set()
    for index, item in enumerate(graph.get("relations") or []):
        if not isinstance(item, Mapping):
            continue
        source_key = key_by_key.get(str(item.get("from") or "")) or key_by_name.get(_norm(str(item.get("from") or "")))
        target_key = key_by_key.get(str(item.get("to") or "")) or key_by_name.get(_norm(str(item.get("to") or "")))
        if not source_key or not target_key or source_key == target_key:
            continue
        kind = str(item.get("kind") or "其他").strip() or "其他"
        marker = (source_key, target_key, kind)
        if marker in relation_seen:
            continue
        relation_seen.add(marker)
        prototype.relations.append(
            Relation(
                key=str(item.get("key") or f"r{index + 1}"),
                from_key=source_key,
                to_key=target_key,
                kind=kind,
                label=str(item.get("label") or "").strip() or None,
                directed=bool(item.get("directed", True)),
                strength=_clamp(item.get("strength"), 3),
                publicity=str(item.get("publicity") or "public"),
                description=str(item.get("description") or "").strip()
                or f"{kind}关系：{prototype.entity_by_key(source_key).name}—{prototype.entity_by_key(target_key).name}",
            )
        )

    beat_keys: dict[int, str] = {}
    for index, span in enumerate(beats):
        key = f"b{index}"
        beat_keys[index] = key
        scene = scenes[span.scene_start] if 0 <= span.scene_start < len(scenes) else None
        location_name = str(getattr(span, "location_name", "") or getattr(scene, "location_name", "") or "").strip()
        pov_name = str(getattr(span, "pov", "") or getattr(scene, "pov", "") or "").strip()
        story_time = str(getattr(span, "story_time_text", "") or "").strip()
        if not story_time and scene is not None:
            story_time = str(getattr(scene, "time_of_day", "") or "").strip()
        prototype.beats.append(
            Beat(
                key=key,
                ordinal=index + 1,
                title=str(getattr(span, "title", "") or f"拍{index + 1}"),
                summary=str(getattr(span, "summary", "") or ""),
                slugline=str(getattr(scene, "slugline", "") or "") if scene is not None else "",
                int_ext=str(getattr(scene, "int_ext", "") or "") if scene is not None else "",
                time_of_day=str(getattr(scene, "time_of_day", "") or "") if scene is not None else "",
                function_tag=str(getattr(span, "function_tag", "") or "") or None,
                goal=str(getattr(span, "goal", "") or "") or None,
                obstacle=str(getattr(span, "obstacle", "") or "") or None,
                outcome=str(getattr(span, "outcome", "") or "") or None,
                value_from=str(getattr(span, "value_from", "") or "") or None,
                value_to=str(getattr(span, "value_to", "") or "") or None,
                emotion=_int(getattr(span, "emotion", 0), 0),
                tension=_int(getattr(span, "tension", 5), 5),
                story_time_text=story_time or "不定",
                timeline_key="timeline:main",
                location_key=key_by_name.get(_norm(location_name)),
                pov_key=key_by_name.get(_norm(pov_name)),
                chapter_index=0,
                partition_index=0,
                segment_index=0,
            )
        )

    graph_beat_map = {f"b{index}": key for index, key in beat_keys.items()}
    seen_be: set[tuple[str, str]] = set()
    for item in graph.get("beat_entities") or []:
        if not isinstance(item, Mapping):
            continue
        beat_key = str(item.get("beat") or "")
        beat_key = graph_beat_map.get(beat_key, beat_key)
        entity_key = str(item.get("entity") or "")
        if not beat_key or not entity_key:
            continue
        if prototype.entity_by_key(entity_key) is None:
            continue
        marker = (beat_key, entity_key)
        if marker in seen_be:
            continue
        seen_be.add(marker)
        prototype.beat_entities.append(
            BeatEntity(
                beat_key=beat_key,
                entity_key=entity_key,
                role=str(item.get("role") or "actor"),
                appearance=str(item.get("appearance") or "").strip() or None,
                emotion=str(item.get("emotion") or "").strip() or None,
            )
        )

    # 每个拍都必须有地点实体；实体图漏掉时用场的地点补。
    for index, span in enumerate(beats):
        key = beat_keys[index]
        location_name = str(getattr(span, "location_name", "") or "").strip()
        if not location_name:
            for scene_index in range(span.scene_start, span.scene_end + 1):
                if 0 <= scene_index < len(scenes):
                    location_name = str(scenes[scene_index].location_name or "").strip()
                    if location_name:
                        break
        location_key = key_by_name.get(_norm(location_name))
        if not location_key:
            continue
        if any(item.beat_key == key and item.entity_key == location_key for item in prototype.beat_entities):
            continue
        entity = prototype.entity_by_key(location_key)
        appearance = None
        if entity is not None:
            appearance = _format_profile(entity.profile, ("geography", "atmosphere", "kind"))
        prototype.beat_entities.append(
            BeatEntity(beat_key=key, entity_key=location_key, role="location", appearance=appearance or None)
        )

    return prototype


def build_scene_plans(
    prototype: Prototype,
    beats: Sequence[Any],
    scenes: Sequence[Any],
    *,
    volume_index: int = 0,
    chapter_index: int = 0,
) -> list[ScenePlan]:
    """按场写 ScenePlan；场→拍由 BeatSpan 的 scene_start/scene_end 决定。"""
    scene_to_beat: dict[int, int] = {}
    for beat_index, span in enumerate(beats):
        for scene_index in range(span.scene_start, span.scene_end + 1):
            scene_to_beat[scene_index] = beat_index
    plans: list[ScenePlan] = []
    for scene_index, scene in enumerate(scenes):
        beat_index = scene_to_beat.get(scene_index)
        beat = prototype.beats[beat_index] if beat_index is not None and beat_index < len(prototype.beats) else None
        int_ext = str(scene.int_ext or (beat.int_ext if beat else "") or "内外")
        if int_ext not in {"内", "外", "内外"}:
            int_ext = "内外"
        time_of_day = str(scene.time_of_day or (beat.time_of_day if beat else "") or "不定")
        if time_of_day not in {"日", "夜", "晨", "黄昏", "不定"}:
            time_of_day = "不定"
        story_time = str(beat.story_time_text if beat and beat.story_time_text else "") or "不定"
        location_key = beat.location_key if beat else None
        pov_key = beat.pov_key if beat else None
        plans.append(
            ScenePlan(
                beat_key=beat.key if beat else f"b{scene_index}",
                chapter_index=chapter_index,
                volume_index=volume_index,
                ordinal=scene_index + 1,
                slugline=str(scene.slugline or f"{int_ext} {scene.location_name or '未知'} {time_of_day}"),
                int_ext=int_ext,
                time_of_day=time_of_day,
                story_time_text=story_time,
                summary=str(scene.summary or (beat.summary if beat else "") or ""),
                location_key=location_key,
                pov_key=pov_key,
                word_count=0,
                bgm=getattr(scene, "bgm", None),
            )
        )
    return plans


def apply_chapter_overrides(
    prototype: Prototype,
    *,
    title: str,
    episode_no: int,
    episode_title: str | None = None,
) -> None:
    """R6.1 的卷/集结果按视频选项收敛：1 manuscript、1 episode、form=script。"""
    if not prototype.manuscripts:
        prototype.manuscripts.append(
            ManuscriptPlan(volume_index=0, title=title, logline="", form="script", premise="", theme_line="")
        )
    for manuscript in prototype.manuscripts:
        manuscript.form = "script"
        manuscript.title = manuscript.title or title
    if not prototype.episodes:
        prototype.episodes.append(
            EpisodePlan(
                chapter_index=0,
                volume_index=0,
                no=episode_no,
                title=episode_title or f"第{episode_no}集",
                logline="",
                hook="",
                cliffhanger="",
            )
        )
    for episode in prototype.episodes:
        episode.no = episode_no
        episode.title = episode_title or episode.title or f"第{episode_no}集"


# ------------------------------------------------------------------ helpers
def _profile(kind: str, raw: Any) -> dict[str, str]:
    allowed = _PROFILE_FIELDS.get(kind, ())
    if not isinstance(raw, Mapping):
        return {}
    result: dict[str, str] = {}
    for key in allowed:
        value = raw.get(key)
        if value is None:
            continue
        text = str(value).strip()
        if text:
            result[key] = text
    return result


def _format_profile(profile: Mapping[str, str], keys: Sequence[str]) -> str:
    parts = [f"{key}：{profile[key]}" for key in keys if profile.get(key)]
    return "｜".join(parts)


def _alias_type(raw: str, text: str) -> str:
    if raw in _ALIAS_TYPES and raw != "other":
        return raw
    if any(word in text for word in _KINSHIP):
        return "kinship"
    if any(word in text for word in _TITLE):
        return "title"
    if text:
        return "nickname"
    return raw if raw in _ALIAS_TYPES else "other"


def _clamp(value: Any, default: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(1, min(5, number))


def _int(value: Any, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _norm(value: str) -> str:
    return re.sub(r"[\s·・,，。.!！?？:：;；'\"“”‘’()（）\[\]【】]", "", value).casefold()
