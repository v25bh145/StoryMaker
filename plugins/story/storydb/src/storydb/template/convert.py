"""把模板/实例化的 LLM 输出转成内部 Prototype。

LLM 只提供语义内容；key、ordinal、外键和落库由这里与 persist 负责。
"""
from __future__ import annotations

import re
from difflib import SequenceMatcher
from typing import Any

from ..errors import TemplateValidationError
from ..extract.model import (
    Alias,
    AliasEvent,
    Beat,
    BeatEdge,
    BeatEntity,
    BeatPlotline,
    Entity,
    Fact,
    Foreshadow,
    ForeshadowEvent,
    KnowledgeCandidate,
    Meta,
    Plotline,
    Prototype,
    Relation,
    RelationEvent,
    StateChangeCandidate,
    Theme,
    Timeline,
    WorldRule,
)


ENTITY_KINDS = {
    "character",
    "location",
    "faction",
    "item",
    "concept",
    "organization",
    "creature",
    "event",
    "other",
}
EDGE_KINDS = {"causes", "enables", "blocks", "prevents", "echoes"}
FORESHADOW_KINDS = {
    "mystery",
    "character_secret",
    "world_mystery",
    "relationship_tension",
    "prophecy",
    "chekhov_gun",
    "unfinished_business",
    "hidden_identity",
    "other",
}
ALIAS_TYPES = {
    "formal",
    "intimate",
    "mocking",
    "official",
    "kinship",
    "hostile",
    "nickname",
    "title",
    "screen_name",
    "pen_name",
    "code_name",
    "misname",
    "other",
}
RELATION_EVENT_STATUSES = {"start", "changed", "end"}
ALIAS_EVENT_STATUSES = {"start", "end"}
FACT_KINDS = {"identity", "secret", "event", "ability", "relationship", "world", "possession"}
KNOWLEDGE_STATES = {"knows", "suspects", "unaware", "misled"}
STATE_CHANGE_FIELDS = {
    "status",
    "location",
    "identity",
    "ability",
    "possession",
    "appearance",
    "affiliation",
}
TIMELINE_KINDS = {
    "main",
    "flashback",
    "reincarnation",
    "parallel",
    "dream",
    "simulation",
}


def _text(value: Any, default: str = "") -> str:
    if value is None:
        return default
    return str(value).strip()


def _required_text(value: Any, label: str) -> str:
    text = _text(value)
    if not text:
        raise TemplateValidationError(f"{label} 不能为空")
    return text


def _required_int(
    value: Any, label: str, *, low: int | None = None, high: int | None = None
) -> int:
    if value is None:
        raise TemplateValidationError(f"{label} 不能为空")
    return _int(value, 0, low=low, high=high)


def _int(value: Any, default: int, *, low: int | None = None, high: int | None = None) -> int:
    # 缺省字段用 default；LLM 偶尔显式给 null，也按缺省处理。
    try:
        number = default if value is None else int(value)
    except (TypeError, ValueError) as exc:
        raise TemplateValidationError(f"需要整数，得到 {value!r}") from exc
    if low is not None:
        number = max(low, number)
    if high is not None:
        number = min(high, number)
    return number


def _bool(value: Any, default: bool | None = None) -> bool:
    if value is None:
        if default is None:
            raise TemplateValidationError("需要布尔值，得到 None")
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in {"true", "1", "yes", "y", "是", "有向"}:
        return True
    if text in {"false", "0", "no", "n", "否", "无向"}:
        return False
    if default is not None:
        return default
    raise TemplateValidationError(f"需要布尔值，得到 {value!r}")


def _list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _enum(value: Any, allowed: set[str], default: str, label: str) -> str:
    text = _text(value, default)
    if text not in allowed:
        raise TemplateValidationError(f"非法{label}：{text}")
    return text


