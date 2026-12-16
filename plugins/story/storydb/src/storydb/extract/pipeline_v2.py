"""v19 长文本抽取流水线：全局句号 → 划分并行解析 → 裁决/归并 → 全局判定 → T3。

设计对应 docs/12-long-text-refactor-plan.md 的 R0–R6。旧版 pipeline.py 保留
作参考，但新的 build_story/build_prototype 只走这里。
"""
from __future__ import annotations

import logging
import math
import sys
import time
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Iterable, Mapping, Sequence

from ..errors import LLMError
from ..serve import observe
from ..source.model import BeatSourceSpan, SourceBook, SourceChapter, SourcePartition
from ..types import BuildOptions, Usage, Warning
from .model import (
    Alias,
    Beat,
    BeatEdge,
    BeatEntity,
    BeatPlotline,
    ManuscriptPlan,
    Entity,
    EpisodePlan,
    Fact,
    Foreshadow,
    ForeshadowEvent,
    KnowledgeCandidate,
    Meta,
    Plotline,
    Prototype,
    Relation,
    RelationEvent,
    ScenePlan,
    StateChangeCandidate,
    Theme,
    Timeline,
    WorldRule,
    AliasEvent,
)
from .compact import expand_judgment, expand_parse, judgment_input
from .runner import TaskRunner, is_batch_error, is_length_error, parallel_map

logger = logging.getLogger("storydb.extract")
if not logger.handlers:
    _handler = logging.StreamHandler(sys.stderr)
    _handler.setFormatter(logging.Formatter("[%(asctime)s] %(message)s", "%H:%M:%S"))
    logger.addHandler(_handler)
logger.setLevel(logging.INFO)
logger.propagate = False

_ROLE_RANK = {"actor": 3, "witness": 2, "mentioned": 1, "location": 0}
_ENTITY_KINDS = {
    "character", "location", "faction", "item", "concept",
    "organization", "creature", "event", "other",
}
_TIMELINE_KINDS = {"main", "flashback", "reincarnation", "parallel", "dream", "simulation"}
_PLOTLINE_KINDS = {"main", "sub", "romance", "revenge", "mystery", "growth", "other"}
_FACT_KINDS = {"identity", "secret", "event", "ability", "relationship", "world", "possession"}
_FORESHADOW_KINDS = {
    "mystery", "character_secret", "world_mystery", "relationship_tension",
    "prophecy", "chekhov_gun", "unfinished_business", "hidden_identity", "other",
}
_PROFILE_CHAIN = {"identity", "occupation", "appearance"}
_PROFILE_SENTINELS = {
    "", "无", "没有", "未知", "未描写", "不详", "暂无", "n/a", "na", "none",
    "null", "-", "—", "不适用",
}


def _text(value: Any, default: str = "") -> str:
    return value.strip() if isinstance(value, str) else default


def _optional(value: Any) -> str | None:
    text = _text(value)
    return text or None


def _normalize_profile_value(value: Any) -> str | None:
    text = _text(value)
    if not text:
        return None
    key = text.casefold().strip("。.!！?？:：;； ")
    if key in _PROFILE_SENTINELS:
        return None
    return text


def _clamp(value: Any, default: int, low: int, high: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, number))


def _bool(value: Any, default: bool = True) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().casefold() in {"true", "1", "yes", "是", "有"}
    return default


def _enum(value: Any, allowed: set[str], default: str) -> str:
    text = _text(value)
    return text if text in allowed else default


def _norm(value: str) -> str:
    return "".join(ch for ch in value.casefold() if ch.isalnum())


def _dedupe(items: Iterable[Any], key) -> list[Any]:
    seen: set[Any] = set()
    result: list[Any] = []
    for item in items:
        marker = key(item)
        if marker in seen:
            continue
        seen.add(marker)
        result.append(item)
    return result


def _merge_defaults(data):
    if isinstance(data, dict) and isinstance(data.get("clusters"), list):
        data.setdefault("relations", [])
    return data


def _normalize_parse(data: Any) -> Any:
    if not isinstance(data, dict) or not isinstance(data.get("entities"), list):
        return data
    typed_aliases = data.get("aliases", [])
    for entity in data["entities"]:
        if not isinstance(entity, dict):
            continue
        if "profile" in entity and entity["profile"] in (None, ""):
            entity["profile"] = {}
        if "aliases" not in entity:
            continue
        if entity["aliases"] in (None, ""):
            entity["aliases"] = []
        elif isinstance(entity["aliases"], list):
            names = []
            for item in entity["aliases"]:
                if isinstance(item, dict) and isinstance(item.get("alias"), str):
                    names.append(item["alias"])
                    if isinstance(typed_aliases, list) and _text(item.get("type")) and _text(entity.get("key")):
                        alias = {**item, "entity": entity["key"]}
                        if alias.get("from") is None:
                            alias.pop("from", None)
                        if alias not in typed_aliases:
                            typed_aliases.append(alias)
                else:
                    names.append(item)
            entity["aliases"] = names
    if typed_aliases:
        data["aliases"] = typed_aliases
    return data


_STAGE_LABELS = {
    "R1 parse": "从原文提取人物与情节",
    "R1b coalesce short beats": "合并零散情节",
    "R2a merge beats": "去除重复情节",
    "R2b merge entities": "合并重复人物、地点和物品",
    "R2c dedupe entities by name": "核对人物、地点和物品的名称",
    "R3 resolve locations": "核对情节发生的地点",
    "R5 global passes": "梳理时间线、关系与伏笔",
    "R6.1 chapters": "整理章节",
    "R6.2 scenes": "整理场景",
}


@dataclass
class Extraction:
    source: SourceBook
    prototype: Prototype
    spans: dict[str, BeatSourceSpan]
    warnings: list[Warning]
    usage: Usage
    prompt_versions: dict[str, int]