def prototype_from_output(data: dict[str, Any], *, template: bool = False) -> Prototype:
    """转换 LLM 输出；`template=True` 时强制 kind=template，并清空模板不承载的字段。"""
    meta_raw = _dict(data.get("meta"))
    kind = "template" if template else _required_text(meta_raw.get("kind"), "meta.kind")
    if kind not in {
        "novel",
        "short_story",
        "script",
        "treatment",
        "outline",
        "synopsis",
        "template",
    }:
        raise TemplateValidationError(f"非法作品形态：{kind}")
    meta = Meta(
        title="" if template else _required_text(meta_raw.get("title"), "meta.title"),
        kind=kind,
        language=_text(meta_raw.get("language")) if template else _required_text(
            meta_raw.get("language"), "meta.language"
        ),
    )

    entities: list[Entity] = []
    keys: dict[str, str] = {}
    names: dict[str, str] = {}
    character_alias_rows: list[tuple[str, Any]] = []

    def add_entity(
        raw: dict[str, Any],
        *,
        kind: str,
        index: int,
        profile_keys: set[str] | None = None,
    ) -> None:
        key = _text(raw.get("key"), f"e{index}")
        name = _text(raw.get("name"))
        if not name:
            raise TemplateValidationError(f"实体 #{index} 缺少 name")
        if key in keys or name in names:
            raise TemplateValidationError(f"实体 key/name 重复：{key}/{name}")
        entity_kind = kind if kind else _required_text(raw.get("kind"), f"实体 #{index} 的 kind")
        if entity_kind not in ENTITY_KINDS:
            raise TemplateValidationError(f"非法实体 kind：{entity_kind}")
        profile = dict(_dict(raw.get("profile")))
        for field in profile_keys or set():
            if field in raw and raw[field] is not None:
                profile[field] = raw[field]
        role = _text(raw.get("role")) or None
        if role:
            profile["role"] = role
        entity = Entity(
            key=key,
            kind=entity_kind,
            name=name,
            description=None if template else _required_text(
                raw.get("description"), f"实体 #{index} 的 description"
            ),
            importance=_int(raw.get("importance"), 3, low=1, high=5)
            if template
            else _required_int(raw.get("importance"), f"实体 #{index} 的 importance", low=1, high=5),
            role=role,
            profile=profile,
        )
        entities.append(entity)
        keys[key] = key
        names[name] = key
        if entity_kind == "character" and not template:
            for alias_raw in _list(raw.get("aliases")):
                character_alias_rows.append((key, alias_raw))

    for index, raw in enumerate(_list(data.get("characters")), 1):
        add_entity(
            _dict(raw),
            kind="character",
            index=index,
            profile_keys={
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
            },
        )
    for index, raw in enumerate(_list(data.get("entities")), 1):
        add_entity(_dict(raw), kind="", index=100 + index)

    def resolve(value: Any) -> str:
        ref = _text(value)
        if ref in keys:
            return keys[ref]
        if ref in names:
            return names[ref]
        raise TemplateValidationError(f"引用不存在的实体：{ref!r}")

    def resolve_optional(value: Any) -> str | None:
        ref = _text(value)
        if not ref:
            return None
        return resolve(ref)

    alias_targets: dict[str, set[str]] = {}
    if not template:
        for entity_key, raw in character_alias_rows:
            item = _dict(raw)
            alias = _text(item.get("alias") or item.get("name")) if item else _text(raw)
            if alias:
                alias_targets.setdefault(alias, set()).add(entity_key)
        for raw in _list(data.get("aliases")):
            item = _dict(raw)
            ref = _text(item.get("target") or item.get("entity"))
            entity_key = keys.get(ref) or names.get(ref)
            alias = _text(item.get("alias"))
            if entity_key and alias:
                alias_targets.setdefault(alias, set()).add(entity_key)

    def resolve_about(value: Any) -> str | None:
        if isinstance(value, list):
            for candidate in value:
                try:
                    return resolve(_text(candidate))
                except TemplateValidationError:
                    continue
            return None
        return resolve_optional(value)

    # 地点/组织的 profile 里可能有指向其他实体的字段；统一转成 key。
    for entity in entities:
        profile = entity.profile
        for field in ("parent", "leader", "territory"):
            ref = _text(profile.get(field))
            if ref and ref in names:
                profile[field] = names[ref]

    plotlines: list[Plotline] = []
    plotline_keys: dict[str, str] = {}
    plotline_names: dict[str, str] = {}
    for index, raw in enumerate(_list(data.get("plotlines")), 1):
        item = _dict(raw)
        key = _text(item.get("key"), f"p{index}")
        name = _text(item.get("name"))
        if not name:
            raise TemplateValidationError(f"情节线 #{index} 缺少 name")
        kind = _text(item.get("kind"), "sub") if template else _required_text(
            item.get("kind"), f"情节线 #{index} 的 kind"
        )
        if kind not in {"main", "sub", "romance", "revenge", "mystery", "growth", "other"}:
            raise TemplateValidationError(f"非法情节线 kind：{kind}")
        if key in plotline_keys or name in plotline_names:
            raise TemplateValidationError(f"情节线 key/name 重复：{key}/{name}")
        plotlines.append(
            Plotline(
                key=key,
                name=name,
                kind=kind,
                description=None if template else (_text(item.get("premise") or item.get("description")) or None),
            )
        )
        plotline_keys[key] = key
        plotline_names[name] = key

    def resolve_plotline(value: Any) -> str:
        ref = _text(value)
        if ref in plotline_keys:
            return plotline_keys[ref]
        if ref in plotline_names:
            return plotline_names[ref]
        raise TemplateValidationError(f"引用不存在的情节线：{ref!r}")

    timelines: list[Timeline] = []
    timeline_keys: dict[str, str] = {}
    timeline_names: dict[str, str] = {}
    for index, raw in enumerate(_list(data.get("timelines")), 1):
        item = _dict(raw)
        key = _text(item.get("key"), f"t{index}")
        name = _text(item.get("name"))
        if not name:
            raise TemplateValidationError(f"时间线 #{index} 缺少 name")
        if key in timeline_keys or name in timeline_names:
            raise TemplateValidationError(f"时间线 key/name 重复：{key}/{name}")
        kind = _text(item.get("kind"), "main") if template else _required_text(
            item.get("kind"), f"时间线 #{index} 的 kind"
        )
        if kind not in TIMELINE_KINDS:
            raise TemplateValidationError(f"非法时间线 kind：{kind}")
        timelines.append(
            Timeline(
                key=key,
                name=name,
                kind=kind,
                description=None if template else (_required_text(
                    item.get("description") or item.get("anchor_note"),
                    f"时间线 #{index} 的 description",
                )),
            )
        )
        timeline_keys[key] = key
        timeline_names[name] = key

    def ensure_timeline(value: Any) -> str | None:
        ref = _text(value)
        if not ref:
            return None
        if ref in timeline_keys:
            return timeline_keys[ref]
        if ref in timeline_names:
            return timeline_names[ref]
        raise TemplateValidationError(f"引用不存在的时间线：{ref!r}")

    def resolve_beat_entities(value: Any, field: str) -> list[str]:
        text = _text(value)
        if not text:
            return []
        key = find_entity(text)
        if key:
            return [key]
        parts = [part.strip() for part in re.split(r"[和与、/／]", _clean_ref(text)) if part.strip()]
        if len(parts) > 1:
            resolved = [find_entity(part) for part in parts]
            if all(resolved):
                return list(dict.fromkeys(key for key in resolved if key is not None))
        key = resolve_reference(text, "人物", field)
        return [key] if key else []

    beats: list[Beat] = []
    beat_by_ordinal: dict[int, Beat] = {}
    used_time_orders: set[int] = set()
    for index, raw in enumerate(_list(data.get("beats")), 1):
        item = _dict(raw)
        ordinal = _int(item.get("ordinal"), index, low=1)
        if ordinal in beat_by_ordinal:
            raise TemplateValidationError(f"拍 ordinal 重复：{ordinal}")
        order = (
            _int(item.get("story_time_order"), ordinal, low=1)
            if template
            else _required_int(
                item.get("story_time_order"), f"拍 {ordinal} 的 story_time_order", low=1
            )
        )
        if order in used_time_orders:
            raise TemplateValidationError(f"story_time_order 重复：{order}")
        used_time_orders.add(order)
        beat = Beat(
            key=f"b{ordinal}",
            ordinal=ordinal,
            title=_required_text(item.get("title"), f"拍 {ordinal} 的 title"),
            summary=_required_text(item.get("summary"), f"拍 {ordinal} 的 summary"),
            function_tag=_text(item.get("function_tag")) or None,
            goal=_text(item.get("goal")) or None,
            obstacle=_text(item.get("obstacle")) or None,
            outcome=_text(item.get("outcome")) or None,
            value_from=_text(item.get("value_from")) or None,
            value_to=_text(item.get("value_to")) or None,
            emotion=_int(item.get("emotion"), 0, low=-5, high=5)
            if template
            else _required_int(item.get("emotion"), f"拍 {ordinal} 的 emotion", low=-5, high=5),
            tension=_int(item.get("tension"), 5, low=0, high=10)
            if template
            else _required_int(item.get("tension"), f"拍 {ordinal} 的 tension", low=0, high=10),
            story_time_text=_text(item.get("story_time_text")) or None,
            story_time_order=order,
            timeline_key=ensure_timeline(
                item.get("timeline") if template else _required_text(item.get("timeline"), f"拍 {ordinal}.timeline")
            ),
            location_key=None,
            pov_key=None,
        )
        beats.append(beat)
        beat_by_ordinal[ordinal] = beat
    beat_by_key = {beat.key: beat for beat in beat_by_ordinal.values()}

    def _clean_ref(value: Any) -> str:
        text = _text(value)
        return re.sub(r"[（(][^）)]*[）)]", "", text).strip()

    def find_entity(name: str) -> str | None:
        for candidate in (name, _clean_ref(name)):
            if key := keys.get(candidate) or names.get(candidate):
                return key
            targets = alias_targets.get(candidate, set())
            if len(targets) == 1:
                return next(iter(targets))
        return None

    def resolve_reference(value: Any, label: str, field: str) -> str | None:
        name = _text(value)
        if not name:
            return None
        if key := find_entity(name):
            return key
        if len(alias_targets.get(name, ())) > 1:
            raise TemplateValidationError(f"{field} 的别名 {name!r} 指向多个实体，请使用实体 key")
        raise TemplateValidationError(
            f"{field} 引用不存在的{label}：{name!r}。请使用已声明的实体 key，"
            "或先在 characters/entities 中补齐定义"
        )

    def resolve_named_entity(
        name: str, label: str, field: str, *, kind: str, description: str
    ) -> str | None:
        if key := find_entity(name):
            return key
        # Named places and alias participants already occur in the narrative.
        # Missing keys and aliases with multiple targets still require repair.
        is_name = len(name) >= 2 and any(char.isalpha() for char in name) and (
            " " in name or not name.isascii()
        )
        if template or not is_name or len(alias_targets.get(_clean_ref(name), ())) > 1:
            return resolve_reference(name, label, field)
        index = len(entities) + 101
        while f"e{index}" in keys or f"e{index}" in names:
            index += 1
        add_entity(
            {"name": name, "description": description[:180], "importance": 2},
            kind=kind,
            index=index,
        )
        return names[name]

    def resolve_beat(value: Any) -> str:
        try:
            ordinal = int(value)
        except (TypeError, ValueError) as exc:
            raise TemplateValidationError(f"拍引用必须是 ordinal：{value!r}") from exc
        beat = beat_by_ordinal.get(ordinal)
        if beat is None:
            raise TemplateValidationError(f"引用不存在的拍：{ordinal}")
        return beat.key

    def resolve_beat_optional(value: Any) -> str | None:
        if value is None or _text(value) == "":
            return None
        return resolve_beat(value)

    beat_entities: list[BeatEntity] = []
    beat_plotlines: list[BeatPlotline] = []
    for raw in _list(data.get("beats")):
        item = _dict(raw)
        beat = beat_by_ordinal[_int(item.get("ordinal"), 0, low=1)]
        location = item.get("location")
        pov = item.get("pov")
        field = f"拍 {beat.ordinal}"
        if not template:
            location = _required_text(location, f"{field}.location")
            pov = _required_text(pov, f"{field}.pov")
        if location:
            beat.location_key = resolve_named_entity(
                _text(location), "地点", f"{field}.location", kind="location",
                description=f"首次出现于《{beat.title}》。{beat.summary}",
            )
        if pov:
            beat.pov_key = resolve_reference(pov, "人物", f"{field}.pov")
        seen_entities: set[tuple[str, str]] = set()
        for ref_index, ref in enumerate(_list(item.get("characters"))):
            ref_field = f"{field}.characters[{ref_index}]"
            if isinstance(ref, str):
                ref_keys, role = resolve_beat_entities(ref, ref_field), "actor"
            else:
                entry = _dict(ref)
                ref_keys = resolve_beat_entities(entry.get("key") or entry.get("name"), ref_field)
                role = _text(entry.get("role"), "actor")
            if role not in {"actor", "witness", "mentioned"}:
                raise TemplateValidationError(f"非法 beat_entity role：{role}")
            for entity_key in ref_keys:
                marker = (entity_key, role)
                if marker in seen_entities:
                    continue
                seen_entities.add(marker)
                beat_entities.append(BeatEntity(beat.key, entity_key, role))
        seen_plotlines: set[str] = set()
        for ref in _list(item.get("plotlines")):
            if isinstance(ref, str):
                plotline_key, meaning = resolve_plotline(ref), ""
            else:
                entry = _dict(ref)
                plotline_key = resolve_plotline(entry.get("key") or entry.get("name"))
                meaning = _text(entry.get("meaning"))
            if plotline_key in seen_plotlines:
                continue
            seen_plotlines.add(plotline_key)
            beat_plotlines.append(BeatPlotline(beat.key, plotline_key, meaning))

    # 别名：人物内嵌的 aliases + 顶层 aliases；事件可以来自 aliases.start/end 或 alias_beats。
    aliases: list[Alias] = []
    alias_by_target: dict[tuple[str, str], str] = {}
    alias_by_text: dict[str, str] = {}
    pending_alias_events: list[tuple[str, int, str, str]] = []
    if not template:
        def add_alias(
            entity_key: str,
            alias_raw: Any,
            *,
            default_type: str = "nickname",
        ) -> str | None:
            if isinstance(alias_raw, str):
                text, alias_type, from_ref = _text(alias_raw), default_type, ""
                start = end = None
                note = ""
            else:
                item = _dict(alias_raw)
                text = _text(item.get("alias") or item.get("name"))
                alias_type = (
                    _text(item.get("type"), default_type)
                    if template
                    else _required_text(item.get("type"), f"别名 {text!r} 的 type")
                )
                from_ref = item.get("from")
                start = item.get("start_beat")
                end = item.get("end_beat")
                note = _text(item.get("note"))
            if not text:
                return None
            if alias_type not in ALIAS_TYPES:
                raise TemplateValidationError(f"别名 {text!r} 的 type 不合法：{alias_type!r}")
            target_name = next((e.name for e in entities if e.key == entity_key), "")
            if text == target_name:
                return None
            marker = (entity_key, text)
            if marker in alias_by_target:
                return alias_by_target[marker]
            from_key = resolve_named_entity(
                _text(from_ref), "称呼者", f"别名 {text!r}.from", kind="other",
                description=f"用「{text}」称呼{target_name}。",
            )
            key = f"a{len(aliases) + 1}"
            aliases.append(
                Alias(
                    key=key,
                    entity_key=entity_key,
                    alias=text,
                    alias_type=alias_type,
                    from_key=from_key,
                )
            )
            alias_by_target[marker] = key
            alias_by_text.setdefault(text, key)
            if start is not None:
                pending_alias_events.append(
                    (key, _required_int(start, f"别名 {text!r} 的 start_beat", low=1), "start", _required_text(note, f"别名 {text!r} 的 start meaning"))
                )
            if end is not None:
                pending_alias_events.append(
                    (key, _required_int(end, f"别名 {text!r} 的 end_beat", low=1), "end", _required_text(note, f"别名 {text!r} 的 end meaning"))
                )
            return key

        for entity_key, alias_raw in character_alias_rows:
            add_alias(entity_key, alias_raw)

        for index, raw in enumerate(_list(data.get("aliases"))):
            item = _dict(raw)
            target_ref = item.get("target") or item.get("entity")
            if not target_ref:
                continue
            target_key = resolve_named_entity(
                _text(target_ref), "实体", f"aliases[{index}].target", kind="other",
                description=f"在故事中也称「{_text(item.get('alias'))}」。",
            )
            if target_key is None:
                continue
            alias_key = add_alias(target_key, item, default_type="nickname")
            # 顶层条目可能带 key；保留它，方便 alias_beats 用 key 引用。
            if alias_key and _text(item.get("key")):
                alias_by_text.setdefault(_text(item.get("key")), alias_key)

    alias_events: list[AliasEvent] = []
    if not template:
        for alias_key, ordinal, status, meaning in pending_alias_events:
            alias_events.append(AliasEvent(alias_key, resolve_beat(ordinal), status, meaning))
        for raw in _list(data.get("alias_beats")):
            item = _dict(raw)
            ref = _text(item.get("alias"))
            alias_key = alias_by_text.get(ref)
            if alias_key is None:
                # 允许用 alias 的 key 引用
                alias_key = next((a.key for a in aliases if a.key == ref), None)
            if alias_key is None:
                # An event using a character's canonical name is not a new alias.
                if ref in names:
                    continue
                raise TemplateValidationError(f"引用不存在的别名：{ref!r}")
            status = (
                _enum(item.get("status"), ALIAS_EVENT_STATUSES, "start", "别名事件状态")
                if template
                else _required_text(item.get("status"), f"别名事件 {ref!r} 的 status")
            )
            if status not in ALIAS_EVENT_STATUSES:
                raise TemplateValidationError(f"非法别名事件状态：{status}")
            alias_events.append(
                AliasEvent(
                    alias_key,
                    resolve_beat(item.get("beat")),
                    status,
                    _required_text(item.get("meaning"), f"别名事件 {ref!r} 的 meaning"),
                )
            )
        # 同一别名同状态只留第一条，避免唯一键冲突。
        deduped_alias_events: list[AliasEvent] = []
        seen_alias_events: set[tuple[str, str]] = set()
        for event in alias_events:
            marker = (event.alias_key, event.status)
            if marker in seen_alias_events:
                continue
            seen_alias_events.add(marker)
            deduped_alias_events.append(event)
        alias_events = deduped_alias_events

    relations: list[Relation] = []
    relation_keys: dict[str, str] = {}
    relation_labels: dict[str, str] = {}
    for index, raw in enumerate(_list(data.get("relations")), 1):
        item = _dict(raw)
        from_key = resolve_reference(item.get("from"), "实体", f"relations[{index - 1}].from")
        to_key = resolve_reference(item.get("to"), "实体", f"relations[{index - 1}].to")
        if from_key is None or to_key is None:
            raise TemplateValidationError("关系缺少 from/to")
        if from_key == to_key:
            raise TemplateValidationError("关系不能自指")
        key = _text(item.get("key"), f"r{index}")
        if key in relation_keys:
            raise TemplateValidationError(f"关系 key 重复：{key}")
        label = None if template else (_text(item.get("label")) or None)
        relation = Relation(
            key=key,
            from_key=from_key,
            to_key=to_key,
            kind=_text(item.get("kind"), "other")
            if template
            else _required_text(item.get("kind"), f"关系 {key} 的 kind"),
            label=label,
            directed=True if template else _bool(item.get("directed")),
            strength=_int(item.get("strength"), 3, low=1, high=5)
            if template
            else _required_int(item.get("strength"), f"关系 {key} 的 strength", low=1, high=5),
            publicity=_text(item.get("publicity"), "public")
            if template
            else _required_text(item.get("publicity"), f"关系 {key} 的 publicity"),
            description=None if template else _required_text(
                item.get("description") or item.get("note"),
                f"关系 {key} 的 description",
            ),
        )
        relations.append(relation)
        relation_keys[key] = key
        if label:
            relation_labels.setdefault(label, key)

    def find_relation(ref: str) -> str | None:
        relation_key = relation_keys.get(ref) or relation_labels.get(ref)
        if relation_key:
            return relation_key
        for separator in ("-", "—", "－", "/", "→"):
            left, sep, tail = ref.partition(separator)
            if not sep:
                continue
            left_key = find_entity(left.strip())
            for right in (tail, tail.split(separator, 1)[0]):
                right_key = find_entity(right.strip())
                if not left_key or not right_key or left_key == right_key:
                    continue
                matches = [relation for relation in relations
                           if {relation.from_key, relation.to_key} == {left_key, right_key}]
                if len(matches) == 1:
                    return matches[0].key
        return None

    relation_events: list[RelationEvent] = []
    if not template:
        raw_events = _list(data.get("relation_beats") or data.get("relation_events"))
        for raw in raw_events:
            item = _dict(raw)
            ref = _text(item.get("relation") or item.get("relation_key"))
            relation_key = find_relation(ref)
            if relation_key is None:
                raise TemplateValidationError(f"引用不存在的关系：{ref!r}")
            status = _required_text(item.get("status"), f"关系事件 {ref!r} 的 status")
            if status not in RELATION_EVENT_STATUSES:
                raise TemplateValidationError(f"非法关系事件状态：{status}")
            publicity = _required_text(
                item.get("publicity"), f"关系事件 {ref!r} 的 publicity"
            )
            meaning = _required_text(item.get("meaning"), f"关系事件 {ref!r} 的 meaning")
            relation_events.append(
                RelationEvent(
                    relation_key,
                    resolve_beat(item.get("beat")),
                    status,
                    publicity,
                    meaning,
                )
            )

    beat_edges: list[BeatEdge] = []
    if not template:
        seen_edges: set[tuple[str, str, str]] = set()
        for raw in _list(data.get("edges")):
            item = _dict(raw)
            from_key = resolve_beat(item.get("from"))
            to_key = resolve_beat(item.get("to"))
            if from_key == to_key:
                raise TemplateValidationError("拍边不能自指")
            kind = _text(item.get("kind"), "causes") if template else _required_text(
                item.get("kind"), "拍边的 kind"
            )
            if kind not in EDGE_KINDS:
                raise TemplateValidationError(f"非法拍边 kind：{kind}")
            marker = (from_key, to_key, kind)
            if marker in seen_edges:
                continue
            seen_edges.add(marker)
            beat_edges.append(
                BeatEdge(
                    from_key,
                    to_key,
                    kind,
                    _text(item.get("description") or item.get("note")) or None,
                )
            )

    foreshadows: list[Foreshadow] = []
    foreshadow_events: list[ForeshadowEvent] = []
    foreshadow_keys: dict[str, str] = {}
    foreshadow_subjects: dict[str, str] = {}
    for index, raw in enumerate(_list(data.get("foreshadows")), 1):
        item = _dict(raw)
        subject = _text(item.get("subject"))
        if not subject:
            raise TemplateValidationError(f"伏笔 #{index} 缺少 subject")
        if subject in foreshadow_subjects:
            raise TemplateValidationError(f"伏笔 subject 重复：{subject!r}")
        kind = _text(item.get("kind"), "mystery") if template else _required_text(
            item.get("kind"), f"伏笔 #{index} 的 kind"
        )
        if kind not in FORESHADOW_KINDS:
            raise TemplateValidationError(f"非法伏笔 kind：{kind}")
        key = _text(item.get("key"), f"f{index}")
        if key in foreshadow_keys:
            raise TemplateValidationError(f"伏笔 key 重复：{key}")
        description = "" if template else _text(item.get("description") or item.get("note"))
        foreshadow = Foreshadow(
            key=key,
            subject=subject,
            kind=kind,
            payoff_expectation=None if template else (
                _text(item.get("payoff_expectation")) or description or None
            ),
            importance=_int(item.get("importance"), 3, low=1, high=5)
            if template
            else _required_int(item.get("importance"), f"伏笔 #{index} 的 importance", low=1, high=5),
            description=None if template else (description or None),
        )
        foreshadows.append(foreshadow)
        foreshadow_keys[key] = key
        foreshadow_subjects.setdefault(subject, key)
        plant = item.get("plant_beat")
        payoff = item.get("payoff_beat")
        if plant is not None:
            plant_key = resolve_beat(plant)
            plant_meaning = (
                ""
                if template
                else _required_text(item.get("plant_meaning"), f"伏笔 {key} 的 plant_meaning")
            )
            foreshadow_events.append(
                ForeshadowEvent(key, plant_key, "planted", plant_meaning)
            )
        if not template:
            for emphasize in _list(item.get("emphasize_beats")):
                if not isinstance(emphasize, dict):
                    raise TemplateValidationError(
                        f"伏笔 {key} 的 emphasize_beats 必须写成 {{beat, meaning}}"
                    )
                raw_beat = emphasize.get("beat") or emphasize.get("ordinal")
                explicit = _required_text(
                    emphasize.get("meaning"), f"伏笔 {key} 的强调拍 meaning"
                )
                emphasize_key = resolve_beat(raw_beat)
                foreshadow_events.append(
                    ForeshadowEvent(
                        key,
                        emphasize_key,
                        "emphasized",
                        explicit,
                    )
                )
        if (payoff_key := resolve_beat_optional(payoff)) is not None:
            payoff_meaning = (
                ""
                if template
                else _required_text(item.get("payoff_meaning"), f"伏笔 {key} 的 payoff_meaning")
            )
            foreshadow_events.append(
                ForeshadowEvent(key, payoff_key, "paid", payoff_meaning)
            )

    if not template:
        # 诊断 pass 可能会直接给事件表；按 subject/key 对齐，补进已有伏笔。
        for raw in _list(data.get("foreshadow_beats") or data.get("foreshadow_events")):
            item = _dict(raw)
            ref = _text(item.get("foreshadow") or item.get("subject") or item.get("key"))
            foreshadow_key = foreshadow_keys.get(ref) or foreshadow_subjects.get(ref)
            if foreshadow_key is None:
                raise TemplateValidationError(f"引用不存在的伏笔：{ref!r}")
            status = _required_text(item.get("status"), f"伏笔事件 {ref!r} 的 status")
            if status not in {"planted", "emphasized", "paid", "subverted"}:
                raise TemplateValidationError(f"非法伏笔事件状态：{status}")
            beat_key = resolve_beat(item.get("beat"))
            foreshadow_events.append(
                ForeshadowEvent(
                    foreshadow_key,
                    beat_key,
                    status,
                    _required_text(item.get("meaning"), f"伏笔事件 {ref!r} 的 meaning"),
                )
            )
        # 同一伏笔同状态同一拍只留一条；planted/paid 交给 validate/enrich 去重。
        deduped_foreshadow_events: list[ForeshadowEvent] = []
        seen_foreshadow_events: set[tuple[str, str, str]] = set()
        for event in foreshadow_events:
            marker = (event.foreshadow_key, event.status, event.beat_key)
            if marker in seen_foreshadow_events:
                continue
            seen_foreshadow_events.add(marker)
            deduped_foreshadow_events.append(event)
        foreshadow_events = deduped_foreshadow_events

    facts: list[Fact] = []
    fact_keys: dict[str, str] = {}
    fact_statements: dict[str, str] = {}
    if not template:
        for index, raw in enumerate(_list(data.get("facts")), 1):
            item = _dict(raw)
            statement = _text(item.get("statement"))
            if not statement:
                raise TemplateValidationError(f"事实 #{index} 缺少 statement")
            key = _text(item.get("key"), f"fa{index}")
            if key in fact_keys:
                raise TemplateValidationError(f"事实 key 重复：{key}")
            kind = _text(item.get("kind"), "event") if template else _required_text(
                item.get("kind"), f"事实 #{index} 的 kind"
            )
            if kind not in FACT_KINDS:
                raise TemplateValidationError(f"非法事实 kind：{kind}")
            fact = Fact(
                key=key,
                statement=statement,
                kind=kind,
                truth=True if template else _bool(item.get("truth")),
                reveal_beat=resolve_beat_optional(item.get("reveal_beat")),
                about_key=resolve_about(item.get("about")),
                importance=_int(item.get("importance"), 3, low=1, high=5)
                if template
                else _required_int(
                    item.get("importance"), f"事实 #{index} 的 importance", low=1, high=5
                ),
                description=_text(item.get("description") or item.get("note")) or None,
            )
            facts.append(fact)
            fact_keys[key] = key
            fact_statements.setdefault(statement, key)

    knowledge: list[KnowledgeCandidate] = []
    if not template:
        for index, raw in enumerate(_list(data.get("knowledge")), 1):
            item = _dict(raw)
            fact_ref = _text(item.get("fact") or item.get("fact_key"))
            fact_key = fact_keys.get(fact_ref) or fact_statements.get(fact_ref)
            if fact_key is None and fact_ref and facts:
                ref_norm = re.sub(r"\W+", "", fact_ref)
                best_key = None
                best_ratio = 0.0
                for fact in facts:
                    statement_norm = re.sub(r"\W+", "", fact.statement)
                    if not ref_norm or not statement_norm:
                        continue
                    if ref_norm in statement_norm or statement_norm in ref_norm:
                        best_key, best_ratio = fact.key, 1.0
                        break
                    ratio = SequenceMatcher(None, ref_norm, statement_norm).ratio()
                    if ratio > best_ratio:
                        best_key, best_ratio = fact.key, ratio
                if best_ratio >= 0.45:
                    fact_key = best_key
            if fact_key is None:
                # 模型常把事实写成短句而不是 key；匹配不上就跳过。
                continue
            entity_key = resolve_reference(item.get("entity"), "人物", f"knowledge[{index - 1}].entity")
            state = _text(item.get("state"), "knows") if template else _required_text(
                item.get("state"), f"认知 #{index} 的 state"
            )
            if state not in KNOWLEDGE_STATES:
                raise TemplateValidationError(f"非法认知 state：{state}")
            since = item.get("since_beat")
            if since is None:
                raise TemplateValidationError(f"认知 #{index} 缺少 since_beat")
            since_key = resolve_beat(since)
            learned_from = _text(item.get("learned_from"))
            knowledge.append(
                KnowledgeCandidate(
                    key=f"k{index}",
                    fact_key=fact_key,
                    entity_key=entity_key,
                    state=state,
                    evidence=learned_from,
                    since_beat=since_key,
                    description=_text(item.get("description") or item.get("note")) or None,
                )
            )

    state_changes: list[StateChangeCandidate] = []
    if not template:
        for index, raw in enumerate(_list(data.get("state_changes")), 1):
            item = _dict(raw)
            field = _text(item.get("field"), "status") if template else _required_text(
                item.get("field"), f"状态变化 #{index} 的 field"
            )
            if field not in STATE_CHANGE_FIELDS:
                raise TemplateValidationError(f"非法状态变化 field：{field}")
            to_value = _text(item.get("to") or item.get("to_value"))
            if not to_value:
                continue
            state_changes.append(
                StateChangeCandidate(
                    key=f"s{index}",
                    entity_key=resolve_reference(item.get("entity"), "实体", f"state_changes[{index - 1}].entity"),
                    field=field,
                    from_value=_text(item.get("from") or item.get("from_value")) or None,
                    to_value=to_value,
                    reason=_text(item.get("reason")) or None,
                    beat_key=resolve_beat_optional(item.get("beat")),
                )
            )

    world_rules: list[WorldRule] = []
    if not template:
        for index, raw in enumerate(_list(data.get("world_rules")), 1):
            item = _dict(raw)
            name = _text(item.get("name"))
            if not name:
                raise TemplateValidationError(f"世界规则 #{index} 缺少 name")
            kind = _text(item.get("kind"), "social") if template else _required_text(
                item.get("kind"), f"世界规则 #{index} 的 kind"
            )
            if kind not in {"physical", "social", "magic", "tech", "legal", "other"}:
                raise TemplateValidationError(f"非法世界规则 kind：{kind}")
            statement = _text(item.get("statement"))
            description = _text(item.get("description") or item.get("note"))
            if not statement or not description:
                raise TemplateValidationError(
                    f"世界规则 #{index} 缺少 statement/description"
                )
            world_rules.append(
                WorldRule(
                    key=f"w{index}",
                    name=name,
                    kind=kind,
                    statement=statement,
                    description=description,
                    cost=_text(item.get("cost")) or None,
                    limits=_text(item.get("limits")) or None,
                    exceptions=_text(item.get("exceptions")) or None,
                    enforcement=_text(item.get("enforcement")) or None,
                )
            )

    themes: list[Theme] = []
    for index, raw in enumerate(_list(data.get("themes")), 1):
        item = _dict(raw)
        name = _text(item.get("name"))
        if not name:
            raise TemplateValidationError(f"主题 #{index} 缺少 name")
        statement = "" if template else _text(item.get("statement"))
        description = "" if template else _text(item.get("description") or item.get("note"))
        if not template and (not statement or not description):
            raise TemplateValidationError(f"主题 #{index} 缺少 statement/description")
        themes.append(
            Theme(
                key=f"th{index}",
                name=name,
                statement=statement,
                description=description,
                motif=None if template else (_text(item.get("motif")) or None),
            )
        )

    # 把别名的文本挂回实体，便于模型层阅读；persist 不写这一列。
    alias_text_by_entity: dict[str, list[str]] = {}
    for alias in aliases:
        alias_text_by_entity.setdefault(alias.entity_key, []).append(alias.alias)
    for entity in entities:
        if entity.key in alias_text_by_entity:
            entity.aliases = alias_text_by_entity[entity.key]

    return Prototype(
        meta=meta,
        timelines=timelines,
        entities=entities,
        aliases=aliases,
        relations=relations,
        plotlines=plotlines,
        world_rules=world_rules,
        themes=themes,
        beats=beats,
        beat_entities=beat_entities,
        beat_edges=beat_edges,
        beat_plotlines=beat_plotlines,
        facts=facts,
        knowledge=knowledge,
        state_changes=state_changes,
        foreshadows=foreshadows,
        foreshadow_events=foreshadow_events,
        relation_events=relation_events,
        alias_events=alias_events,
    )


__all__ = [
    "prototype_from_output",
    "ENTITY_KINDS",
    "EDGE_KINDS",
    "FORESHADOW_KINDS",
    "ALIAS_TYPES",
    "ALIAS_EVENT_STATUSES",
    "RELATION_EVENT_STATUSES",
    "FACT_KINDS",
    "KNOWLEDGE_STATES",
    "STATE_CHANGE_FIELDS",
]