@dataclass
class ExtractionPipeline:
    source: SourceBook
    runner: TaskRunner
    options: BuildOptions
    story: bool = False
    prototype: Prototype = field(init=False)
    spans: dict[str, BeatSourceSpan] = field(default_factory=dict)
    warnings: list[Warning] = field(default_factory=list)
    _partitions: list[SourcePartition] = field(default_factory=list)
    _sentence_by_index: dict[int, Any] = field(default_factory=dict)
    _chapter_volume: dict[int, int] = field(default_factory=dict)
    _active_stage: str = ""

    def __post_init__(self) -> None:
        self.prototype = Prototype(
            meta=Meta(title=self.source.title, kind=self._kind(), language="zh")
        )
        self._partitions = sorted(self.source.partitions, key=lambda item: item.index)
        self._sentence_by_index = {sentence.index: sentence for sentence in self.source.sentences}
        volumes = self.source.volumes or ()
        for volume in volumes:
            for chapter in volume.chapters:
                self._chapter_volume[chapter.index] = volume.index

    # ------------------------------------------------------------------ run
    def _stage(self, name: str, fn):
        started = time.monotonic()
        logger.info("STAGE %s start", name)
        observe.emit_phase(name, label=_STAGE_LABELS[name])
        previous = self._active_stage
        self._active_stage = name
        try:
            result = fn()
        finally:
            self._active_stage = previous
        logger.info("STAGE %s done %.1fs", name, time.monotonic() - started)
        return result

    def _progress_stage(self, fallback: str) -> str:
        """计数进度属于外层阶段；拿不到时退回任务名。"""
        return getattr(self, "_active_stage", "") or fallback

    def refine(self, *, story: bool = False, scenes: bool = True) -> None:
        """从 R2b 开始跑精炼层；视频链路先自建 Prototype，再调用这里。

        ``story=False`` 只跑到 R5；``scenes=False`` 跳过 R6.2，保留调用方自己
        生成的 ``prototype.scenes``（视频链路就是这么做的）。
        """
        self._stage("R2b merge entities", self._merge_entities)
        self._stage("R2c dedupe entities by name", self._dedupe_entities_by_name)
        self._stage("R3 resolve locations", self._resolve_locations)
        logger.info("R5 start beats=%d entities=%d", len(self.prototype.beats), len(self.prototype.entities))
        self._stage("R5 global passes", lambda: self._run_global_passes(story=story, scenes=scenes))

    def run(self) -> Extraction:
        started = time.monotonic()
        self._stage("R1 parse", self._parse_partitions)
        self._stage("R1b coalesce short beats", self._coalesce_short_beats)
        self._stage("R2a merge beats", self._merge_beats)
        self.refine(story=self.story, scenes=True)
        logger.info(
            "pipeline done beats=%d entities=%d manuscripts=%d episodes=%d scenes=%d elapsed=%.1fs",
            len(self.prototype.beats),
            len(self.prototype.entities),
            len(self.prototype.manuscripts),
            len(self.prototype.episodes),
            len(self.prototype.scenes),
            time.monotonic() - started,
        )
        return Extraction(
            source=self.source,
            prototype=self.prototype,
            spans=self.spans,
            warnings=self.warnings,
            usage=self.runner.usage,
            prompt_versions=dict(self.runner.prompt_versions or {}),
        )

    def _kind(self) -> str:
        if self.options.kind:
            return self.options.kind
        return "short_story" if len(self.source.chapters) <= 1 else "novel"

    def _warn(self, code: str, message: str, **context: Any) -> None:
        self.warnings.append(Warning(code=code, message=message, context=context))
        observe.emit_warning(code, message, **context)

    @staticmethod
    def _job_label(task: str, payload: Mapping[str, Any]) -> str:
        bits = [task]
        if "partition_index" in payload:
            bits.append(f"partition={payload['partition_index']}")
        if "chapter_index" in payload:
            bits.append(f"chapter={payload['chapter_index']}")
        if "window_start" in payload:
            bits.append(f"window={payload['window_start']}-{payload.get('window_end', '?')}")
        if "partitions" in payload:
            parts = payload["partitions"]
            if isinstance(parts, list):
                bits.append(f"partitions={len(parts)}")
        if "volumes" in payload:
            volumes = payload["volumes"]
            if isinstance(volumes, list):
                bits.append(f"volumes={len(volumes)}")
        beats = payload.get("beats")
        if isinstance(beats, list) and beats:
            first = beats[0].get("key", "?") if isinstance(beats[0], dict) else "?"
            last = beats[-1].get("key", "?") if isinstance(beats[-1], dict) else "?"
            if isinstance(beats[0], list) and beats[0] and beats[-1]:
                first, last = beats[0][0], beats[-1][0]
            bits.append(f"beats={first}..{last}")
        return " ".join(bits)

    def _timed_call(self, task: str, payload: Mapping[str, Any], **kwargs: Any) -> dict[str, Any]:
        label = self._job_label(task, payload)
        started = time.monotonic()
        logger.info("PASS %s start", label)
        data = self.runner.run(task, payload, scope=label, **kwargs)
        logger.info("PASS %s done %.1fs", label, time.monotonic() - started)
        return data

    def _map_calls(self, work, jobs, stage):
        return parallel_map(
            work, jobs, workers=self.options.max_workers,
            progress=(lambda done, total: observe.emit_phase(stage, done=done, total=total, label=_STAGE_LABELS.get(stage)))
            if len(jobs) > 1 else None,
        )

    def _call_many(
        self, jobs: Sequence[tuple[str, Mapping[str, Any]]], *,
        stage: str | None = None, on_batch_error: Callable[[Mapping[str, Any]], None] | None = None,
    ) -> list[dict[str, Any]]:
        if not jobs:
            return []

        def call(job):
            try:
                return self._timed_call(*job)
            except LLMError as exc:
                if on_batch_error is None or not is_batch_error(exc):
                    raise
                on_batch_error(job[1])
                return {}

        return self._map_calls(call, jobs, stage or self._progress_stage(jobs[0][0]))

    # ------------------------------------------------------------------ R1 parse
    def _parse_partitions(self) -> None:
        def parse(partition: SourcePartition, *, split: bool = False):
            chapter = self.source.chapter(partition.chapter_index)
            start, end = partition.sentence_start, partition.sentence_end
            payload = {
                "partition_index": partition.index,
                "chapter_index": partition.chapter_index,
                "chapter_title": chapter.title,
                "sentence_start": start,
                "sentence_end": end,
                "sentences": [
                    {"index": index, "text": self._sentence_by_index[index].text}
                    for index in range(start, end + 1)
                ],
                "mode": "story" if self.story else "prototype",
            }
            if self.options.compact_import:
                payload["sentences"] = "\n".join(f"{i} {self._sentence_by_index[i].text}" for i in range(start, end + 1))
            if split:
                payload.update(window_start=start, window_end=end)

            def validate(data):
                if not data["beats"]:
                    raise ValueError(f"应为句子 {start}–{end} 提取至少一拍")
                for relation in data.get("relations", []):
                    if not (_text(relation.get("description")) or _text(relation.get("note"))):
                        raise ValueError("关系必须有非空 description，有原文依据才保留")
                last = start - 1
                for beat in sorted(data["beats"], key=lambda item: (item["sentence_start"], item["sentence_end"])):
                    left, right = beat["sentence_start"], beat["sentence_end"]
                    if not start <= left <= right <= end or right <= last:
                        raise ValueError(f"拍 {beat['key']} 的范围 {left}–{right} 无效。使用 {start}–{end} 内的句号，每拍须覆盖新句子")
                    last = right

            try:
                data = self._timed_call(
                    "extract.parse", payload, validate=validate,
                    normalize=lambda raw: _normalize_parse(expand_parse(raw, text=self.options.compact_import)), retry_truncated=start == end,
                    max_repair_output_chars=3000 if self.options.compact_import else 24000,
                    continue_truncated=start == end,
                )
                return [(partition, data)]
            except LLMError as exc:
                can_split = is_length_error(exc) or (self.options.max_repair_attempts > 0 and is_batch_error(exc))
                if not can_split:
                    raise
                if self.options.compact_import and (start == end or (split and partition.end - partition.start < 700)):
                    # A persistently malformed fragment must not fan out into one retry per sentence.
                    self._warn("extract.fragment", "部分段落未能解析，已按原文保留，建议复核", start=start, end=end)
                    text = self._sentence_by_index[start].text.strip()
                    return [(partition, {"beats": [{"key": "b1", "sentence_start": start, "sentence_end": end,
                                                    "title": text[:24], "summary": text[:96]}]})]
                if start == end:
                    raise
                middle = (start + end) // 2
                left = replace(partition, sentence_end=middle, end=self._sentence_by_index[middle].end)
                right = replace(partition, sentence_start=middle + 1, start=self._sentence_by_index[middle + 1].start)
                return parse(left, split=True) + parse(right, split=True)

        responses = self._map_calls(parse, self._partitions, self._progress_stage("extract.parse"))
        partitions = []
        next_index = max((item.index for item in self._partitions), default=-1) + 1
        for fragments in responses:
            for index, (partition, data) in enumerate(fragments):
                if index:
                    partition = replace(partition, index=next_index)
                    next_index += 1
                partitions.append(partition)
                self._apply_parse(partition, data)
        self._partitions = partitions

    def _apply_parse(self, partition: SourcePartition, data: Mapping[str, Any]) -> None:
        prefix = f"p{partition.index}:"
        entity_map: dict[str, str] = {}
        created_entities: list[Entity] = []
        for index, raw in enumerate(data.get("entities") or [], start=1):
            local = _text(raw.get("key")) or f"e{index}"
            key = prefix + local
            if any(entity.key == key for entity in created_entities):
                continue
            kind = _enum(raw.get("kind"), _ENTITY_KINDS, "other")
            name = _text(raw.get("name"))
            if not name:
                continue
            profile = {
                str(name_): _text(value)
                for name_, value in (raw.get("profile") or {}).items()
                if isinstance(name_, str)
            }
            aliases_raw = raw.get("aliases") or []
            aliases = [str(item).strip() for item in aliases_raw if str(item).strip()]
            entity = Entity(
                key=key,
                kind=kind,
                name=name,
                description=_optional(raw.get("description")),
                importance=_clamp(raw.get("importance"), 3, 1, 5),
                role=_optional(raw.get("role")),
                profile=profile,
                aliases=_dedupe(aliases, lambda item: item.casefold()),
            )
            created_entities.append(entity)
            entity_map[local] = key
            entity_map[key] = key
        self.prototype.entities.extend(created_entities)
        for entity in created_entities:
            for alias in entity.aliases:
                self._add_alias(
                    Alias(
                        key=f"a:{entity.key}:{len(self.prototype.aliases) + 1}",
                        entity_key=entity.key,
                        alias=alias,
                        alias_type="nickname",
                    )
                )

        for index, raw in enumerate(data.get("aliases") or [], start=1):
            entity_key = entity_map.get(_text(raw.get("entity")))
            alias_text = _text(raw.get("alias"))
            if entity_key is None or not alias_text:
                continue
            self._add_alias(
                Alias(
                    key=f"a:{entity_key}:{len(self.prototype.aliases) + 1}",
                    entity_key=entity_key,
                    alias=alias_text,
                    alias_type=_enum(
                        raw.get("type"),
                        {
                            "formal", "intimate", "mocking", "official", "kinship",
                            "hostile", "nickname", "title", "screen_name", "pen_name",
                            "code_name", "misname", "other",
                        },
                        "nickname",
                    ),
                    from_key=entity_map.get(_text(raw.get("from"))),
                )
            )

        for index, raw in enumerate(data.get("relations") or [], start=1):
            from_key = entity_map.get(_text(raw.get("from")))
            to_key = entity_map.get(_text(raw.get("to")))
            if from_key is None or to_key is None or from_key == to_key:
                continue
            description = _text(raw.get("description")) or _text(raw.get("note"))
            if not description:
                raise ValueError(
                    f"划分 {partition.index} 的关系 {from_key}->{to_key} 缺少 description"
                )
            self.prototype.relations.append(
                Relation(
                    key=f"r:{from_key}:{to_key}:{index}",
                    from_key=from_key,
                    to_key=to_key,
                    kind=_text(raw.get("kind"), "关系"),
                    label=_optional(raw.get("label")),
                    directed=_bool(raw.get("directed"), True),
                    strength=_clamp(raw.get("strength"), 3, 1, 5),
                    publicity=_enum(raw.get("publicity"), {"public", "secret", "rumored"}, "public"),
                    description=description,
                )
            )

        beat_map: dict[str, str] = {}
        beats = []
        raw_beats = list(data.get("beats") or [])
        raw_beats.sort(key=lambda item: _clamp(item.get("sentence_start"), 0, 0, 10**9))
        for index, raw in enumerate(raw_beats, start=1):
            local = _text(raw.get("key")) or f"b{index}"
            key = prefix + local
            if key in beat_map:
                key = f"{key}#{index}"
            start = _clamp(raw.get("sentence_start"), 0, partition.sentence_start, partition.sentence_end)
            end = _clamp(raw.get("sentence_end"), 0, partition.sentence_start, partition.sentence_end)
            if start <= 0 or end < start:
                raise ValueError(
                    f"拍 {local!r} 的句子范围不合法：{raw.get('sentence_start')!r}-{raw.get('sentence_end')!r}"
                )
            first = self._sentence_by_index.get(start)
            last = self._sentence_by_index.get(end)
            if first is None or last is None:
                raise ValueError(f"拍 {local!r} 的句子编号不在本书范围内")
            summary = _text(raw.get("summary"))[: self.options.beat_summary_chars]
            title = _text(raw.get("title"))[:80] or summary[:32] or f"拍 {index}"
            beat = Beat(
                key=key,
                ordinal=len(self.prototype.beats) + 1,
                title=title,
                summary=summary,
                slugline=_text(raw.get("slugline")),
                int_ext=_enum(raw.get("int_ext"), {"内", "外", "内外"}, "内"),
                time_of_day=_enum(raw.get("time_of_day"), {"日", "夜", "晨", "黄昏", "不定"}, "不定"),
                function_tag=_optional(raw.get("function_tag")),
                goal=_optional(raw.get("goal")),
                obstacle=_optional(raw.get("obstacle")),
                outcome=_optional(raw.get("outcome")),
                value_from=_optional(raw.get("value_from")),
                value_to=_optional(raw.get("value_to")),
                emotion=_clamp(raw.get("emotion"), 0, -5, 5),
                tension=_clamp(raw.get("tension"), 5, 0, 10),
                story_time_text=_optional(raw.get("story_time_text")),
                location_key=entity_map.get(_text(raw.get("location"))),
                pov_key=entity_map.get(_text(raw.get("pov"))),
                sentence_start=start,
                sentence_end=end,
                chapter_index=partition.chapter_index,
                partition_index=partition.index,
                segment_index=partition.index,
                source_start=first.start,
                source_end=last.end,
            )
            self.prototype.beats.append(beat)
            beats.append(beat)
            self.spans[beat.key] = BeatSourceSpan(
                beat_key=beat.key,
                chapter_index=partition.chapter_index,
                segment_index=partition.index,
                start=first.start,
                end=last.end,
            )
            beat_map[local] = key
            beat_map[key] = key

        if not beats:
            raise ValueError(f"划分 {partition.index} 没有解析出任何拍")
        self._repair_partition_coverage(partition, beats)

        cast = {}
        for raw in data.get("beat_entities") or []:
            beat_key = beat_map.get(_text(raw.get("beat")))
            entity_key = entity_map.get(_text(raw.get("entity")))
            if beat_key is None or entity_key is None:
                continue
            self._upsert_beat_entity(
                beat_key,
                entity_key,
                cast=cast, role=_enum(raw.get("role"), set(_ROLE_RANK), "actor"),
                appearance=_optional(raw.get("appearance")),
                emotion=_optional(raw.get("emotion")),
            )

    def _repair_partition_coverage(self, partition: SourcePartition, beats: list[Beat]) -> None:
        """把 LLM 漏掉的划分首/尾/中间句子并入相邻拍，避免整次构建失败。

        提示词无法保证 100% 覆盖；schema 只校验字段，不校验句子范围。
        这里只扩张边界，不虚构新拍；日志保留 warning。
        """
        beats.sort(key=lambda item: item.sentence_start)
        changed = 0
        if beats[0].sentence_start > partition.sentence_start:
            first = self._sentence_by_index.get(partition.sentence_start)
            if first is not None:
                beats[0].sentence_start = partition.sentence_start
                beats[0].source_start = first.start
                span = self.spans.get(beats[0].key)
                if span is not None:
                    self.spans[beats[0].key] = replace(span, start=first.start)
                changed += 1
        for left, right in zip(beats, beats[1:]):
            if right.sentence_start <= left.sentence_end:
                # 重叠：裁掉右拍开头，保证连续且不重叠。
                new_start = left.sentence_end + 1
                if new_start > right.sentence_end:
                    new_start = right.sentence_end
                sentence = self._sentence_by_index.get(new_start)
                if sentence is not None:
                    right.sentence_start = new_start
                    right.source_start = sentence.start
                    span = self.spans.get(right.key)
                    if span is not None:
                        self.spans[right.key] = replace(span, start=sentence.start)
                    changed += 1
                continue
            if right.sentence_start == left.sentence_end + 1:
                continue
            new_end = right.sentence_start - 1
            sentence = self._sentence_by_index.get(new_end)
            if sentence is not None:
                left.sentence_end = new_end
                left.source_end = sentence.end
                span = self.spans.get(left.key)
                if span is not None:
                    self.spans[left.key] = replace(span, end=sentence.end)
                changed += 1
        if beats[-1].sentence_end < partition.sentence_end:
            last = self._sentence_by_index.get(partition.sentence_end)
            if last is not None:
                beats[-1].sentence_end = partition.sentence_end
                beats[-1].source_end = last.end
                span = self.spans.get(beats[-1].key)
                if span is not None:
                    self.spans[beats[-1].key] = replace(span, end=last.end)
                changed += 1
        if changed:
            logger.warning(
                "划分 %d 的拍范围有 %d 处缺口/重叠，已并入相邻拍（part %d-%d）",
                partition.index,
                changed,
                partition.sentence_start,
                partition.sentence_end,
            )
        if beats[0].sentence_start != partition.sentence_start:
            raise ValueError(
                f"划分 {partition.index} 的第一拍必须从句子 {partition.sentence_start} 开始"
            )
        if beats[-1].sentence_end != partition.sentence_end:
            raise ValueError(
                f"划分 {partition.index} 的最后一拍必须覆盖到句子 {partition.sentence_end}"
            )
        for left, right in zip(beats, beats[1:]):
            if right.sentence_start != left.sentence_end + 1:
                raise ValueError(
                    f"划分 {partition.index} 的拍范围必须连续：{left.sentence_end}+1 != {right.sentence_start}"
                )

    def _beat_chars(self, beat: Beat) -> int:
        text = self.source.text[beat.source_start:beat.source_end]
        return sum(1 for char in text if not char.isspace())

    def _coalesce_short_beats(self) -> None:
        """把解析后仍低于阈值的短拍并入同一划分的相邻拍。

        提示词只能约束 LLM，不能保证它每次都遵守长度下限；这里是确定性兜底。
        """
        limit = max(0, int(self.options.min_beat_chars))
        if limit <= 0:
            return
        merged = 0
        for partition in self._partitions:
            while True:
                beats = sorted(
                    (beat for beat in self.prototype.beats if beat.partition_index == partition.index),
                    key=lambda item: item.sentence_start,
                )
                if len(beats) <= 1:
                    break
                short = next((beat for beat in beats if self._beat_chars(beat) < limit), None)
                if short is None:
                    break
                index = beats.index(short)
                previous = beats[index - 1] if index > 0 else None
                following = beats[index + 1] if index + 1 < len(beats) else None
                target = previous or following
                if target is None:
                    break
                self._merge_beat_into(target, short, short.sentence_start < target.sentence_start)
                merged += 1
        if merged:
            self._renumber_beats()
            logger.info("R1b coalesced %d short beat(s), min_chars=%d", merged, limit)

    def _merge_beat_into(self, target: Beat, source: Beat, before: bool) -> None:
        target.sentence_start = min(target.sentence_start, source.sentence_start)
        target.sentence_end = max(target.sentence_end, source.sentence_end)
        target.source_start = min(target.source_start, source.source_start)
        target.source_end = max(target.source_end, source.source_end)
        joined = (
            f"{source.summary} {target.summary}".strip()
            if before
            else f"{target.summary} {source.summary}".strip()
        )
        target.summary = joined[: self.options.beat_summary_chars]
        for name in (
            "function_tag", "goal", "obstacle", "outcome",
            "value_from", "value_to", "story_time_text",
        ):
            if not getattr(target, name) and getattr(source, name):
                setattr(target, name, getattr(source, name))
        if not target.location_key:
            target.location_key = source.location_key
        if not target.pov_key:
            target.pov_key = source.pov_key

        for item in self.prototype.beat_entities:
            if item.beat_key == source.key:
                item.beat_key = target.key
        self._dedupe_beat_entities(target.key)

        span = self.spans.get(target.key)
        if span is not None:
            self.spans[target.key] = BeatSourceSpan(
                beat_key=target.key,
                chapter_index=target.chapter_index,
                segment_index=target.segment_index,
                start=target.source_start,
                end=target.source_end,
            )
        self.spans.pop(source.key, None)
        self.prototype.beats.remove(source)

    def _dedupe_beat_entities(self, beat_key: str) -> None:
        kept: dict[str, BeatEntity] = {}
        for item in list(self.prototype.beat_entities):
            if item.beat_key != beat_key:
                continue
            existing = kept.get(item.entity_key)
            if existing is None:
                kept[item.entity_key] = item
                continue
            if _ROLE_RANK.get(item.role, 0) > _ROLE_RANK.get(existing.role, 0):
                existing.role = item.role
            if item.appearance and not existing.appearance:
                existing.appearance = item.appearance
            if item.emotion and not existing.emotion:
                existing.emotion = item.emotion
            self.prototype.beat_entities.remove(item)

    def _add_alias(self, alias: Alias) -> None:
        if alias.entity_key == alias.from_key:
            return
        key = (alias.entity_key, alias.from_key, alias.alias.casefold())
        if any(
            (item.entity_key, item.from_key, item.alias.casefold()) == key
            for item in self.prototype.aliases
        ):
            return
        self.prototype.aliases.append(alias)

    def _upsert_beat_entity(
        self,
        beat_key: str,
        entity_key: str,
        *,
        cast: dict,
        role: str,
        appearance: str | None,
        emotion: str | None,
    ) -> None:
        entity = self.prototype.entity_by_key(entity_key)
        if entity is not None and entity.kind == "location":
            role = "location"
        existing = cast.get((beat_key, entity_key))
        if existing is None:
            item = BeatEntity(beat_key=beat_key, entity_key=entity_key, role=role, appearance=appearance, emotion=emotion)
            cast[beat_key, entity_key] = item
            self.prototype.beat_entities.append(item)
            return
        if _ROLE_RANK.get(role, 0) > _ROLE_RANK.get(existing.role, 0):
            existing.role = role
        if appearance and not existing.appearance:
            existing.appearance = appearance
        if emotion and not existing.emotion:
            existing.emotion = emotion

    # ------------------------------------------------------------------ R2 merge beats
    def _merge_beats(self) -> None:
        by_chapter: dict[int, list[SourcePartition]] = {}
        for partition in self._partitions:
            by_chapter.setdefault(partition.chapter_index, []).append(partition)
        jobs: list[tuple[str, Mapping[str, Any]]] = []
        pairs: list[tuple[Beat, Beat]] = []
        digests = self._beat_digests(self.prototype.beats)
        for chapter_index, partitions in by_chapter.items():
            partitions.sort(key=lambda item: item.sentence_start)
            for left_part, right_part in zip(partitions, partitions[1:]):
                left = self._last_beat(left_part.index)
                right = self._first_beat(right_part.index)
                if left is None or right is None:
                    continue
                jobs.append(
                    (
                        "extract.beat_merge",
                        {
                            "chapter_index": chapter_index,
                            "left": left.summary if self.options.compact_import else digests[left.key],
                            "right": right.summary if self.options.compact_import else digests[right.key],
                        },
                    )
                )
                pairs.append((left, right))
        if self.options.compact_import and len(jobs) > 1:
            def decide(batch):
                rows = [[i, pair["left"], pair["right"]] for i, (_, pair) in enumerate(batch)]
                try:
                    indices = self._timed_call("extract.beat_merge", {"pairs": rows})["indices"]
                except LLMError as exc:
                    if not is_batch_error(exc):
                        raise
                    self._warn("extract.beat_merge", "已保留未能确定的拍边界", count=len(rows))
                    indices = []
                return [{"merge": i in indices} for i in range(len(rows))]

            batches = [jobs[i:i + 16] for i in range(0, len(jobs), 16)]
            responses = [item for batch in self._map_calls(decide, batches, "拍边界") for item in batch]
        else:
            responses = self._call_many(
                jobs, on_batch_error=lambda payload: self._warn(
                    "extract.beat_merge", "保留未能判断是否重复的相邻情节", chapter=payload["chapter_index"],
                ),
            )
        owners: dict[str, Beat] = {}
        for (left, right), data in zip(pairs, responses):
            if not _bool(data.get("merge"), False):
                continue
            target = owners.get(left.key, left)
            self._merge_beat_into(target, right, before=False)
            owners[right.key] = target
        self._renumber_beats()

    def _first_beat(self, partition_index: int) -> Beat | None:
        items = [beat for beat in self.prototype.beats if beat.partition_index == partition_index]
        return min(items, key=lambda item: item.sentence_start) if items else None

    def _last_beat(self, partition_index: int) -> Beat | None:
        items = [beat for beat in self.prototype.beats if beat.partition_index == partition_index]
        return max(items, key=lambda item: item.sentence_end) if items else None

    def _renumber_beats(self) -> None:
        for index, beat in enumerate(sorted(self.prototype.beats, key=lambda item: item.ordinal), start=1):
            beat.ordinal = index

    # ------------------------------------------------------------------ R3 merge entities
    def _merge_entities(self) -> None:
        if len(self.prototype.entities) < 2:
            return
        if self.options.compact_import:
            self._dedupe_entities_by_name()
        groups = [
            self._partitions[index:index + self.options.merge_group]
            for index in range(0, len(self._partitions), self.options.merge_group)
        ]
        for plans in self._map_calls(self._plan_entity_group, groups, self._progress_stage("merge.entities")):
            for data, relation_keys in plans:
                self._apply_entity_group(data, relation_keys)
        self._dedupe_entities_by_name()
        if 1 < len(groups) and len(self.prototype.entities) <= 300:
            for data, relation_keys in self._plan_entity_group(self._partitions, cross_group=True):
                self._apply_entity_group(data, relation_keys)

    def _dedupe_entities_by_name(self) -> None:
        """按 (kind, 规范化 name) 做最后一次确定性归并，保证 T1_2 唯一键。

        merge.entities 可能把不同划分里的同名实体判成不同簇；到 persist 时
        才撞 UNIQUE(kind, name)。这里选信息量最大的一个作 target，逐个并入。
        """
        buckets: dict[tuple[str, str], list[Entity]] = {}
        for entity in self.prototype.entities:
            name = (entity.name or "").strip()
            if not name:
                continue
            buckets.setdefault((entity.kind, name.casefold()), []).append(entity)
        merged = 0
        redirects = {}
        for group in buckets.values():
            if len(group) < 2:
                continue
            group.sort(
                key=lambda item: (
                    bool(item.description),
                    len(item.description or ""),
                    item.importance,
                ),
                reverse=True,
            )
            target = group[0]
            for source in group[1:]:
                self._merge_entity_fields(target, source)
                redirects[source.key] = target.key
                merged += 1
        if merged:
            self._redirect_entities(redirects)
            logger.info("R2c deduped %d entity/entities by (kind, name)", merged)

    def _plan_entity_group(self, partitions: Sequence[SourcePartition], *, cross_group: bool = False) -> list[tuple[dict, set[str]]]:
        prefixes = {f"p{partition.index}:" for partition in partitions}
        entities = [
            entity for entity in self.prototype.entities
            if any(entity.key.startswith(prefix) for prefix in prefixes)
        ]
        if len(entities) < 2:
            return []
        entity_keys = {entity.key for entity in entities}
        aliases = [alias for alias in self.prototype.aliases if alias.entity_key in entity_keys]
        relations = [] if cross_group else [
            relation for relation in self.prototype.relations
            if relation.from_key in entity_keys and relation.to_key in entity_keys
        ]
        payload = {
            "entities": [
                {
                    "key": entity.key,
                    "kind": entity.kind,
                    "name": entity.name,
                    "description": (entity.description or "")[:100] if cross_group else entity.description or "",
                    "importance": entity.importance,
                    "aliases": list(entity.aliases),
                }
                for entity in entities
            ],
            "aliases": [
                {"entity": alias.entity_key, "alias": alias.alias, "type": alias.alias_type}
                for alias in aliases
            ],
            "relations": [
                {
                    "key": relation.key,
                    "from": relation.from_key,
                    "to": relation.to_key,
                    "kind": relation.kind,
                    "label": relation.label or "",
                    "description": relation.description or "",
                }
                for relation in relations
            ],
        }
        if self.options.compact_import:
            # Same-name entities have already been folded. Only identity evidence
            # is needed to resolve the remaining cross-partition aliases.
            payload["entities"] = [
                {k: v for k, v in row.items() if v and k != "importance"}
                for row in payload["entities"]
            ]
            payload["relations"] = [{k: v for k, v in row.items() if v} for row in payload["relations"]]
        try:
            data = self.runner.run(
                "merge.entities", payload,
                normalize=_merge_defaults if self.options.compact_import else None,
                scope=self._job_label("merge.entities", {"partitions": list(partitions)}),
                compact_payload=lambda: {
                    **payload,
                    "entities": [{**row, "description": row.get("description", "")[:100]} for row in payload["entities"]],
                    "relations": [{**row, "description": row["description"][:80]} for row in payload["relations"]],
                },
            )
        except LLMError as exc:
            if not is_batch_error(exc):
                raise
            self._warn("extract.entity_merge", "实体合并未能完成，保留已有归并和同名匹配", partitions=len(partitions))
            if len(partitions) > 1:
                middle = len(partitions) // 2
                return (self._plan_entity_group(partitions[:middle], cross_group=cross_group)
                        + self._plan_entity_group(partitions[middle:], cross_group=cross_group))
            return []
        return [(data, {relation.key for relation in relations})]

    def _apply_entity_group(self, data, group_relation_keys):
        entities = {entity.key: entity for entity in self.prototype.entities}
        redirects = {}
        for cluster in data.get("clusters") or []:
            members = [str(item) for item in cluster.get("members") or []]
            existing = [item for item in members if item in entities]
            if not existing:
                continue
            canonical = _text(cluster.get("canonical"))
            if canonical not in existing:
                canonical = existing[0]
            target = entities[canonical]
            name = _text(cluster.get("name"))
            if name:
                target.name = name
            for alias in cluster.get("aliases") or []:
                alias_text = _text(alias)
                if alias_text and alias_text not in target.aliases:
                    target.aliases.append(alias_text)
            for member in existing:
                if member != canonical and member in entities:
                    self._merge_entity_fields(target, entities.pop(member))
                    redirects[member] = canonical
        self._redirect_entities(redirects)
        for raw in data.get("aliases") or []:
            entity_key = _text(raw.get("entity"))
            alias_text = _text(raw.get("alias"))
            if not alias_text or self.prototype.entity_by_key(entity_key) is None:
                continue
            self._add_alias(
                Alias(
                    key=f"a:{entity_key}:{len(self.prototype.aliases) + 1}",
                    entity_key=entity_key,
                    alias=alias_text,
                    alias_type=_enum(
                        raw.get("type"),
                        {
                            "formal", "intimate", "mocking", "official", "kinship",
                            "hostile", "nickname", "title", "screen_name", "pen_name",
                            "code_name", "misname", "other",
                        },
                        "nickname",
                    ),
                )
            )
        for raw in data.get("relations") or []:
            relation = self._relation_by_key(_text(raw.get("key")))
            description = _text(raw.get("description"))
            if relation is None or not description:
                continue
            relation.description = description
        for relation in self.prototype.relations:
            if relation.key in group_relation_keys and not (relation.description or "").strip():
                raise ValueError(
                    f"关系 {relation.from_key}->{relation.to_key} 在第 6 步归并后缺少 description"
                )

    def _relation_by_key(self, key: str) -> Relation | None:
        return next((item for item in self.prototype.relations if item.key == key), None)

    def _merge_entity_fields(self, target: Entity, source: Entity) -> None:
        self._merge_profile(target, source)
        if not target.role:
            target.role = source.role
        if source.description and (not target.description or len(source.description) > len(target.description)):
            target.description = source.description
        target.importance = max(target.importance, source.importance)
        for alias in source.aliases:
            if alias not in target.aliases:
                target.aliases.append(alias)

    def _redirect_entities(self, redirects: dict[str, str]) -> None:
        if not redirects:
            return
        # A canonical entity can itself become a member of a later cluster.
        for key, target in reversed(redirects.items()):
            redirects[key] = redirects.get(target, target)
        for alias in self.prototype.aliases:
            alias.entity_key = redirects.get(alias.entity_key, alias.entity_key)
            alias.from_key = redirects.get(alias.from_key, alias.from_key)
        for relation in self.prototype.relations:
            relation.from_key = redirects.get(relation.from_key, relation.from_key)
            relation.to_key = redirects.get(relation.to_key, relation.to_key)
        for item in self.prototype.beat_entities:
            item.entity_key = redirects.get(item.entity_key, item.entity_key)
        for beat in self.prototype.beats:
            beat.location_key = redirects.get(beat.location_key, beat.location_key)
            beat.pov_key = redirects.get(beat.pov_key, beat.pov_key)
        self.prototype.entities = [entity for entity in self.prototype.entities if entity.key not in redirects]
        self.prototype.aliases = _dedupe(
            [alias for alias in self.prototype.aliases if alias.entity_key != alias.from_key or alias.from_key is None],
            lambda item: (item.entity_key, item.from_key, item.alias.casefold()),
        )
        self.prototype.relations = _dedupe(
            [relation for relation in self.prototype.relations if relation.from_key != relation.to_key],
            lambda item: (item.from_key, item.to_key, item.kind, item.label),
        )
        self.prototype.beat_entities = _dedupe(
            self.prototype.beat_entities,
            lambda item: (item.beat_key, item.entity_key),
        )

    def _merge_profile(self, target: Entity, source: Entity) -> None:
        for key, raw in source.profile.items():
            value = _normalize_profile_value(raw)
            if value is None:
                continue
            current = target.profile.get(key)
            if key in _PROFILE_CHAIN:
                if not current:
                    target.profile[key] = value
                else:
                    parts = [part.strip() for part in str(current).split("→") if part.strip()]
                    if value not in parts:
                        target.profile[key] = f"{current} → {value}"
            elif key == "true_identity":
                target.profile[key] = value
            elif key == "arc_start":
                target.profile.setdefault(key, value)
            elif key == "arc_end":
                target.profile[key] = value
            else:
                if not current or len(value) > len(str(current)):
                    target.profile[key] = value

    # ------------------------------------------------------------------ R4 location/pov
    def _resolve_locations(self) -> None:
        entity_by_key = {entity.key: entity for entity in self.prototype.entities}
        locations = [entity for entity in self.prototype.entities if entity.kind == "location"]
        characters = [
            entity for entity in self.prototype.entities
            if entity.kind in {"character", "creature"}
        ]
        by_beat = {}
        for item in self.prototype.beat_entities:
            by_beat.setdefault(item.beat_key, []).append(item)
        for beat in self.prototype.beats:
            location = entity_by_key.get(beat.location_key or "")
            if location is None or location.kind != "location":
                mentioned = [
                    entity_by_key.get(item.entity_key)
                    for item in by_beat.get(beat.key, ())
                ]
                location = next(
                    (entity for entity in mentioned if entity is not None and entity.kind == "location"),
                    None,
                )
            if location is None and beat.slugline:
                slug = _norm(beat.slugline)
                location = next(
                    (entity for entity in locations if _norm(entity.name) and _norm(entity.name) in slug),
                    None,
                )
            beat.location_key = location.key if location else None

            pov = entity_by_key.get(beat.pov_key or "")
            if pov is None or pov.kind not in {"character", "creature"}:
                actors = [
                    entity_by_key.get(item.entity_key)
                    for item in by_beat.get(beat.key, ()) if item.role == "actor"
                ]
                pov = next(
                    (entity for entity in actors if entity is not None and entity.kind in {"character", "creature"}),
                    None,
                )
            if pov is None:
                pov = characters[0] if characters else None
            beat.pov_key = pov.key if pov else None

    # ------------------------------------------------------------------ R5
    def _beat_digests(self, beats: Sequence[Beat]) -> dict[str, dict[str, Any]]:
        entity_by_key = {entity.key: entity for entity in self.prototype.entities}
        cast_by_beat: dict[str, list[dict[str, Any]]] = {}
        for item in self.prototype.beat_entities:
            entity = entity_by_key.get(item.entity_key)
            if entity is not None:
                cast_by_beat.setdefault(item.beat_key, []).append(
                    {"entity": entity.key, "name": entity.name, "role": item.role}
                )
        return {
            beat.key: {
                "key": beat.key,
                "ordinal": beat.ordinal,
                "chapter": beat.chapter_index,
                "title": beat.title,
                "summary": beat.summary[: self.options.beat_summary_chars],
                "story_time": beat.story_time_text or "",
                "location": beat.location_key or "",
                "pov": beat.pov_key or "",
                "cast": cast_by_beat.get(beat.key, [])[:8],
            }
            for beat in beats
        }

    def _entity_brief(self) -> list[dict[str, Any]]:
        return [
            {
                "key": entity.key,
                "kind": entity.kind,
                "name": entity.name,
                "description": (entity.description or "")[:80],
                "importance": entity.importance,
            }
            for entity in self.prototype.entities
        ]

    def _run_global_passes(self, *, story: bool, scenes: bool) -> None:
        beats = list(self._beat_digests(sorted(self.prototype.beats, key=lambda item: item.ordinal)).values())
        entities = self._entity_brief()
        relations = [
            {
                "key": relation.key,
                "from": relation.from_key,
                "to": relation.to_key,
                "kind": relation.kind,
                "label": relation.label or "",
                "strength": relation.strength,
            }
            for relation in self.prototype.relations
        ]
        aliases = [
            {"key": alias.key, "entity": alias.entity_key, "alias": alias.alias, "type": alias.alias_type}
            for alias in self.prototype.aliases
        ]
        windows = (
            ("judge.relation_alias", 50, {"relations": relations, "aliases": aliases}),
            ("judge.plotlines", 95, {"entities": entities}),
            ("judge.timeline", 60, {}),
            ("judge.foreshadow", 150, {}),
            ("judge.causality", 60, {}),
            ("judge.facts", 24, {"entities": entities}),
            ("judge.cast", max(1, self.options.cast_window), {"entities": entities}),
        )
        companions = {}
        if self.options.compact_import:
            companions = {"judge.facts": "judge.causality", "judge.timeline": "judge.plotlines"}
            windows = [
                (task, {"judge.timeline": 32, "judge.facts": 16, "judge.foreshadow": 72}.get(task, size),
                 {"entities": entities} if task == "judge.timeline" else extras)
                for task, size, extras in windows if task not in companions.values()
            ]
        jobs = [
            (task, {"beats": beats[index:index + size], **extras})
            for task, size, extras in windows
            for index in range(0, len(beats), size)
        ]
        if self.options.compact_import:
            # R1 (or video evidence) already provides the cast and scene attributes.
            # Only ask again for beats without cast evidence.
            jobs = [(task, payload) for task, payload in jobs if task != "judge.cast"]
            missing = [beat for beat in beats if not beat["cast"]]
            jobs.extend(("judge.cast", {"beats": missing[i:i+20], "entities": entities})
                        for i in range(0, len(missing), 20))
        # All judgments use the same resolved beat/entity snapshot. Keep a
        # single concurrency budget and apply results only after the reads.
        if story:
            for volumes in self._chapter_groups():
                jobs.append(("judge.chapters", {"volumes": volumes}))
            if scenes and not self.options.compact_import:
                jobs.extend(("judge.scenes", {"beats": beats[i:i + 20], "entities": entities, "mode": "story"})
                            for i in range(0, len(beats), 20))

        def judge(job):
            if job[0] == "judge.chapters":
                return [self._judge_chapters(job[1]["volumes"])]
            return self._call_beat_window(job, companion=companions.get(job[0]))

        responses = self._map_calls(judge, jobs, "叙事结构判定")
        by_task: dict[str, list[dict[str, Any]]] = {}
        for (task, _), chunks in zip(jobs, responses):
            by_task.setdefault(task, []).extend(chunks)
            if task in companions:
                by_task.setdefault(companions[task], []).extend(chunks)
        self._apply_relation_alias(self._merge_judgments(by_task.get("judge.relation_alias", [])))
        self._apply_plotlines(self._merge_judgments(
            by_task.get("judge.plotlines", []), ("plotlines", "beat_plotlines", "plotline"), ("themes", "", ""),
        ))
        self._apply_timeline(self._merge_judgments(by_task.get("judge.timeline", []), ("timelines", "beats", "timeline")))
        self._apply_foreshadow(self._merge_judgments(
            by_task.get("judge.foreshadow", []), ("foreshadows", "foreshadow_events", "foreshadow"),
        ))
        self._apply_causality(self._merge_causality(by_task.get("judge.causality", [])))
        self._apply_facts(self._merge_facts(by_task.get("judge.facts", [])))
        cast = {(item.beat_key, item.entity_key): item for item in self.prototype.beat_entities}
        for data in by_task.get("judge.cast", []):
            self._apply_cast(data, cast)
        if story:
            self._apply_chapters(by_task.get("judge.chapters", []))
            if scenes:
                self._write_scenes(by_task.get("judge.scenes", []))

    @staticmethod
    def _merge_judgments(
        responses: Sequence[dict[str, Any]], *references: tuple[str, str, str],
    ) -> dict[str, Any]:
        if len(responses) == 1:
            return responses[0]
        merged: dict[str, list[dict[str, Any]]] = {}
        named_keys: dict[tuple[str, str], str] = {}
        timeline_offset = 0
        for batch, data in enumerate(responses):
            rows = {
                field: [dict(row) for row in values]
                for field, values in data.items()
                if isinstance(values, list) and all(isinstance(row, dict) for row in values)
            }
            for field, target, reference in references:
                keys = {}
                for row in rows.pop(field, []):
                    label = _norm(_text(row.get("name")) or _text(row.get("subject")))
                    identity = (field, label)
                    key = named_keys.get(identity) if label else None
                    if key is None:
                        key = f"{field}:{batch}:{row['key']}"
                        if label:
                            named_keys[identity] = key
                        merged.setdefault(field, []).append({**row, "key": key})
                    keys[row["key"]] = key
                for row in rows.get(target, []):
                    row[reference] = keys.get(row.get(reference), "")
                    if field == "timelines":
                        row["story_time_order"] = timeline_offset + _clamp(row.get("story_time_order"), 1, 1, 10**8)
                if field == "timelines":
                    timeline_offset = max((row["story_time_order"] for row in rows.get(target, [])), default=timeline_offset)
            for field, values in rows.items():
                merged.setdefault(field, []).extend(values)
        return merged

    def _call_beat_window(self, job: tuple[str, Mapping[str, Any]], *, companion: str | None = None) -> list[dict[str, Any]]:
        task, original = job
        payload = dict(original)
        beats = payload["beats"]
        relevant = {entry["entity"] for beat in beats for entry in beat["cast"]}
        for beat in beats:
            relevant.update((beat["location"], beat["pov"]))
        compact = self.options.compact_import
        if compact:
            evidence = "\n".join(f"{beat['title']} {beat['summary']}" for beat in beats).casefold()
            relevant.update(e.key for e in self.prototype.entities if e.name and e.name.casefold() in evidence)
            relevant.update(a.entity_key for a in self.prototype.aliases if a.alias and a.alias.casefold() in evidence)
        limit = 0 if compact else 180
        if len(payload.get("entities", ())) > limit:
            payload["entities"] = [row for row in payload["entities"] if row["key"] in relevant]
        if len(payload.get("relations", ())) > limit:
            payload["relations"] = [row for row in payload["relations"] if row["from"] in relevant and row["to"] in relevant]
        if len(payload.get("aliases", ())) > limit:
            evidence = "\n".join(f"{beat['title']} {beat['summary']}" for beat in beats).casefold()
            payload["aliases"] = [
                row for row in payload["aliases"]
                if row["entity"] in relevant and row["alias"].casefold() in evidence
            ]

        if compact and task == "judge.relation_alias" and not payload["relations"] and not payload["aliases"]:
            return []
        if compact and "entities" in payload:
            payload["entities"] = [{k: row[k] for k in ("key", "kind", "name")} for row in payload["entities"]]

        def validate(data):
            if task == "judge.facts":
                self._validate_fact_fields(data)
            elif task == "judge.timeline":
                names = set()
                for row in data["timelines"]:
                    name = _text(row.get("name"))
                    if name and (name in names or not (_text(row.get("description")) or _text(row.get("anchor_note")))):
                        raise ValueError(f"时间线 {name!r} 须使用唯一名称并提供非空 description")
                    names.add(name)
            elif task == "judge.foreshadow":
                subjects = set()
                for row in data["foreshadows"]:
                    subject = _text(row.get("subject"))
                    if subject and subject in subjects:
                        raise ValueError(f"伏笔主题 {subject!r} 重复。合并重复条目，并同步调整事件引用")
                    subjects.add(subject)
            for field in {
                "judge.causality": ("beat_edges",),
                "judge.foreshadow": ("foreshadow_events",),
                "judge.relation_alias": ("relation_events", "alias_events"),
            }.get(companion or task, ()):
                for row in data.get(field, ()):
                    if not any(_text(row.get(name)) for name in ("description", "meaning", "note")):
                        raise ValueError(f"{field} 的事件必须说明本拍中发生的变化。没有证据的条目可省略")

        def normalize(data):
            if compact:
                data = expand_judgment(data)
            return self._ground_facts(payload, data) if task == "judge.facts" else data

        try:
            return [self._timed_call(
                task, judgment_input(task, payload) if compact else payload, companion=companion,
                retry_truncated=len(beats) <= 1, continue_truncated=not companion and len(beats) <= 1,
                normalize=normalize,
                validate=validate,
            )]
        except LLMError as exc:
            if not is_batch_error(exc):
                raise
            if companion:
                primary = self._call_beat_window((task, payload))
                extra = self._call_beat_window((companion, payload))
                # Extra keys are permitted by the individual schemas. Never apply
                # unvalidated rows from the other half of a failed combined request.
                return [{k: v for k, v in part.items() if k in self.runner.prompts.get(name).schema["properties"]}
                        for name, parts in ((task, primary), (companion, extra)) for part in parts]
            if self.options.compact_import and len(beats) <= 6 and not is_length_error(exc):
                self._warn("extract.judgment", f"{task} 未能补充当前窗口，已保留原有抽取结果", beats=len(beats))
                return []
            if len(beats) > 1:
                middle = len(beats) // 2
                return (
                    self._call_beat_window((task, {**payload, "beats": beats[:middle]}))
                    + self._call_beat_window((task, {**payload, "beats": beats[middle:]}))
                )
            self._warn("extract.judgment", f"{task} 未能补充当前拍，已保留此前抽取结果",
                       beat=beats[0]["key"] if beats else None)
            return []

    @staticmethod
    def _ground_facts(payload: Mapping[str, Any], data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        beat_keys = {beat["key"] for beat in payload["beats"]}
        entity_keys = {entity["key"] for entity in payload["entities"]}
        result = dict(data)
        # Missing/malformed required fields still go to the schema repair. Discard claims
        # that explicitly cite evidence or entities outside the supplied window.
        facts = result.get("facts")
        if not isinstance(facts, list) or any(not isinstance(fact, dict) for fact in facts):
            return result
        rejected = {
            _text(fact.get("key")) for fact in facts
            if (_text(fact.get("reveal_beat")) and _text(fact["reveal_beat"]) not in beat_keys)
            or (_text(fact.get("about")) and _text(fact["about"]) not in entity_keys)
        }
        result["facts"] = [fact for fact in facts if _text(fact.get("key")) not in rejected]
        knowledge = result.get("knowledge")
        if isinstance(knowledge, list):
            known = {_text(fact.get("key")) for fact in result["facts"]}
            result["knowledge"] = [
                item for item in knowledge
                if not isinstance(item, dict)
                or not {"fact", "entity", "since_beat"} <= item.keys()
                or (_text(item["fact"]) in known and _text(item["entity"]) in entity_keys
                    and _text(item["since_beat"]) in beat_keys)
            ]
            removed = len(knowledge) - len(result["knowledge"])
        else:
            removed = 0
        if rejected or removed:
            logger.warning("事实判定已略过无有效引用的条目 facts=%d knowledge=%d", len(facts) - len(result["facts"]), removed)
        return result

    @staticmethod
    def _validate_fact_fields(data: Mapping[str, Any]) -> None:
        fact_keys = set()
        for fact in data["facts"]:
            key = fact["key"].strip()
            if not key or key in fact_keys or not fact["statement"].strip():
                raise ValueError(f"事实 {key!r} 必须有唯一的 key 和非空 statement")
            fact_keys.add(key)
        for item in data["knowledge"]:
            if item["state"] == "knows" and not _text(item.get("learned_from")):
                raise ValueError(f"认知 {item['fact']} 缺少具体的 learned_from，请提供原文依据或省略")
        for rule in data["world_rules"]:
            if not all(_text(rule.get(field)) for field in ("name", "statement", "description")):
                raise ValueError("世界规则缺少 name/statement/description，请补充证据或省略")

    def _apply_relation_alias(self, data: Mapping[str, Any]) -> None:
        relation_keys = {relation.key for relation in self.prototype.relations}
        alias_keys = {alias.key for alias in self.prototype.aliases}
        alias_key_by_text = {alias.alias: alias.key for alias in self.prototype.aliases}
        beat_keys = {beat.key for beat in self.prototype.beats}
        raw_alias_events = data.get("alias_events") or []
        for raw in data.get("relation_events") or []:
            relation_key = _text(raw.get("relation"))
            beat_key = _text(raw.get("beat"))
            if relation_key not in relation_keys or beat_key not in beat_keys:
                continue
            status = _enum(raw.get("status"), {"start", "changed", "end"}, "changed")
            self.prototype.relation_events.append(
                RelationEvent(
                    relation_key=relation_key,
                    beat_key=beat_key,
                    status=status,
                    publicity=_enum(raw.get("publicity"), {"public", "secret", "rumored"}, "public"),
                    description=_optional(raw.get("description")) or _optional(raw.get("meaning")) or _optional(raw.get("note")),
                )
            )
        accepted_alias_events = 0
        for raw in raw_alias_events:
            alias_key = _text(raw.get("alias"))
            if alias_key not in alias_keys:
                alias_key = alias_key_by_text.get(alias_key, alias_key)
            beat_key = _text(raw.get("beat"))
            if alias_key not in alias_keys or beat_key not in beat_keys:
                logger.warning(
                    "judge.relation_alias 忽略无法匹配的称呼事件 alias=%r beat=%r",
                    raw.get("alias"),
                    raw.get("beat"),
                )
                continue
            accepted_alias_events += 1
            self.prototype.alias_events.append(
                AliasEvent(
                    alias_key=alias_key,
                    beat_key=beat_key,
                    status=_enum(raw.get("status"), {"start", "end"}, "start"),
                    description=_optional(raw.get("description")) or _optional(raw.get("meaning")) or _optional(raw.get("note")),
                )
            )
        logger.info(
            "judge.relation_alias alias_events raw=%d accepted=%d",
            len(raw_alias_events),
            accepted_alias_events,
        )
        self._normalize_relation_events()
        self._normalize_alias_events()

    def _beat_ordinal(self, beat_key: str) -> int:
        beat = next((item for item in self.prototype.beats if item.key == beat_key), None)
        return beat.ordinal if beat else 0

    def _normalize_relation_events(self) -> None:
        by_relation: dict[str, list[RelationEvent]] = {}
        for event in self.prototype.relation_events:
            by_relation.setdefault(event.relation_key, []).append(event)
        normalized: list[RelationEvent] = []
        for events in by_relation.values():
            events.sort(key=lambda item: self._beat_ordinal(item.beat_key))
            started: int | None = None
            ended = False
            for event in events:
                ordinal = self._beat_ordinal(event.beat_key)
                if event.status == "start":
                    if started is not None:
                        continue
                    started = ordinal
                    normalized.append(event)
                elif event.status == "changed":
                    if started is None or ordinal < started:
                        continue
                    normalized.append(event)
                else:  # end
                    if started is None or ended or ordinal < started:
                        continue
                    ended = True
                    normalized.append(event)
        self.prototype.relation_events = normalized

    def _normalize_alias_events(self) -> None:
        by_alias: dict[str, list[AliasEvent]] = {}
        for event in self.prototype.alias_events:
            by_alias.setdefault(event.alias_key, []).append(event)
        normalized: list[AliasEvent] = []
        ordinals = {beat.key: beat.ordinal for beat in self.prototype.beats}
        last_cast: dict[str, str] = {}
        for item in self.prototype.beat_entities:
            if ordinals.get(item.beat_key, 0) > ordinals.get(last_cast.get(item.entity_key, ""), 0):
                last_cast[item.entity_key] = item.beat_key
        aliases = {alias.key: alias.entity_key for alias in self.prototype.aliases}
        last_ordinal = max(ordinals.values(), default=0)
        for alias, events in by_alias.items():
            events.sort(key=lambda item: self._beat_ordinal(item.beat_key))
            started: int | None = None
            ended = False
            for event in events:
                ordinal = self._beat_ordinal(event.beat_key)
                if event.status == "start":
                    if started is not None:
                        continue
                    started = ordinal
                    normalized.append(event)
                else:  # end
                    if started is None or ended or ordinal < started:
                        continue
                    ended = True
                    normalized.append(event)
            final_beat = last_cast.get(aliases.get(alias, ""))
            if not ended and started is not None and final_beat and started < ordinals[final_beat] < last_ordinal:
                normalized.append(AliasEvent(alias_key=alias, beat_key=final_beat, status="end",
                                             description="目标人物最后一次出现，后续未再记录该称呼"))
        self.prototype.alias_events = normalized

    def _apply_plotlines(self, data: Mapping[str, Any]) -> None:
        beat_keys = {beat.key for beat in self.prototype.beats}
        for raw in data.get("plotlines") or []:
            name = _text(raw.get("name"))
            if not name:
                continue
            key = _text(raw.get("key")) or f"plotline:{len(self.prototype.plotlines) + 1}"
            if any(item.key == key for item in self.prototype.plotlines):
                continue
            self.prototype.plotlines.append(
                Plotline(
                    key=key,
                    name=name,
                    kind=_enum(raw.get("kind"), _PLOTLINE_KINDS, "sub"),
                    description=_optional(raw.get("description")),
                )
            )
        plotline_keys = {item.key for item in self.prototype.plotlines}
        for raw in data.get("beat_plotlines") or []:
            if _text(raw.get("beat")) not in beat_keys or _text(raw.get("plotline")) not in plotline_keys:
                continue
            self.prototype.beat_plotlines.append(
                BeatPlotline(
                    beat_key=_text(raw.get("beat")),
                    plotline_key=_text(raw.get("plotline")),
                    description=_text(raw.get("description")) or _text(raw.get("meaning")),
                )
            )
        for raw in data.get("themes") or []:
            name = _text(raw.get("name"))
            if not name:
                continue
            self.prototype.themes.append(
                Theme(
                    key=_text(raw.get("key")) or f"theme:{len(self.prototype.themes) + 1}",
                    name=name,
                    statement=_text(raw.get("statement")),
                    description=_optional(raw.get("description")) or _optional(raw.get("note")),
                    motif=_optional(raw.get("motif")),
                )
            )
        self.prototype.beat_plotlines = _dedupe(
            self.prototype.beat_plotlines, lambda item: (item.beat_key, item.plotline_key)
        )

    def _apply_timeline(self, data: Mapping[str, Any]) -> None:
        for raw in data.get("timelines") or []:
            name = _text(raw.get("name"))
            if not name:
                continue
            key = _text(raw.get("key")) or f"timeline:{len(self.prototype.timelines) + 1}"
            if any(item.key == key for item in self.prototype.timelines):
                continue
            description = _text(raw.get("description")) or _text(raw.get("anchor_note"))
            if not description:
                raise ValueError(f"时间线 {name!r} 缺少 description")
            self.prototype.timelines.append(
                Timeline(
                    key=key,
                    name=name,
                    kind=_enum(raw.get("kind"), _TIMELINE_KINDS, "main"),
                    description=description,
                )
            )
        if not self.prototype.timelines:
            self.prototype.timelines.append(
                Timeline(key="timeline:main", name="主线", kind="main", description="主线")
            )
        timeline_keys = {item.key for item in self.prototype.timelines}
        default = self.prototype.timelines[0]
        beat_by_key = {beat.key: beat for beat in self.prototype.beats}
        for index, raw in enumerate(data.get("beats") or [], start=1):
            beat = beat_by_key.get(_text(raw.get("beat")))
            if beat is None:
                continue
            timeline_key = _text(raw.get("timeline"))
            beat.timeline_key = timeline_key if timeline_key in timeline_keys else default.key
            beat.story_time_text = _optional(raw.get("story_time_text")) or beat.story_time_text
            order = raw.get("story_time_order")
            beat.story_time_order = _clamp(order, index, 1, 10**9)
        last_text_by_chapter: dict[int, str] = {}
        last_text: str | None = None
        for index, beat in enumerate(sorted(self.prototype.beats, key=lambda item: item.ordinal), start=1):
            if not beat.timeline_key:
                beat.timeline_key = default.key
            if beat.story_time_order is None:
                beat.story_time_order = index
            if not (beat.story_time_text or "").strip():
                chapter = (
                    self.source.chapters[beat.chapter_index]
                    if 0 <= beat.chapter_index < len(self.source.chapters)
                    else None
                )
                fallback = (
                    last_text_by_chapter.get(beat.chapter_index)
                    or last_text
                    or (chapter.title if chapter is not None else "")
                    or "未知时间"
                )
                logger.warning(
                    "拍 %s 缺少 story_time_text，已回填为 %r",
                    beat.key,
                    fallback,
                )
                beat.story_time_text = fallback
            last_text_by_chapter[beat.chapter_index] = beat.story_time_text
            last_text = beat.story_time_text

    def _merge_causality(self, responses: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        """拼接各窗口的拍边及状态变化并去重。"""
        merged: dict[str, Any] = {"beat_edges": [], "state_changes": []}
        seen: set[tuple[str, str, str]] = set()
        seen_changes: set[tuple[str, str, str]] = set()
        for data in responses:
            for raw in data.get("beat_edges") or []:
                signature = (
                    _text(raw.get("from")),
                    _text(raw.get("to")),
                    _text(raw.get("kind")),
                )
                if signature in seen:
                    continue
                seen.add(signature)
                merged["beat_edges"].append(raw)
            for raw in data.get("state_changes") or []:
                signature = (
                    _text(raw.get("entity")),
                    _text(raw.get("beat")),
                    _text(raw.get("field")),
                )
                if signature in seen_changes:
                    continue
                seen_changes.add(signature)
                merged["state_changes"].append(raw)
        logger.info(
            "judge.causality windows=%d edges=%d state_changes=%d",
            len(responses),
            len(merged["beat_edges"]),
            len(merged["state_changes"]),
        )
        return merged

    def _merge_facts(self, responses: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        """为每个窗口的事实与认知引用加前缀，避免同名 key 冲突。"""
        merged: dict[str, Any] = {"facts": [], "knowledge": [], "world_rules": []}
        seen_rules: set[tuple[str, str]] = set()
        for window_index, data in enumerate(responses):
            for fact_index, raw in enumerate(data.get("facts") or [], start=1):
                item = dict(raw)
                key = _text(item.get("key")) or f"f{fact_index}"
                item["key"] = f"w{window_index}:{key}"
                merged["facts"].append(item)
            for raw in data.get("knowledge") or []:
                item = dict(raw)
                fact_key = _text(item.get("fact"))
                if fact_key:
                    item["fact"] = f"w{window_index}:{fact_key}"
                merged["knowledge"].append(item)
            for raw in data.get("world_rules") or []:
                signature = (_text(raw.get("name")), _text(raw.get("statement")))
                if signature in seen_rules:
                    continue
                seen_rules.add(signature)
                merged["world_rules"].append({**raw, "key": f"w{window_index}:{raw['key']}"})
        logger.info(
            "judge.facts windows=%d facts=%d knowledge=%d world_rules=%d",
            len(responses),
            len(merged["facts"]),
            len(merged["knowledge"]),
            len(merged["world_rules"]),
        )
        return merged

    def _apply_facts(self, data: Mapping[str, Any]) -> None:
        beat_keys = {beat.key for beat in self.prototype.beats}
        entity_keys = {entity.key for entity in self.prototype.entities}
        fact_keys: set[str] = set()
        for raw in data.get("facts") or []:
            statement = _text(raw.get("statement"))
            if not statement:
                continue
            key = _text(raw.get("key")) or f"fact:{len(self.prototype.facts) + 1}"
            if key in fact_keys:
                continue
            fact_keys.add(key)
            reveal = _text(raw.get("reveal_beat"))
            about = _text(raw.get("about"))
            self.prototype.facts.append(
                Fact(
                    key=key,
                    statement=statement,
                    kind=_enum(raw.get("kind"), _FACT_KINDS, "event"),
                    truth=_bool(raw.get("truth"), True),
                    reveal_beat=reveal if reveal in beat_keys else None,
                    about_key=about if about in entity_keys else None,
                    importance=_clamp(raw.get("importance"), 3, 1, 5),
                    description=_optional(raw.get("description")) or _optional(raw.get("note")),
                )
            )
        world_rules = data.get("world_rules") or []
        existing_rule_keys = {rule.key for rule in self.prototype.world_rules}
        for index, raw in enumerate(world_rules, start=1):
            name = _text(raw.get("name"))
            statement = _text(raw.get("statement"))
            description = _text(raw.get("description"))
            if not name or not statement or not description:
                raise ValueError(f"第 11 步 world_rule 第 {index} 条缺少 name/statement/description")
            key = _text(raw.get("key")) or f"rule:{len(self.prototype.world_rules) + 1}"
            if key in existing_rule_keys:
                continue
            existing_rule_keys.add(key)
            self.prototype.world_rules.append(
                WorldRule(
                    key=key,
                    name=name,
                    kind=_enum(
                        raw.get("kind"),
                        {"physical", "social", "magic", "tech", "legal", "other"},
                        "other",
                    ),
                    statement=statement,
                    description=description,
                    cost=_optional(raw.get("cost")),
                    limits=_optional(raw.get("limits")),
                    exceptions=_optional(raw.get("exceptions")),
                    enforcement=_optional(raw.get("enforcement")),
                )
            )
        for raw in data.get("knowledge") or []:
            fact_key = _text(raw.get("fact"))
            entity_key = _text(raw.get("entity"))
            since = _text(raw.get("since_beat"))
            if fact_key not in fact_keys or entity_key not in entity_keys or since not in beat_keys:
                continue
            state = _enum(raw.get("state"), {"knows", "suspects", "unaware", "misled"}, "knows")
            learned_from = _optional(raw.get("learned_from")) or _optional(raw.get("evidence"))
            if state == "knows" and not learned_from:
                raise ValueError(
                    f"知晓事实 {fact_key} 的实体 {entity_key} 缺少 learned_from"
                )
            self.prototype.knowledge.append(
                KnowledgeCandidate(
                    key=f"knowledge:{len(self.prototype.knowledge) + 1}",
                    fact_key=fact_key,
                    entity_key=entity_key,
                    state=state,
                    since_beat=since,
                    learned_from=learned_from,
                    description=_optional(raw.get("description")) or _optional(raw.get("note")),
                )
            )

    def _apply_causality(self, data: Mapping[str, Any]) -> None:
        beat_keys = {beat.key for beat in self.prototype.beats}
        entity_keys = {entity.key for entity in self.prototype.entities}
        for raw in data.get("beat_edges") or []:
            from_key = _text(raw.get("from"))
            to_key = _text(raw.get("to"))
            if from_key not in beat_keys or to_key not in beat_keys or from_key == to_key:
                continue
            description = _text(raw.get("description")) or _text(raw.get("note")) or _text(raw.get("meaning"))
            if not description:
                raise ValueError(f"拍边 {from_key}->{to_key} 缺少 description")
            self.prototype.beat_edges.append(
                BeatEdge(
                    from_beat=from_key,
                    to_beat=to_key,
                    kind=_enum(raw.get("kind"), {"causes", "enables", "blocks", "prevents", "echoes"}, "causes"),
                    description=description,
                )
            )
        for raw in data.get("state_changes") or []:
            entity_key = _text(raw.get("entity"))
            beat_key = _text(raw.get("beat"))
            if entity_key not in entity_keys or beat_key not in beat_keys:
                continue
            field = _enum(
                raw.get("field"),
                {"status", "location", "identity", "ability", "possession", "appearance", "affiliation"},
                "status",
            )

            def _label(value: str | None) -> str | None:
                text = _text(value)
                if not text:
                    return None
                entity = self.prototype.entity_by_key(text)
                return entity.name if entity is not None else text

            self.prototype.state_changes.append(
                StateChangeCandidate(
                    key=f"state:{len(self.prototype.state_changes) + 1}",
                    entity_key=entity_key,
                    beat_key=beat_key,
                    field=field,
                    from_value=_label(raw.get("old")),
                    to_value=_label(raw.get("new")),
                    reason=_optional(raw.get("cause")),
                )
            )
        self.prototype.beat_edges = _dedupe(
            self.prototype.beat_edges, lambda item: (item.from_beat, item.to_beat, item.kind)
        )

    def _apply_foreshadow(self, data: Mapping[str, Any]) -> None:
        beat_keys = {beat.key for beat in self.prototype.beats}
        foreshadow_keys: set[str] = set()
        for raw in data.get("foreshadows") or []:
            subject = _text(raw.get("subject"))
            if not subject:
                continue
            key = _text(raw.get("key")) or f"foreshadow:{len(self.prototype.foreshadows) + 1}"
            if key in foreshadow_keys:
                continue
            foreshadow_keys.add(key)
            self.prototype.foreshadows.append(
                Foreshadow(
                    key=key,
                    subject=subject,
                    kind=_enum(raw.get("kind"), _FORESHADOW_KINDS, "mystery"),
                    payoff_expectation=_optional(raw.get("payoff_expectation")),
                    importance=_clamp(raw.get("importance"), 2, 1, 5),
                    description=_optional(raw.get("description")) or _optional(raw.get("note")),
                )
            )
        for raw in data.get("foreshadow_events") or []:
            foreshadow_key = _text(raw.get("foreshadow"))
            beat_key = _text(raw.get("beat"))
            if foreshadow_key not in foreshadow_keys or beat_key not in beat_keys:
                continue
            self.prototype.foreshadow_events.append(
                ForeshadowEvent(
                    foreshadow_key=foreshadow_key,
                    beat_key=beat_key,
                    status=_enum(raw.get("status"), {"planted", "emphasized", "paid", "subverted"}, "planted"),
                    description=_optional(raw.get("description")) or _optional(raw.get("meaning")) or _optional(raw.get("note")),
                )
            )
        self._normalize_foreshadow_events()

    def _normalize_foreshadow_events(self) -> None:
        by_foreshadow: dict[str, list[ForeshadowEvent]] = {}
        for event in self.prototype.foreshadow_events:
            by_foreshadow.setdefault(event.foreshadow_key, []).append(event)
        normalized: list[ForeshadowEvent] = []
        for events in by_foreshadow.values():
            events.sort(key=lambda item: self._beat_ordinal(item.beat_key))
            planted: int | None = None
            terminal = False
            for event in events:
                ordinal = self._beat_ordinal(event.beat_key)
                if event.status == "planted":
                    if planted is not None:
                        continue
                    planted = ordinal
                    normalized.append(event)
                elif event.status == "emphasized":
                    normalized.append(event)
                else:  # paid / subverted
                    if planted is None or ordinal <= planted or terminal:
                        continue
                    terminal = True
                    normalized.append(event)
        self.prototype.foreshadow_events = normalized

    def _apply_cast(self, data: Mapping[str, Any], cast: dict) -> None:
        beat_keys = {beat.key for beat in self.prototype.beats}
        entity_keys = {entity.key for entity in self.prototype.entities}
        for raw in data.get("beat_entities") or []:
            beat_key = _text(raw.get("beat"))
            entity_key = _text(raw.get("entity"))
            if beat_key not in beat_keys or entity_key not in entity_keys:
                continue
            self._upsert_beat_entity(
                beat_key,
                entity_key,
                cast=cast, role=_enum(raw.get("role"), set(_ROLE_RANK), "actor"),
                appearance=_optional(raw.get("appearance")),
                emotion=_optional(raw.get("emotion")),
            )

    # ------------------------------------------------------------------ R6.1 chapters
    def _chapter_groups(self) -> list:
        volumes = self.source.volumes or ()
        beats_by_chapter: dict[int, list[dict[str, Any]]] = {}
        for beat in sorted(self.prototype.beats, key=lambda item: item.ordinal):
            digest = {"key": beat.key, "title": beat.title, "summary": beat.summary[:self.options.beat_summary_chars]}
            if self.options.compact_import:
                digest = {"summary": beat.summary or beat.title}
            beats_by_chapter.setdefault(beat.chapter_index, []).append(digest)
        payload_volumes = [
            {"volume_index": volume.index, "title": volume.title, "chapters": [
                {"chapter_index": chapter.index, "no": chapter.number, "title": chapter.title,
                 "beats": beats_by_chapter.get(chapter.index, [])}
                for chapter in volume.chapters
            ]}
            for volume in volumes
        ]

        groups = [
            {"volume_index": volume["volume_index"], "title": volume["title"], "chapters": volume["chapters"][offset:offset + 8]}
            for volume in payload_volumes for offset in range(0, len(volume["chapters"]), 8)
        ]
        if not groups:
            return []
        return [payload_volumes] if len(groups) == len(payload_volumes) else [[group] for group in groups]

    def _judge_chapters(self, items):
        def validate(data):
            manuscripts = {item["volume_index"]: item for item in data["manuscripts"]}
            for volume in items:
                index = volume["volume_index"]
                if index not in manuscripts or not all(_text(manuscripts[index].get(field)) for field in ("premise", "theme_line")):
                    raise ValueError(f"卷 {index} 缺少合法的稿信息。请使用输入编号并填写 premise 和 theme_line")

        payload = {"volumes": items}
        try:
            return self._timed_call(
                "judge.chapters", payload, validate=validate,
                continue_truncated=len(items) == 1 and len(items[0]["chapters"]) == 1,
                compact_payload=lambda: {"volumes": [
                    {**volume, "chapters": [
                        {**chapter, "beats": [
                            {**beat, "summary": beat["summary"][:60]}
                            for beat in chapter["beats"]
                        ]}
                        for chapter in volume["chapters"]
                    ]}
                    for volume in items
                ]},
            )
        except LLMError as exc:
            if not is_batch_error(exc):
                raise
            if len(items) > 1:
                middle = len(items) // 2
                left, right = self._judge_chapters(items[:middle]), self._judge_chapters(items[middle:])
                return {key: left[key] + right[key] for key in ("manuscripts", "chapters")}
            volume = items[0]
            chapters = volume["chapters"]
            if len(chapters) < 2:
                self._warn("extract.chapters", "整理章节失败，使用原文标题和已提取的情节",
                           volume=volume["volume_index"])
                return {"manuscripts": [], "chapters": []}
            middle = len(chapters) // 2
            left, right = (self._judge_chapters([{**volume, "chapters": part}]) for part in (chapters[:middle], chapters[middle:]))
            return {"manuscripts": left["manuscripts"] or right["manuscripts"], "chapters": left["chapters"] + right["chapters"]}

    def _apply_chapters(self, responses) -> None:
        volumes = self.source.volumes or ()
        beats_by_chapter = {}
        for beat in sorted(self.prototype.beats, key=lambda item: item.ordinal):
            beats_by_chapter.setdefault(beat.chapter_index, []).append(beat)
        data = {key: [row for response in responses for row in response[key]] for key in ("manuscripts", "chapters")}
        manuscripts: dict[int, list[dict[str, Any]]] = {}
        for item in data["manuscripts"]:
            manuscripts.setdefault(item["volume_index"], []).append(item)
        for volume in volumes:
            notes = manuscripts.get(volume.index, [])
            raw = notes[0] if notes else {}
            summaries = [beat.summary for chapter in volume.chapters for beat in beats_by_chapter.get(chapter.index, [])]
            premise = _text(raw.get("premise")) or "；".join(summaries[:3])[:400] or volume.title
            theme_line = _text(raw.get("theme_line")) or (summaries[-1][:120] if summaries else volume.title)
            if len(notes) > 1:
                sample = [notes[index] for index in sorted({0, len(notes) // 2, len(notes) - 1})]
                premise = "；".join(dict.fromkeys(_text(row.get("premise"))[:130] for row in sample))
                theme_line = "；".join(dict.fromkeys(_text(row.get("theme_line"))[:60] for row in sample))
            form = _enum(raw.get("form"), {"novel", "short_story", "script", "treatment", "synopsis", "outline"}, self._kind())
            self.prototype.manuscripts.append(
                ManuscriptPlan(
                    volume_index=volume.index,
                    title=_text(raw.get("title")) or volume.title or self.source.title,
                    logline=_text(raw.get("logline")) or volume.title or self.source.title,
                    form=form,
                    premise=premise,
                    theme_line=theme_line,
                )
            )
        chapter_info = {int(item.get("chapter_index", -1)): item for item in data.get("chapters") or []}
        for volume in volumes:
            for chapter in volume.chapters:
                raw = chapter_info.get(chapter.index, {})
                beats = beats_by_chapter.get(chapter.index, [])
                first = min(beats, key=lambda item: item.ordinal) if beats else None
                last = max(beats, key=lambda item: item.ordinal) if beats else None
                self.prototype.episodes.append(
                    EpisodePlan(
                        chapter_index=chapter.index,
                        volume_index=volume.index,
                        no=chapter.number,
                        title=_text(raw.get("title")) or chapter.title,
                        logline=_text(raw.get("logline")) or (first.summary[:120] if first else chapter.title),
                        hook=_text(raw.get("hook")) or (first.title if first else chapter.title),
                        cliffhanger=_text(raw.get("cliffhanger")) or (last.summary[-80:] if last else ""),
                    )
                )

    # ------------------------------------------------------------------ R6.2 scenes
    def _write_scenes(self, responses) -> None:
        beats = self.prototype.beats
        for data in responses:
            self._apply_scenes(data)
        existing = {scene.beat_key: scene for scene in self.prototype.scenes}
        for beat in beats:
            if beat.key not in existing:
                self.prototype.scenes.append(self._default_scene(beat))
        self._assign_scene_ordinals()

    def _apply_scenes(self, data: Mapping[str, Any]) -> None:
        beat_by_key = {beat.key: beat for beat in self.prototype.beats}
        entity_keys = {entity.key for entity in self.prototype.entities}
        existing = {scene.beat_key: scene for scene in self.prototype.scenes}
        for raw in data.get("scenes") or []:
            beat = beat_by_key.get(_text(raw.get("beat")))
            if beat is None:
                continue
            scene = existing.get(beat.key)
            if scene is None:
                scene = self._default_scene(beat)
                existing[beat.key] = scene
                self.prototype.scenes.append(scene)
            scene.slugline = _text(raw.get("slugline")) or scene.slugline
            scene.int_ext = _enum(raw.get("int_ext"), {"内", "外", "内外"}, scene.int_ext)
            scene.time_of_day = _enum(raw.get("time_of_day"), {"日", "夜", "晨", "黄昏", "不定"}, scene.time_of_day)
            scene.story_time_text = _text(raw.get("story_time_text")) or scene.story_time_text
            scene.summary = _text(raw.get("summary")) or scene.summary
            location = _text(raw.get("location"))
            pov = _text(raw.get("pov"))
            if location in entity_keys:
                scene.location_key = location
            if pov in entity_keys:
                scene.pov_key = pov
            scene.bgm = _optional(raw.get("bgm"))

    def _default_scene(self, beat: Beat) -> ScenePlan:
        chapter = self.source.chapter(beat.chapter_index)
        return ScenePlan(
            beat_key=beat.key,
            chapter_index=beat.chapter_index,
            volume_index=self._chapter_volume.get(beat.chapter_index, 0),
            ordinal=0,
            slugline=beat.slugline.strip() or f"内 {chapter.title} 日",
            int_ext=beat.int_ext if beat.int_ext in {"内", "外", "内外"} else "内",
            time_of_day=beat.time_of_day if beat.time_of_day in {"日", "夜", "晨", "黄昏", "不定"} else "不定",
            story_time_text=beat.story_time_text or "",
            summary=beat.summary[: self.options.beat_summary_chars],
            location_key=beat.location_key,
            pov_key=beat.pov_key,
            word_count=max(0, beat.source_end - beat.source_start),
            bgm=None,
        )

    def _assign_scene_ordinals(self) -> None:
        beat_by_key = {beat.key: beat for beat in self.prototype.beats}
        by_chapter: dict[int, list[ScenePlan]] = {}
        for scene in self.prototype.scenes:
            beat = beat_by_key.get(scene.beat_key)
            if beat is None:
                continue
            scene.chapter_index = beat.chapter_index
            scene.volume_index = self._chapter_volume.get(beat.chapter_index, 0)
            scene.word_count = max(0, beat.source_end - beat.source_start)
            by_chapter.setdefault(beat.chapter_index, []).append(scene)
        for scenes in by_chapter.values():
            scenes.sort(key=lambda item: beat_by_key[item.beat_key].ordinal)
            for ordinal, scene in enumerate(scenes, start=1):
                scene.ordinal = ordinal


__all__ = ["Extraction", "ExtractionPipeline"]
