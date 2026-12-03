"""六段抽取流水线：结构、语义、归并、拍联系、全局判定、落库前整理。"""
from __future__ import annotations

import logging
import re
import time
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping, Sequence

from ..errors import LLMError, LLMOutputError, PromptError, ValidationError
from ..source.model import BeatSourceSpan, SourceBook, SourceChapter, SourceSegment, SourceSentence
from ..source.segment import split_sentences
from ..types import BuildOptions, Usage, Warning
from .model import (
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
from .runner import TaskRunner

logger = logging.getLogger("storydb.extract")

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
PLOTLINE_KINDS = {"main", "sub", "romance", "revenge", "mystery", "growth", "other"}
FACT_KINDS = {"identity", "secret", "event", "ability", "relationship", "world", "possession"}
STATE_FIELDS = {
    "status",
    "location",
    "identity",
    "ability",
    "possession",
    "appearance",
    "affiliation",
}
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
RULE_KINDS = {"physical", "social", "magic", "tech", "legal", "other"}
EDGE_KINDS = {"causes", "enables", "blocks", "prevents", "echoes"}
CAST_ROLES = {"actor", "witness", "mentioned"}
RELATION_PUBLICITY = {"public", "secret", "rumored"}
TIMELINE_KINDS = {"main", "flashback", "reincarnation", "parallel", "dream", "simulation"}
INT_EXT_VALUES = {"内", "外", "内外"}
TIME_OF_DAY_VALUES = {"日", "夜", "晨", "黄昏", "不定"}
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


def _norm(value: str) -> str:
    return re.sub(r"\s+", "", value).casefold()


def _as_list(value: Any) -> list[Any]:
    if value is None:
        return []
    return value if isinstance(value, list) else []


_ADDRESS_PUNCT = set("，。！？!?；;：:、,.…“”\"'（）()[]【】{}<>《》\n\r\t")
_ADDRESS_BAD_END = set("的了啊呢吧吗呀哦嘛")


def _valid_address_term(term: str) -> bool:
    text = term.strip()
    if not 1 <= len(text) <= 12:
        return False
    if any(ch in _ADDRESS_PUNCT or ch.isspace() for ch in text):
        return False
    if text[-1] in _ADDRESS_BAD_END or "的" in text:
        return False
    return True


def _text(value: Any, default: str = "") -> str:
    return value.strip() if isinstance(value, str) else default


def _optional_text(value: Any) -> str | None:
    text = _text(value)
    return text or None


def _enum(value: Any, allowed: set[str], default: str) -> str:
    text = _text(value).lower()
    return text if text in allowed else default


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
    _entities: dict[tuple[str, str], Entity] = field(default_factory=dict)
    _aliases: dict[str, Entity] = field(default_factory=dict)
    _plotlines: dict[str, Plotline] = field(default_factory=dict)
    _facts: dict[str, Fact] = field(default_factory=dict)
    _foreshadows: dict[str, Foreshadow] = field(default_factory=dict)
    _rules: dict[str, WorldRule] = field(default_factory=dict)
    _themes: dict[str, Theme] = field(default_factory=dict)
    _relations: dict[tuple[str, str, str], Relation] = field(default_factory=dict)
    _timeline_hints: dict[str, str] = field(default_factory=dict)
    # max_workers > 1 时的 LLM 调用池；消费仍在主线程，只有网络调用在池里跑。
    _pool: ThreadPoolExecutor | None = field(default=None, init=False, repr=False)
    _pending_addresses: tuple[Future[Any], Mapping[str, Entity]] | None = field(
        default=None, init=False, repr=False
    )

    def __post_init__(self) -> None:
        self.prototype = Prototype(
            meta=Meta(
                title=self.source.title,
                kind=self._kind(),
                language="zh",
            )
        )

    def _kind(self) -> str:
        if self.options.kind:
            return self.options.kind
        chapters = len(self.source.chapters)
        return "short_story" if chapters <= 1 else "novel"

    def run(self) -> Extraction:
        phases = [
            ("structure", self._structure),
            ("entity_merge", self._optional_entity_merge),
            ("merge_locations", self._merge_locations),
            ("plotline_merge", self._optional_plotline_merge),
            ("semantics", self._semantics),
            ("merge_world_rules", self._merge_world_rules),
            ("merge_foreshadows", self._merge_foreshadows),
            ("resolve_timelines", self._resolve_timelines),
            ("synthesize_meta", self._synthesize_meta),
            ("pre_anchor_events", self._pre_anchor_events),
            ("link", self._link),
            ("judge", self._judge),
            ("finalize_beats", self._finalize_beats),
            ("judge_plotlines", self._judge_plotlines),
        ]
        self._open_pool()
        try:
            for name, phase in phases:
                started = time.monotonic()
                logger.info(
                    "phase %s start beats=%d entities=%d chapters=%d segments=%d",
                    name,
                    len(self.prototype.beats),
                    len(self.prototype.entities),
                    len(self.source.chapters),
                    sum(len(chapter.segments) for chapter in self.source.chapters),
                )
                phase()
                logger.info(
                    "phase %s done elapsed=%.1fs beats=%d events=%d",
                    name,
                    time.monotonic() - started,
                    len(self.prototype.beats),
                    len(self.prototype.foreshadow_events),
                )
        finally:
            self._close_pool()
        return Extraction(
            source=self.source,
            prototype=self.prototype,
            spans=self.spans,
            warnings=self.warnings,
            usage=self.runner.usage,
            prompt_versions=dict(self.runner.prompt_versions or {}),
        )

    def _open_pool(self) -> None:
        workers = max(1, self.options.max_workers)
        if workers > 1:
            self._pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="storydb-llm")

    def _close_pool(self) -> None:
        pool, self._pool = self._pool, None
        self._pending_addresses = None
        if pool is not None:
            # 正常路径上所有 future 都已消费完，这里不等待；异常路径上取消未开始的任务。
            pool.shutdown(wait=False, cancel_futures=True)

    # ------------------------------------------------------------------ structure
    def _structure(self) -> None:
        # 章节内所有 segment 先并发抽取，再按原顺序消费；章节之间保持串行。
        # context 在每章开始时冻结一次（含前面章节已抽出的实体/情节线），
        # 章内后段看不到前段刚抽出的实体，交给 merge.entities / merge_locations 兜底。
        for chapter in self.source.chapters:
            context = {
                "entities": [
                    {"kind": item.kind, "name": item.name}
                    for item in self.prototype.entities[-40:]
                ],
                "plotlines": [item.name for item in self.prototype.plotlines[-20:]],
            }
            jobs: list[
                tuple[SourceChapter, SourceSegment, list[SourceSentence], dict[str, Any]]
            ] = []
            for segment in chapter.segments:
                sentences = split_sentences(segment.text)
                logger.info(
                    "structure ch=%d seg=%d chars=%d sentences=%d",
                    chapter.index,
                    segment.index,
                    len(segment.text),
                    len(sentences),
                )
                payload = {
                    "book": self.source.title,
                    "chapter_index": chapter.index,
                    "chapter_title": chapter.title,
                    "segment_index": segment.index,
                    "mode": "story" if self.story else "prototype",
                    "sentences": [
                        {"index": item.index, "text": item.text} for item in sentences
                    ],
                    "context": context,
                }
                jobs.append((chapter, segment, sentences, payload))

            answers = self._run_structure_jobs(jobs)
            for (_chapter, segment, sentences, _payload), data in zip(jobs, answers):
                if data is None:
                    continue
                self._reap_addresses()
                local_entities = self._consume_structure(
                    data, chapter, segment, sentences
                )
                self._queue_addresses(segment, local_entities)
        self._reap_addresses()

    def _run_structure_jobs(
        self,
        jobs: list[
            tuple[SourceChapter, SourceSegment, list[SourceSentence], dict[str, Any]]
        ],
    ) -> list[dict[str, Any] | None]:
        answers: list[dict[str, Any] | None] = []
        if self._pool is None:
            for chapter, _segment, sentences, payload in jobs:
                try:
                    answers.append(
                        self.runner.run(
                            "extract.structure",
                            payload,
                            validate=lambda value, items=sentences: self._validate_structure_output(
                                value, items
                            ),
                        )
                    )
                except (LLMError, PromptError) as exc:
                    if self.options.strict:
                        raise
                    self._warn(
                        "extract.structure_failed", str(exc), chapter=chapter.index
                    )
                    answers.append(None)
            return answers

        futures = [
            self._pool.submit(
                self.runner.run,
                "extract.structure",
                payload,
                validate=lambda value, items=sentences: self._validate_structure_output(
                    value, items
                ),
            )
            for _chapter, _segment, sentences, payload in jobs
        ]
        for (chapter, _segment, _sentences, _payload), future in zip(jobs, futures):
            try:
                answers.append(future.result())
            except (LLMError, PromptError) as exc:
                if self.options.strict:
                    for pending in futures:
                        pending.cancel()
                    raise
                self._warn(
                    "extract.structure_failed", str(exc), chapter=chapter.index
                )
                answers.append(None)
        return answers

    def _sentence_range(
        self,
        raw: Mapping[str, Any],
        sentences: Sequence[SourceSentence],
        label: str,
    ) -> tuple[int, int]:
        start = raw.get("sentence_start")
        end = raw.get("sentence_end")
        if isinstance(start, bool) or not isinstance(start, int):
            raise ValueError(f"{label} 的 sentence_start 必须是整数")
        if isinstance(end, bool) or not isinstance(end, int):
            raise ValueError(f"{label} 的 sentence_end 必须是整数")
        if start < 1 or end < start or end > len(sentences):
            raise ValueError(
                f"{label} 的句子范围必须在 1..{len(sentences)} 内且 start <= end，"
                f"实际 {start}..{end}"
            )
        return start, end

    def _validate_structure_output(
        self, data: Mapping[str, Any], sentences: Sequence[SourceSentence]
    ) -> None:
        raw_beats = data.get("beats")
        if not isinstance(raw_beats, list):
            raise ValueError("beats 必须是数组")
        errors: list[str] = []
        for index, raw in enumerate(raw_beats, start=1):
            if not isinstance(raw, Mapping):
                errors.append(f"beats[{index}] 必须是 object")
                continue
            title = _text(raw.get("title"))
            if not title:
                errors.append(f"beats[{index}] 缺少 title")
                continue
            try:
                self._sentence_range(raw, sentences, f"beats[{index}]（{title}）")
            except ValueError as exc:
                errors.append(str(exc))
            if not _text(raw.get("summary")):
                errors.append(f"beats[{index}]（{title}）缺少 summary")
            if not _text(raw.get("timeline_hint")):
                errors.append(f"beats[{index}]（{title}）缺少 timeline_hint")
            if not self.story:
                continue
            if not _text(raw.get("slugline")):
                errors.append(f"beats[{index}]（{title}）缺少 slugline")
            int_ext = _text(raw.get("int_ext"))
            if int_ext not in INT_EXT_VALUES:
                errors.append(
                    f"beats[{index}]（{title}）的 int_ext 必须是 内/外/内外，实际 {int_ext!r}"
                )
            time_of_day = _text(raw.get("time_of_day"))
            if time_of_day not in TIME_OF_DAY_VALUES:
                errors.append(
                    f"beats[{index}]（{title}）的 time_of_day 必须是 日/夜/晨/黄昏/不定，"
                    f"实际 {time_of_day!r}"
                )
        if errors:
            raise ValueError("；".join(errors))

    def _ranges_overlap(self, ranges: Sequence[Sequence[int]]) -> bool:
        ordered = sorted((start, end) for start, end in ranges)
        for index in range(1, len(ordered)):
            if ordered[index][0] <= ordered[index - 1][1]:
                return True
        return False

    def _validate_conflict_output(
        self,
        data: Mapping[str, Any],
        sentences: Sequence[SourceSentence],
        beat_count: int,
    ) -> None:
        items = data.get("beats")
        if not isinstance(items, list):
            raise ValueError("beats 必须是数组")
        if len(items) != beat_count:
            raise ValueError(f"必须为全部 {beat_count} 个拍返回句子范围")
        seen: set[int] = set()
        ranges: list[tuple[int, int]] = []
        for item in items:
            if not isinstance(item, Mapping):
                raise ValueError("beats 的每一项都必须是 object")
            beat = item.get("beat")
            if isinstance(beat, bool) or not isinstance(beat, int):
                raise ValueError("beat 必须是整数")
            if beat < 1 or beat > beat_count:
                raise ValueError(f"beat 必须在 1..{beat_count} 内，实际 {beat}")
            if beat in seen:
                raise ValueError(f"beat {beat} 重复")
            seen.add(beat)
            ranges.append(self._sentence_range(item, sentences, f"beat {beat}"))
        if len(seen) != beat_count:
            raise ValueError("有拍没有返回句子范围")
        if self._ranges_overlap(ranges):
            raise ValueError("不同拍的句子范围仍然重叠")

    def _resolve_evidence_conflict(
        self,
        chapter: SourceChapter,
        segment: SourceSegment,
        sentences: Sequence[SourceSentence],
        raw_beats: Sequence[Mapping[str, Any]],
        ranges: Sequence[Sequence[int]],
    ) -> list[list[int]]:
        payload = {
            "book": self.source.title,
            "chapter_index": chapter.index,
            "chapter_title": chapter.title,
            "segment_index": segment.index,
            "sentences": [{"index": item.index, "text": item.text} for item in sentences],
            "beats": [
                {
                    "beat": index,
                    "title": _text(raw.get("title")),
                    "summary": _text(raw.get("summary")),
                    "sentence_start": pair[0],
                    "sentence_end": pair[1],
                }
                for index, (raw, pair) in enumerate(zip(raw_beats, ranges), start=1)
            ],
        }
        data = self.runner.run(
            "extract.evidence_conflict",
            payload,
            validate=lambda value: self._validate_conflict_output(
                value, sentences, len(raw_beats)
            ),
        )
        self._warn(
            "extract.evidence_conflict_resolved",
            "structure 的句子范围有重叠，已用 evidence conflict pass 重新分配",
            chapter=chapter.index,
            segment=segment.index,
            beats=len(raw_beats),
        )
        items = sorted(data["beats"], key=lambda item: int(item["beat"]))
        return [[int(item["sentence_start"]), int(item["sentence_end"])] for item in items]

    def _consume_structure(
        self,
        data: Mapping[str, Any],
        chapter: SourceChapter,
        segment: SourceSegment,
        sentences: Sequence[SourceSentence],
    ) -> dict[str, Entity]:
        local_entities: dict[str, Entity] = {}
        for raw in _as_list(data.get("entities")):
            if not isinstance(raw, Mapping):
                continue
            local_key = _text(raw.get("key")) or _text(raw.get("name"))
            name = _text(raw.get("name"))
            if not local_key or not name:
                continue
            kind = _text(raw.get("kind"))
            entity = self._ensure_entity(
                kind=kind,
                name=name,
                description=_optional_text(raw.get("description")),
                importance=int(raw["importance"]),
                role=_optional_text(raw.get("role")),
                profile=raw.get("profile") if isinstance(raw.get("profile"), Mapping) else {},
                aliases=[_text(alias) for alias in _as_list(raw.get("aliases")) if _text(alias)],
            )
            local_entities[local_key] = entity
            if local_key != entity.name:
                local_entities[entity.name] = entity

        for raw in _as_list(data.get("timelines")):
            if not isinstance(raw, Mapping):
                continue
            name = _text(raw.get("name"))
            if not name:
                continue
            timeline = next(
                (item for item in self.prototype.timelines if _norm(item.name) == _norm(name)),
                None,
            )
            if timeline is None:
                timeline = Timeline(
                    key=f"timeline:{len(self.prototype.timelines) + 1}",
                    name=name,
                    kind=_text(raw.get("kind")),
                    description=_optional_text(raw.get("description")),
                    anchor_note=_optional_text(raw.get("anchor_note")),
                )
                self.prototype.timelines.append(timeline)
            elif not timeline.anchor_note:
                timeline.anchor_note = _optional_text(raw.get("anchor_note"))

        for raw in _as_list(data.get("address_terms")):
            if not isinstance(raw, Mapping):
                continue
            target = local_entities.get(_text(raw.get("target")))
            if target is None:
                target = self.prototype.entity_by_key(_text(raw.get("target")))
            if target is None:
                continue
            speaker = local_entities.get(_text(raw.get("speaker")))
            if speaker is None:
                speaker = self.prototype.entity_by_key(_text(raw.get("speaker")))
            term = _text(raw.get("term"))
            if not term or not _valid_address_term(term):
                if term:
                    self._warn(
                        "extract.address_term_invalid",
                        "称呼不是短称谓，已丢弃",
                        term=term,
                        chapter=chapter.index,
                    )
                continue
            self._add_alias(
                target,
                term,
                alias_type=_text(raw.get("type")),
                from_key=speaker.key if speaker is not None else None,
            )

        local_plotlines: dict[str, Plotline] = {}
        for raw in _as_list(data.get("plotlines")):
            if not isinstance(raw, Mapping):
                continue
            local_key = _text(raw.get("key")) or _text(raw.get("name"))
            name = _text(raw.get("name"))
            if not local_key or not name:
                continue
            plotline = self._ensure_plotline(
                name=name,
                kind=_text(raw.get("kind")),
                description=_optional_text(raw.get("description")),
            )
            local_plotlines[local_key] = plotline
            local_plotlines[plotline.name] = plotline

        for raw in _as_list(data.get("relations")):
            if not isinstance(raw, Mapping):
                continue
            from_entity = local_entities.get(_text(raw.get("from")))
            to_entity = local_entities.get(_text(raw.get("to")))
            if from_entity is None or to_entity is None or from_entity.key == to_entity.key:
                continue
            kind = _text(raw.get("kind"))
            marker = (from_entity.key, to_entity.key, kind)
            if marker in self._relations:
                continue
            relation = Relation(
                key=f"relation:{len(self.prototype.relations) + 1}",
                from_key=from_entity.key,
                to_key=to_entity.key,
                kind=kind,
                label=_optional_text(raw.get("label")),
                directed=raw.get("directed") is True,
                strength=int(raw["strength"]),
                publicity=_text(raw.get("publicity")),
                note=_optional_text(raw.get("note")),
            )
            self._relations[marker] = relation
            self.prototype.relations.append(relation)

        raw_beats = [
            raw
            for raw in _as_list(data.get("beats"))
            if isinstance(raw, Mapping) and _text(raw.get("title"))
        ]
        ranges = [
            list(self._sentence_range(raw, sentences, f"拍 {_text(raw.get('title'))!r}"))
            for raw in raw_beats
        ]
        if self._ranges_overlap(ranges):
            ranges = self._resolve_evidence_conflict(
                chapter, segment, sentences, raw_beats, ranges
            )
        for raw, (sentence_start, sentence_end) in zip(raw_beats, ranges):
            title = _text(raw.get("title"))
            first = sentences[sentence_start - 1]
            last = sentences[sentence_end - 1]
            local_start, local_end = first.start, last.end
            evidence = segment.text[local_start:local_end]
            start = segment.start + local_start
            end = segment.start + local_end
            beat_key = f"beat:{len(self.prototype.beats) + 1}"
            ordinal = len(self.prototype.beats) + 1
            timeline_hint = _text(raw.get("timeline_hint"))
            beat = Beat(
                key=beat_key,
                ordinal=ordinal,
                title=title,
                summary=_text(raw.get("summary")),
                slugline=_text(raw.get("slugline")),
                int_ext=_text(raw.get("int_ext")),
                time_of_day=_text(raw.get("time_of_day")),
                function_tag=_optional_text(raw.get("function_tag")),
                goal=_optional_text(raw.get("goal")),
                obstacle=_optional_text(raw.get("obstacle")),
                outcome=_optional_text(raw.get("outcome")),
                value_from=_optional_text(raw.get("value_from")),
                value_to=_optional_text(raw.get("value_to")),
                emotion=int(raw["emotion"]),
                tension=int(raw["tension"]),
                story_time_text=_optional_text(raw.get("story_time_text")),
                timeline_key=None,
                evidence=evidence,
                sentence_start=sentence_start,
                sentence_end=sentence_end,
                chapter_index=chapter.index,
                segment_index=segment.index,
                source_start=start,
                source_end=end,
            )
            self._timeline_hints[beat_key] = timeline_hint
            self.prototype.beats.append(beat)
            self.spans[beat_key] = BeatSourceSpan(
                beat_key=beat.key,
                chapter_index=chapter.index,
                segment_index=segment.index,
                start=local_start,
                end=local_end,
            )

    # ------------------------------------------------------------------ semantics
        return local_entities

    def _extract_addresses(
        self, segment: SourceSegment, local_entities: Mapping[str, Entity]
    ) -> None:
        request = self._address_request(segment, local_entities)
        if request is None:
            return
        data, error = self.runner.try_run("extract.addresses", request)
        if error is not None or data is None:
            return
        self._apply_addresses(data, local_entities)

    def _address_request(
        self, segment: SourceSegment, local_entities: Mapping[str, Entity]
    ) -> dict[str, Any] | None:
        entities = [
            {"key": entity.key, "name": entity.name, "kind": entity.kind}
            for entity in local_entities.values()
            if entity.kind == "character"
        ]
        if len(entities) < 2:
            return None
        return {"text": segment.text, "entities": entities}

    def _queue_addresses(
        self, segment: SourceSegment, local_entities: Mapping[str, Entity]
    ) -> None:
        if self._pool is None:
            self._extract_addresses(segment, local_entities)
            return
        request = self._address_request(segment, local_entities)
        if request is None:
            return
        future = self._pool.submit(self.runner.try_run, "extract.addresses", request)
        self._pending_addresses = (future, dict(local_entities))

    def _reap_addresses(self) -> None:
        pending, self._pending_addresses = self._pending_addresses, None
        if pending is None:
            return
        future, local_entities = pending
        data, error = future.result()
        if error is not None or data is None:
            return
        self._apply_addresses(data, local_entities)

    def _apply_addresses(
        self, data: Mapping[str, Any], local_entities: Mapping[str, Entity]
    ) -> None:
        by_key = {entity.key: entity for entity in local_entities.values()}
        by_name = {_norm(entity.name): entity for entity in local_entities.values()}
        for raw in _as_list(data.get("address_terms")):
            if not isinstance(raw, Mapping):
                continue
            term = _text(raw.get("term"))
            if not term or not _valid_address_term(term):
                continue
            target = by_key.get(_text(raw.get("target"))) or by_name.get(
                _norm(_text(raw.get("target")))
            )
            speaker = by_key.get(_text(raw.get("speaker"))) or by_name.get(
                _norm(_text(raw.get("speaker")))
            )
            if target is None:
                continue
            self._add_alias(
                target,
                term,
                alias_type=_text(raw.get("type")),
                from_key=speaker.key if speaker is not None else None,
            )


    def _semantics(self) -> None:
        # 本阶段输入在结构阶段之后冻结（_consume_semantics 只查实体，不新建实体），
        # 所以可以先把所有请求发出，再按提交顺序消费：key、ordinal 与 strict 首错都不变。
        jobs = [
            (chapter, segment, self._semantics_payload(chapter, segment))
            for chapter in self.source.chapters
            for segment in chapter.segments
        ]
        if self._pool is None:
            for chapter, segment, payload in jobs:
                try:
                    data = self.runner.run("extract.semantics", payload)
                except (LLMError, PromptError) as exc:
                    if self.options.strict:
                        raise
                    self._warn("extract.semantics_failed", str(exc), chapter=chapter.index)
                    continue
                self._consume_semantics(data, chapter, segment)
            return
        futures = [
            self._pool.submit(self.runner.run, "extract.semantics", payload)
            for _, _, payload in jobs
        ]
        for (chapter, segment, _), future in zip(jobs, futures):
            try:
                data = future.result()
            except (LLMError, PromptError) as exc:
                if self.options.strict:
                    raise
                self._warn("extract.semantics_failed", str(exc), chapter=chapter.index)
                continue
            self._consume_semantics(data, chapter, segment)

    def _semantics_payload(
        self, chapter: SourceChapter, segment: SourceSegment
    ) -> dict[str, Any]:
        beats = [
            item
            for item in self.prototype.beats
            if item.chapter_index == chapter.index and item.segment_index == segment.index
        ]
        entities = [
            {"key": item.key, "kind": item.kind, "name": item.name}
            for item in self.prototype.entities
        ]
        sentences = split_sentences(segment.text)
        return {
            "chapter_index": chapter.index,
            "chapter_title": chapter.title,
            "segment_index": segment.index,
            "sentences": [
                {"index": item.index, "text": item.text} for item in sentences
            ],
            "entities": entities,
            "beats": [
                {
                    "key": item.key,
                    "title": item.title,
                    "summary": item.summary,
                    "sentence_start": item.sentence_start,
                    "sentence_end": item.sentence_end,
                }
                for item in beats
            ],
        }

    def _sentence_evidence(
        self,
        raw: Mapping[str, Any],
        sentences: Sequence[SourceSentence],
        label: str,
    ) -> tuple[str, int, int] | None:
        if "sentence_start" not in raw and "sentence_end" not in raw:
            return None
        start, end = self._sentence_range(raw, sentences, label)
        text = "\n".join(item.text for item in sentences[start - 1 : end])
        return text, sentences[start - 1].start, sentences[end - 1].end

    def _consume_semantics(
        self, data: Mapping[str, Any], chapter: SourceChapter, segment: SourceSegment
    ) -> None:
        sentences = split_sentences(segment.text)
        local_entities: dict[str, Entity] = {}
        for item in self.prototype.entities:
            local_entities[item.key] = item
            local_entities[item.name] = item
        local_facts: dict[str, Fact] = {}
        for raw in _as_list(data.get("facts")):
            if not isinstance(raw, Mapping):
                continue
            statement = _text(raw.get("statement"))
            if not statement:
                continue
            about = local_entities.get(_text(raw.get("about")))
            if about is None:
                about = self.prototype.entity_by_key(_text(raw.get("about")))
            fact = self._ensure_fact(
                statement=statement,
                kind=_text(raw.get("kind")),
                truth=raw.get("truth") is True,
                about_key=about.key if about is not None else None,
                importance=int(raw["importance"]),
                note=_optional_text(raw.get("note")),
            )
            local_key = _text(raw.get("key")) or statement
            local_facts[local_key] = fact
            local_facts[statement] = fact
            anchor = self._sentence_evidence(raw, sentences, f"事实 {statement!r}")
            if anchor is not None:
                self._anchor_fact_evidence(fact, anchor[1], anchor[2], chapter)

        for raw in _as_list(data.get("knowledge_candidates")):
            if not isinstance(raw, Mapping):
                continue
            fact = local_facts.get(_text(raw.get("fact")))
            entity = local_entities.get(_text(raw.get("entity"))) or self.prototype.entity_by_key(
                _text(raw.get("entity"))
            )
            if fact is None or entity is None:
                continue
            key = f"knowledge:{len(self.prototype.knowledge) + 1}"
            anchor = self._sentence_evidence(raw, sentences, f"知识 {fact.key}")
            candidate = KnowledgeCandidate(
                key=key,
                fact_key=fact.key,
                entity_key=entity.key,
                state=_text(raw.get("state")),
                evidence=anchor[0] if anchor is not None else "",
                note=_optional_text(raw.get("note")),
            )
            if anchor is not None:
                candidate.since_beat = self._anchor_evidence(
                    anchor[1], anchor[2], chapter
                )
            self.prototype.knowledge.append(candidate)

        for raw in _as_list(data.get("state_change_candidates")):
            if not isinstance(raw, Mapping):
                continue
            entity = local_entities.get(_text(raw.get("entity"))) or self.prototype.entity_by_key(
                _text(raw.get("entity"))
            )
            if entity is None:
                continue
            key = f"state_change:{len(self.prototype.state_changes) + 1}"
            anchor = self._sentence_evidence(raw, sentences, f"状态变化 {entity.key}")
            candidate = StateChangeCandidate(
                key=key,
                entity_key=entity.key,
                field=_text(raw.get("field")),
                from_value=_optional_text(raw.get("from")),
                to_value=_optional_text(raw.get("to")),
                reason=_optional_text(raw.get("reason")),
                evidence=anchor[0] if anchor is not None else "",
            )
            if anchor is not None:
                candidate.beat_key = self._anchor_evidence(anchor[1], anchor[2], chapter)
            self.prototype.state_changes.append(candidate)

        for raw in _as_list(data.get("foreshadows")):
            if not isinstance(raw, Mapping):
                continue
            subject = _text(raw.get("subject"))
            if not subject:
                continue
            subject_entity = local_entities.get(subject)
            if subject_entity is None:
                subject_entity = self.prototype.entity_by_key(subject)
            if subject_entity is not None:
                subject = subject_entity.name
            elif subject.startswith("entity:"):
                self._warn(
                    "extract.foreshadow_subject_unresolved",
                    "伏笔 subject 是未解析的实体 key，已跳过",
                    subject=subject,
                )
                continue
            self._ensure_foreshadow(
                subject=subject,
                kind=_text(raw.get("kind")),
                payoff_expectation=_optional_text(raw.get("payoff_expectation")),
                importance=int(raw["importance"]),
                note=_optional_text(raw.get("note")),
            )

        for raw in _as_list(data.get("world_rules")):
            if not isinstance(raw, Mapping):
                continue
            name = _text(raw.get("name"))
            if not name:
                continue
            self._ensure_rule(
                name=name,
                kind=_text(raw.get("kind")),
                description=_text(raw.get("description")),
                cost=_optional_text(raw.get("cost")),
                limits=_optional_text(raw.get("limits")),
                exceptions=_optional_text(raw.get("exceptions")),
                enforcement=_optional_text(raw.get("enforcement")),
                note=_optional_text(raw.get("note")),
            )

        for raw in _as_list(data.get("themes")):
            if not isinstance(raw, Mapping):
                continue
            name = _text(raw.get("name"))
            if name:
                self._ensure_theme(
                    name=name,
                    description=_optional_text(raw.get("description")),
                    motif=_optional_text(raw.get("motif")),
                    note=_optional_text(raw.get("note")),
                )

    # ------------------------------------------------------------------ merge/timeline/meta
    def _optional_entity_merge(self) -> None:
        if len(self.prototype.entities) < 2:
            return
        payload = {
            "entities": [
                {
                    "key": item.key,
                    "kind": item.kind,
                    "name": item.name,
                    "aliases": item.aliases,
                    "description": item.description,
                }
                for item in self.prototype.entities
            ]
        }
        data, error = self.runner.try_run("merge.entities", payload)
        if error:
            self._warn("extract.merge_entities_skipped", error)
            return
        assert data is not None
        self._apply_entity_merge(data)

    def _apply_entity_merge(self, data: Mapping[str, Any]) -> None:
        by_key = {item.key: item for item in self.prototype.entities}
        remap: dict[str, str] = {}
        for cluster in _as_list(data.get("clusters")):
            if not isinstance(cluster, Mapping):
                continue
            canonical = by_key.get(_text(cluster.get("canonical")))
            if canonical is None:
                continue
            for member_key in _as_list(cluster.get("members")):
                member = by_key.get(_text(member_key))
                if member is None or member.key == canonical.key:
                    continue
                remap[member.key] = canonical.key
                for alias in member.aliases:
                    if alias not in canonical.aliases:
                        canonical.aliases.append(alias)
                if member.description and not canonical.description:
                    canonical.description = member.description
        if not remap:
            return
        for relation in self.prototype.relations:
            relation.from_key = remap.get(relation.from_key, relation.from_key)
            relation.to_key = remap.get(relation.to_key, relation.to_key)
        for beat in self.prototype.beats:
            if beat.location_key:
                beat.location_key = remap.get(beat.location_key, beat.location_key)
            if beat.pov_key:
                beat.pov_key = remap.get(beat.pov_key, beat.pov_key)
        for candidate in self.prototype.knowledge:
            candidate.entity_key = remap.get(candidate.entity_key, candidate.entity_key)
        for candidate in self.prototype.state_changes:
            candidate.entity_key = remap.get(candidate.entity_key, candidate.entity_key)
        for alias in self.prototype.aliases:
            alias.entity_key = remap.get(alias.entity_key, alias.entity_key)
        self.prototype.aliases = _dedupe(
            self.prototype.aliases, key=lambda item: (_norm(item.alias), item.entity_key)
        )
        self.prototype.entities = [
            item for item in self.prototype.entities if item.key not in remap
        ]
        self.prototype.relations = [
            item
            for item in _dedupe(
                self.prototype.relations,
                key=lambda item: (item.from_key, item.to_key, item.kind),
            )
            if item.from_key != item.to_key
        ]

    def _merge_locations(self) -> None:
        """合并“地名/地名+站”这类同指地点，保留更完整的站名。"""
        suffixes = {"站", "车站", "驿", "机场", "港口", "码头", "港", "大楼街", "高楼群", "大楼", "街区"}
        changed = True
        while changed:
            changed = False
            locations = [e for e in self.prototype.entities if e.kind == "location"]
            for short in sorted(locations, key=lambda e: len(_norm(e.name))):
                if short not in self.prototype.entities:
                    continue
                short_name = _norm(short.name)
                if len(short_name) < 2:
                    continue
                for long in locations:
                    if long is short or long not in self.prototype.entities:
                        continue
                    long_name = _norm(long.name)
                    if not long_name.startswith(short_name) or long_name == short_name:
                        continue
                    if long_name[len(short_name):] not in suffixes:
                        continue
                    self._merge_entity_into(short, long)
                    changed = True
                    break
                if changed:
                    break
        self._drop_location_typo_aliases()

    def _merge_entity_into(self, short: Entity, long: Entity) -> None:
        if short is long:
            return
        if short.description and not long.description:
            long.description = short.description
        long.importance = max(long.importance, short.importance)
        for key, value in short.profile.items():
            long.profile.setdefault(key, value)
        for alias in short.aliases:
            if _norm(alias) != _norm(long.name) and alias not in long.aliases:
                long.aliases.append(alias)
        short_key = short.key
        long_key = long.key

        def remap(key: str | None) -> str | None:
            return long_key if key == short_key else key

        for entity in self.prototype.entities:
            entity.key = remap(entity.key)  # type: ignore[assignment]
            parent = entity.profile.get("parent")
            if parent == short_key:
                entity.profile["parent"] = long_key
            if entity.profile.get("parent") == short_key:
                entity.profile["parent"] = long_key
        for alias in self.prototype.aliases:
            if alias.entity_key == short_key:
                alias.entity_key = long_key
            if alias.from_key == short_key:
                alias.from_key = long_key
        for relation in self.prototype.relations:
            relation.from_key = remap(relation.from_key)  # type: ignore[assignment]
            relation.to_key = remap(relation.to_key)  # type: ignore[assignment]
        self.prototype.relations = [
            item for item in self.prototype.relations if item.from_key != item.to_key
        ]
        self.prototype.relations = _dedupe(
            self.prototype.relations,
            key=lambda item: (item.from_key, item.to_key, item.kind),
        )
        for beat in self.prototype.beats:
            beat.location_key = remap(beat.location_key)
            beat.pov_key = remap(beat.pov_key)
        for item in self.prototype.beat_entities:
            item.entity_key = remap(item.entity_key)  # type: ignore[assignment]
        for item in self.prototype.facts:
            item.about_key = remap(item.about_key)
        for item in self.prototype.knowledge:
            item.entity_key = remap(item.entity_key)  # type: ignore[assignment]
        for item in self.prototype.state_changes:
            item.entity_key = remap(item.entity_key)  # type: ignore[assignment]

        if short in self.prototype.entities:
            self.prototype.entities.remove(short)
        self._entities = {
            (entity.kind, _norm(entity.name)): entity for entity in self.prototype.entities
        }
        self._aliases[_norm(short.name)] = long
        self._aliases[_norm(long.name)] = long
        for alias in long.aliases:
            self._aliases.setdefault(_norm(alias), long)
        self._warn(
            "extract.location_merged",
            "合并重复地点",
            short=short.name,
            canonical=long.name,
        )

    def _drop_location_typo_aliases(self) -> None:
        location_names = {
            entity.key: _norm(entity.name)
            for entity in self.prototype.entities
            if entity.kind == "location"
        }
        kept: list[Alias] = []
        for alias in self.prototype.aliases:
            target_name = location_names.get(alias.entity_key)
            alias_name = _norm(alias.alias)
            if (
                target_name
                and len(target_name) == len(alias_name)
                and len(target_name) >= 2
                and sum(a != b for a, b in zip(target_name, alias_name)) == 1
            ):
                self._warn(
                    "extract.location_alias_typo",
                    "丢弃与地点名仅一字之差的可疑别名",
                    alias=alias.alias,
                    canonical=target_name,
                )
                continue
            kept.append(alias)
        self.prototype.aliases = kept

    def _optional_plotline_merge(self) -> None:
        if len(self.prototype.plotlines) < 2:
            return
        payload = {
            "plotlines": [
                {"key": item.key, "name": item.name, "kind": item.kind, "description": item.description}
                for item in self.prototype.plotlines
            ]
        }
        data, error = self.runner.try_run("merge.plotlines", payload)
        if error:
            self._warn("extract.merge_plotlines_skipped", error)
            return
        assert data is not None
        by_key = {item.key: item for item in self.prototype.plotlines}
        remap: dict[str, str] = {}
        for cluster in _as_list(data.get("clusters")):
            if not isinstance(cluster, Mapping):
                continue
            canonical = by_key.get(_text(cluster.get("canonical")))
            if canonical is None:
                continue
            for member_key in _as_list(cluster.get("members")):
                member = by_key.get(_text(member_key))
                if member is not None and member.key != canonical.key:
                    remap[member.key] = canonical.key
        if remap:
            for item in self.prototype.beat_plotlines:
                item.plotline_key = remap.get(item.plotline_key, item.plotline_key)
            self.prototype.plotlines = [
                item for item in self.prototype.plotlines if item.key not in remap
            ]

    def _merge_world_rules(self) -> None:
        """按规范化名称/陈述合并语义重复的世界观。"""
        def key(text: str) -> str:
            return re.sub(r"[\s的，。！？；：、,.!?;:'\"“”‘’（）()]+", "", text).casefold()

        groups: dict[str, WorldRule] = {}
        kept: list[WorldRule] = []
        for rule in self.prototype.world_rules:
            fingerprint = key(rule.name) or key(rule.description or "")
            first = groups.get(fingerprint)
            if first is None:
                groups[fingerprint] = rule
                kept.append(rule)
                continue
            for field in ("cost", "limits", "exceptions", "enforcement", "note"):
                if getattr(first, field) in (None, "") and getattr(rule, field):
                    setattr(first, field, getattr(rule, field))
            if len(rule.description or "") > len(first.description or ""):
                first.description = rule.description
            self._warn(
                "extract.world_rule_merged",
                "合并重复世界观",
                duplicate=rule.name,
                canonical=first.name,
            )
        self.prototype.world_rules = kept
        self._rules = {_norm(item.name): item for item in kept}

    def _merge_foreshadows(self) -> None:
        if len(self.prototype.foreshadows) < 2:
            return
        payload = {
            "foreshadows": [
                {
                    "key": item.key,
                    "subject": item.subject,
                    "kind": item.kind,
                    "importance": item.importance,
                    "note": item.note,
                    "events": [
                        {"beat": event.beat_key, "status": event.status, "meaning": event.meaning}
                        for event in self.prototype.foreshadow_events
                        if event.foreshadow_key == item.key
                    ],
                }
                for item in self.prototype.foreshadows
            ]
        }
        data, error = self.runner.try_run("merge.foreshadows", payload)
        if data is None:
            if error:
                self._warn("extract.foreshadow_merge_skipped", error)
            return
        by_key = {item.key: item for item in self.prototype.foreshadows}
        removed: set[str] = set()
        for raw in _as_list(data.get("groups")):
            if not isinstance(raw, Mapping):
                continue
            members = [
                key for key in (_text(item) for item in _as_list(raw.get("members")))
                if key in by_key and key not in removed
            ]
            if len(members) < 2:
                continue
            first = by_key[members[0]]
            first.subject = _text(raw.get("canonical")) or first.subject
            first.kind = _enum(raw.get("kind"), FORESHADOW_KINDS, first.kind)
            first.importance = max(
                [first.importance]
                + [by_key[key].importance for key in members]
            )
            if not first.note:
                first.note = next((by_key[key].note for key in members if by_key[key].note), None)
            for key in members[1:]:
                removed.add(key)
                for event in self.prototype.foreshadow_events:
                    if event.foreshadow_key == key:
                        event.foreshadow_key = first.key
                self._warn(
                    "extract.foreshadow_merged",
                    "合并重复伏笔",
                    duplicate=key,
                    canonical=first.key,
                )
        if removed:
            self.prototype.foreshadows = [
                item for item in self.prototype.foreshadows if item.key not in removed
            ]
            self.prototype.foreshadow_events = _dedupe(
                self.prototype.foreshadow_events,
                key=lambda item: (item.foreshadow_key, item.beat_key, item.status),
            )
            self._foreshadows = {
                _norm(item.subject): item for item in self.prototype.foreshadows
            }

    def _resolve_timelines(self) -> None:
        hints = sorted(set(self._timeline_hints.values()))
        payload = {
            "beats": [
                {
                    "key": beat.key,
                    "title": beat.title,
                    "summary": beat.summary,
                    "timeline_hint": self._timeline_hints.get(beat.key, "main"),
                }
                for beat in self.prototype.beats
            ],
            "hints": hints,
            "existing_timelines": [
                {
                    "key": item.key,
                    "name": item.name,
                    "kind": item.kind,
                    "anchor_note": item.anchor_note,
                }
                for item in self.prototype.timelines
            ],
        }
        data = self.runner.run(
            "resolve.timelines",
            payload,
            validate=self._validate_timelines_output,
        )
        self._apply_timelines(data)

    def _validate_timelines_output(self, data: Mapping[str, Any]) -> None:
        timelines = data.get("timelines")
        if not isinstance(timelines, list) or not timelines:
            raise ValueError("timelines 必须是非空数组")
        keys: set[str] = set()
        for index, raw in enumerate(timelines, start=1):
            if not isinstance(raw, Mapping):
                raise ValueError(f"timelines[{index}] 必须是 object")
            key = _text(raw.get("key"))
            name = _text(raw.get("name"))
            kind = _text(raw.get("kind"))
            if not key or not name:
                raise ValueError(f"timelines[{index}] 缺少 key 或 name")
            if key in keys:
                raise ValueError(f"时间线 key 重复：{key}")
            if kind not in TIMELINE_KINDS:
                raise ValueError(f"timelines[{index}] 的 kind 不合法：{kind!r}")
            keys.add(key)
        existing_keys = {item.key for item in self.prototype.timelines}
        missing_timelines = existing_keys - keys
        if missing_timelines:
            raise ValueError(
                "以下已有时间线没有保留：" + "、".join(sorted(missing_timelines))
            )

        assignments = data.get("assignments")
        if not isinstance(assignments, list):
            raise ValueError("assignments 必须是数组")
        by_ordinal = {beat.ordinal: beat for beat in self.prototype.beats}
        expected = set(by_ordinal)
        seen: set[int] = set()
        for index, raw in enumerate(assignments, start=1):
            if not isinstance(raw, list) or len(raw) != 2:
                raise ValueError(f"assignments[{index}] 必须是 [拍序号, 时间线 key] 二元数组")
            ordinal, timeline_key = raw
            if not isinstance(ordinal, int) or isinstance(ordinal, bool) or ordinal <= 0:
                raise ValueError(f"assignments[{index}] 的拍序号必须是正整数：{ordinal!r}")
            if ordinal not in expected:
                raise ValueError(f"assignments[{index}] 引用了不存在的拍序号：{ordinal!r}")
            if ordinal in seen:
                raise ValueError(f"拍序号 {ordinal} 被重复分配时间线")
            if not isinstance(timeline_key, str) or timeline_key not in keys:
                raise ValueError(
                    f"assignments[{index}] 引用了不存在的时间线：{timeline_key!r}"
                )
            seen.add(ordinal)
        missing = expected - seen
        if missing:
            raise ValueError("以下拍没有分配时间线：" + "、".join(map(str, sorted(missing))))

    def _apply_timelines(self, data: Mapping[str, Any]) -> None:
        existing = {item.key: item for item in self.prototype.timelines}
        by_key: dict[str, Timeline] = {}
        for raw in data["timelines"]:
            key = _text(raw.get("key"))
            old = existing.get(key)
            by_key[key] = Timeline(
                key=key,
                name=_text(raw.get("name")),
                kind=_text(raw.get("kind")),
                description=_optional_text(raw.get("description"))
                or (old.description if old is not None else None),
                anchor_note=_optional_text(raw.get("anchor_note"))
                or (old.anchor_note if old is not None else None),
            )
        self.prototype.timelines = list(by_key.values())
        by_ordinal = {beat.ordinal: beat for beat in self.prototype.beats}
        for order, raw in enumerate(data["assignments"], start=1):
            ordinal, timeline_key = raw
            beat = by_ordinal[int(ordinal)]
            beat.timeline_key = timeline_key
            beat.story_time_order = order

    def _dedupe_timelines(self) -> None:
        self.prototype.timelines = list(
            {item.key: item for item in self.prototype.timelines}.values()
        )

    def _synthesize_meta(self) -> None:
        payload = {
            "title": self.source.title,
            "kind": self._kind(),
            "language": "zh",
            "chapter_titles": [chapter.title for chapter in self.source.chapters[:80]],
            "beats": [
                {"title": item.title, "summary": item.summary}
                for item in self.prototype.beats[:80]
            ],
        }
        data = self.runner.run(
            "synthesize.meta",
            payload,
            validate=self._validate_meta_output,
        )
        meta = self.prototype.meta
        meta.title = _text(data.get("title"))
        meta.kind = _text(data.get("kind"))
        meta.language = _text(data.get("language"))
        meta.logline = _optional_text(data.get("logline"))
        meta.premise = _optional_text(data.get("premise"))
        meta.synopsis = _optional_text(data.get("synopsis"))
        meta.theme_line = _optional_text(data.get("theme_line"))

    def _validate_meta_output(self, data: Mapping[str, Any]) -> None:
        title = _text(data.get("title"))
        if not title:
            raise ValueError("meta.title 不能为空")
        kind = _text(data.get("kind"))
        if kind not in {
            "novel",
            "short_story",
            "script",
            "treatment",
            "outline",
            "synopsis",
        }:
            raise ValueError(f"meta.kind 不合法：{kind!r}")
        if not _text(data.get("language")):
            raise ValueError("meta.language 不能为空")

    # ------------------------------------------------------------------ anchors
    def _pre_anchor_events(self) -> None:
        for fact in self.prototype.facts:
            if fact.reveal_beat:
                continue
            fact.reveal_beat = self._beat_for_span(fact.reveal_beat or "")
        for item in self.prototype.knowledge:
            if not item.since_beat:
                continue
            item.since_beat = self._beat_for_span(item.since_beat)
        for item in self.prototype.state_changes:
            if not item.beat_key:
                continue
            item.beat_key = self._beat_for_span(item.beat_key)

    def _anchor_fact_evidence(
        self, fact: Fact, start: int, end: int, chapter: SourceChapter
    ) -> None:
        beat = self._beat_for_chapter_span(chapter.index, start, end)
        if beat is not None and not fact.reveal_beat:
            fact.reveal_beat = beat.key

    def _anchor_evidence(
        self, start: int, end: int, chapter: SourceChapter
    ) -> str | None:
        beat = self._beat_for_chapter_span(chapter.index, start, end)
        return beat.key if beat is not None else None

    def _beat_for_span(self, beat_key: str) -> str | None:
        return beat_key if self.prototype.beat_by_key(beat_key) else None

    def _beat_for_chapter_span(
        self, chapter_index: int, start: int, end: int
    ) -> Beat | None:
        candidates = [
            beat
            for beat in self.prototype.beats
            if beat.chapter_index == chapter_index
            and beat.source_start < max(end, start + 1)
            and beat.source_end > start
        ]
        if candidates:
            return min(candidates, key=lambda beat: abs(beat.source_start - start))
        same_chapter = [
            beat for beat in self.prototype.beats if beat.chapter_index == chapter_index
        ]
        return same_chapter[0] if same_chapter else None

    # ------------------------------------------------------------------ link
    def _link(self) -> None:
        window = max(1, self.options.link_window)
        for start in range(0, len(self.prototype.beats), window):
            beats = self.prototype.beats[start : start + window]
            beat_keys = {item.key for item in beats}
            self._link_cast(beats)
            self._link_causality(beats, beat_keys)
            self._link_events(beats, beat_keys)

    def _link_cast(self, beats: list[Beat]) -> None:
        payload = {
            "beats": [
                {
                    "key": item.key,
                    "title": item.title,
                    "summary": item.summary,
                    "evidence": item.evidence,
                }
                for item in beats
            ],
            "entities": [
                {"key": item.key, "kind": item.kind, "name": item.name}
                for item in self.prototype.entities
            ],
            "plotlines": [
                {"key": item.key, "name": item.name, "kind": item.kind}
                for item in self.prototype.plotlines
            ],
        }
        data, error = self.runner.try_run(
            "link.cast", payload, validate=self._validate_cast_output
        )
        if data is None:
            if error:
                self._warn("extract.link_cast_skipped", error)
            return
        beat_map = {item.key: item for item in beats}
        entity_keys = {item.key for item in self.prototype.entities}
        plotline_keys = {item.key for item in self.prototype.plotlines}
        for raw in _as_list(data.get("beats")):
            if not isinstance(raw, Mapping):
                continue
            beat = beat_map.get(_text(raw.get("beat")))
            if beat is None:
                continue
            for raw_entity in _as_list(raw.get("entities")):
                if not isinstance(raw_entity, Mapping):
                    continue
                entity_key = _text(raw_entity.get("entity"))
                if entity_key not in entity_keys:
                    continue
                role = _text(raw_entity.get("role"))
                marker = (beat.key, entity_key)
                if any(
                    item.beat_key == marker[0] and item.entity_key == marker[1]
                    for item in self.prototype.beat_entities
                ):
                    continue
                self.prototype.beat_entities.append(
                    BeatEntity(beat_key=beat.key, entity_key=entity_key, role=role)
                )
            if _text(raw.get("location")) in entity_keys:
                beat.location_key = _text(raw.get("location"))
            if _text(raw.get("pov")) in entity_keys:
                beat.pov_key = _text(raw.get("pov"))
            for plotline_key in _as_list(raw.get("plotlines")):
                if _text(plotline_key) not in plotline_keys:
                    continue
                marker = (beat.key, _text(plotline_key))
                if any(
                    item.beat_key == marker[0] and item.plotline_key == marker[1]
                    for item in self.prototype.beat_plotlines
                ):
                    continue
                self.prototype.beat_plotlines.append(
                    BeatPlotline(beat_key=beat.key, plotline_key=_text(plotline_key))
                )

    def _validate_cast_output(self, data: Mapping[str, Any]) -> None:
        beat_keys = {item.key for item in self.prototype.beats}
        entity_keys = {item.key for item in self.prototype.entities}
        plotline_keys = {item.key for item in self.prototype.plotlines}
        seen: set[str] = set()
        for index, raw in enumerate(_as_list(data.get("beats")), start=1):
            if not isinstance(raw, Mapping):
                raise ValueError(f"beats[{index}] 必须是 object")
            beat_key = _text(raw.get("beat"))
            if beat_key not in beat_keys:
                raise ValueError(f"beats[{index}] 引用了不存在的拍：{beat_key!r}")
            if beat_key in seen:
                raise ValueError(f"拍 {beat_key} 重复出现")
            seen.add(beat_key)
            for jndex, entity in enumerate(_as_list(raw.get("entities")), start=1):
                if not isinstance(entity, Mapping):
                    raise ValueError(f"beats[{index}].entities[{jndex}] 必须是 object")
                entity_key = _text(entity.get("entity"))
                if entity_key not in entity_keys:
                    raise ValueError(f"引用了不存在的实体：{entity_key!r}")
                if _text(entity.get("role")) not in CAST_ROLES:
                    raise ValueError(
                        f"实体 {entity_key} 的 role 不合法：{entity.get('role')!r}"
                    )
            for plotline_key in _as_list(raw.get("plotlines")):
                if _text(plotline_key) not in plotline_keys:
                    raise ValueError(f"引用了不存在的情节线：{plotline_key!r}")
            for field, pool in (("location", entity_keys), ("pov", entity_keys)):
                value = _text(raw.get(field))
                if value and value not in pool:
                    raise ValueError(f"引用了不存在的{field}：{value!r}")

    def _link_causality(self, beats: list[Beat], beat_keys: set[str]) -> None:
        payload = {
            "beats": [
                {
                    "key": item.key,
                    "title": item.title,
                    "summary": item.summary,
                    "evidence": item.evidence,
                }
                for item in beats
            ]
        }
        data, error = self.runner.try_run(
            "link.causality",
            payload,
            validate=lambda value: self._validate_causality_output(value, beat_keys),
        )
        if data is None:
            if error:
                self._warn("extract.link_causality_skipped", error)
            return
        for raw in _as_list(data.get("edges")):
            if not isinstance(raw, Mapping):
                continue
            from_key = _text(raw.get("from"))
            to_key = _text(raw.get("to"))
            if from_key not in beat_keys or to_key not in beat_keys or from_key == to_key:
                continue
            kind = _text(raw.get("kind"))
            if any(
                item.from_beat == from_key and item.to_beat == to_key
                for item in self.prototype.beat_edges
            ):
                continue
            self.prototype.beat_edges.append(
                BeatEdge(
                    from_beat=from_key,
                    to_beat=to_key,
                    kind=kind,
                    note=_optional_text(raw.get("note")),
                )
            )

    def _validate_causality_output(
        self, data: Mapping[str, Any], beat_keys: set[str]
    ) -> None:
        for index, raw in enumerate(_as_list(data.get("edges")), start=1):
            if not isinstance(raw, Mapping):
                raise ValueError(f"edges[{index}] 必须是 object")
            for field in ("from", "to"):
                if _text(raw.get(field)) not in beat_keys:
                    raise ValueError(
                        f"edges[{index}] 的 {field} 不在本批拍中：{raw.get(field)!r}"
                    )
            if _text(raw.get("from")) == _text(raw.get("to")):
                raise ValueError(f"edges[{index}] 是自环")
            if _text(raw.get("kind")) not in EDGE_KINDS:
                raise ValueError(f"edges[{index}] 的 kind 不合法：{raw.get('kind')!r}")

    def _link_events(self, beats: list[Beat], beat_keys: set[str]) -> None:
        payload = {
            "beats": [
                {"key": item.key, "title": item.title, "summary": item.summary}
                for item in beats
            ],
            "facts": [
                {"key": item.key, "statement": item.statement, "kind": item.kind}
                for item in self.prototype.facts
                if item.reveal_beat is None
            ],
            "knowledge": [
                {"key": item.key, "fact": item.fact_key, "entity": item.entity_key}
                for item in self.prototype.knowledge
                if item.since_beat is None
            ],
            "state_changes": [
                {
                    "key": item.key,
                    "entity": item.entity_key,
                    "field": item.field,
                    "to": item.to_value,
                }
                for item in self.prototype.state_changes
                if item.beat_key is None
            ],
        }
        if not any(payload[key] for key in ("facts", "knowledge", "state_changes")):
            return
        data, error = self.runner.try_run("link.events", payload)
        if data is None:
            if error:
                self._warn("extract.link_events_skipped", error)
            return
        fact_map = {item.key: item for item in self.prototype.facts}
        for raw in _as_list(data.get("fact_reveals")):
            if not isinstance(raw, Mapping):
                continue
            fact = fact_map.get(_text(raw.get("fact")))
            beat_key = _text(raw.get("beat"))
            if fact is not None and beat_key in beat_keys and not fact.reveal_beat:
                fact.reveal_beat = beat_key
        knowledge_map = {item.key: item for item in self.prototype.knowledge}
        for raw in _as_list(data.get("knowledge_anchors")):
            if not isinstance(raw, Mapping):
                continue
            item = knowledge_map.get(_text(raw.get("knowledge")))
            beat_key = _text(raw.get("beat"))
            if item is not None and beat_key in beat_keys:
                item.since_beat = beat_key
        state_map = {item.key: item for item in self.prototype.state_changes}
        for raw in _as_list(data.get("state_change_anchors")):
            if not isinstance(raw, Mapping):
                continue
            item = state_map.get(_text(raw.get("state_change")))
            beat_key = _text(raw.get("beat"))
            if item is not None and beat_key in beat_keys:
                item.beat_key = beat_key

    # ------------------------------------------------------------------ judge
    def _judge(self) -> None:
        self._judge_foreshadow()
        self._judge_relation_alias()
        self._judge_timeline_edges()
        self._enforce_foreshadow()
        self._enforce_relation_alias()

    def _judge_foreshadow(self) -> None:
        if not self.prototype.foreshadows:
            return
        beats = [
            {
                "key": item.key,
                "title": item.title,
                "summary": item.summary,
                "ordinal": item.ordinal,
            }
            for item in self.prototype.beats
        ]

        def run_batch(batch: Sequence[Foreshadow]) -> list[ForeshadowEvent]:
            payload = {
                "foreshadows": [
                    {
                        "key": item.key,
                        "subject": item.subject,
                        "kind": item.kind,
                        "importance": item.importance,
                    }
                    for item in batch
                ],
                "beats": beats,
            }
            data = self.runner.run(
                "judge.foreshadow",
                payload,
                validate=lambda value: self._validate_foreshadow_output(value, batch),
            )
            by_key = {item.key: item for item in batch}
            parsed: list[ForeshadowEvent] = []
            for raw in _as_list(data.get("foreshadows")):
                if not isinstance(raw, Mapping):
                    continue
                foreshadow = by_key.get(_text(raw.get("foreshadow")))
                if foreshadow is None:
                    continue
                for event_raw in _as_list(raw.get("events")):
                    if not isinstance(event_raw, Mapping):
                        continue
                    parsed.append(
                        ForeshadowEvent(
                            foreshadow_key=foreshadow.key,
                            beat_key=_text(event_raw.get("beat")),
                            status=_text(event_raw.get("status")),
                            meaning=_text(event_raw.get("meaning")),
                        )
                    )
            return parsed

        def collect(batch: Sequence[Foreshadow]) -> list[ForeshadowEvent]:
            try:
                return run_batch(batch)
            except LLMOutputError:
                if len(batch) <= 1:
                    raise
                middle = len(batch) // 2
                return collect(batch[:middle]) + collect(batch[middle:])

        events: list[ForeshadowEvent] = []
        batch_size = 8
        try:
            for start in range(0, len(self.prototype.foreshadows), batch_size):
                batch = self.prototype.foreshadows[start : start + batch_size]
                events.extend(collect(batch))
        except (LLMError, PromptError, LLMOutputError) as exc:
            if self.options.strict:
                raise
            self._warn("extract.judge_foreshadow_skipped", str(exc))
            return
        self.prototype.foreshadow_events = events

    def _validate_foreshadow_output(
        self,
        data: Mapping[str, Any],
        foreshadows: Sequence[Foreshadow] | None = None,
    ) -> None:
        selected = list(foreshadows) if foreshadows is not None else self.prototype.foreshadows
        by_key = {item.key: item for item in selected}
        raw_items = data.get("foreshadows")
        if not isinstance(raw_items, list):
            raise ValueError("foreshadows 必须是数组")
        seen: set[str] = set()
        for raw in raw_items:
            if not isinstance(raw, Mapping):
                raise ValueError("foreshadows 的每一项必须是 object")
            key = _text(raw.get("foreshadow"))
            if key not in by_key:
                raise ValueError(f"未知伏笔：{key!r}")
            if key in seen:
                raise ValueError(f"伏笔重复：{key}")
            seen.add(key)
            raw_events = raw.get("events")
            if not isinstance(raw_events, list) or not raw_events:
                raise ValueError(f"伏笔 {key} 必须给出至少一个事件")
            events = [
                ForeshadowEvent(
                    foreshadow_key=key,
                    beat_key=_text(item.get("beat")),
                    status=_text(item.get("status")),
                    meaning=_text(item.get("meaning")),
                )
                for item in raw_events
                if isinstance(item, Mapping)
            ]
            if len(events) != len(raw_events):
                raise ValueError(f"伏笔 {key} 的事件必须是 object")
            self._check_foreshadow_events(
                by_key[key],
                self._dedupe_foreshadow_same_beat(by_key[key], events, warn=False),
            )
        missing = sorted(set(by_key) - seen)
        if missing:
            raise ValueError(f"伏笔未覆盖：{', '.join(missing)}")

    def _dedupe_foreshadow_same_beat(
        self,
        foreshadow: Foreshadow,
        events: Sequence[ForeshadowEvent],
        *,
        warn: bool = True,
    ) -> list[ForeshadowEvent]:
        """同一拍只保留一条事件，优先级 planted > paid/subverted > emphasized。"""
        grouped: dict[str, list[ForeshadowEvent]] = {}
        for item in events:
            grouped.setdefault(item.beat_key, []).append(item)
        kept: list[ForeshadowEvent] = []
        for beat_key, group in grouped.items():
            if len(group) == 1:
                kept.append(group[0])
                continue
            if warn:
                self._warn(
                    "extract.foreshadow_same_beat",
                    "同一伏笔在同一拍出现多条事件，已按优先级保留一条",
                    foreshadow=foreshadow.key,
                    beat=beat_key,
                    statuses=[item.status for item in group],
                )
            planted = [item for item in group if item.status == "planted"]
            terminal = [
                item for item in group if item.status in ("paid", "subverted")
            ]
            if planted:
                kept.append(planted[0])
            elif terminal:
                kept.append(terminal[0])
            else:
                kept.append(group[0])
        return kept

    def _check_foreshadow_events(
        self, foreshadow: Foreshadow, events: Sequence[ForeshadowEvent]
    ) -> None:
        allowed = {"planted", "emphasized", "paid", "subverted"}
        for item in events:
            if item.status not in allowed:
                raise ValueError(f"伏笔 {foreshadow.key} 的事件状态非法：{item.status!r}")
            if item.beat_key not in self.spans:
                raise ValueError(f"伏笔 {foreshadow.key} 引用了不存在的拍：{item.beat_key!r}")
            if not (item.meaning or "").strip():
                raise ValueError(f"伏笔 {foreshadow.key} 的事件 meaning 不能为空")
            if item.status == "emphasized" and any(
                marker in item.meaning
                for marker in ("首次埋设", "第一次埋下", "初次埋设")
            ):
                raise ValueError(
                    f"伏笔 {foreshadow.key} 的 emphasized meaning 不能写成首次埋设：{item.meaning}"
                )
        planted = [item for item in events if item.status == "planted"]
        if len(planted) != 1:
            raise ValueError(f"伏笔 {foreshadow.key} 必须恰好有一个 planted，实际 {len(planted)}")
        plant_ordinal = self._beat_ordinal(planted[0].beat_key)
        for item in events:
            if item.status != "planted" and self._beat_ordinal(item.beat_key) <= plant_ordinal:
                raise ValueError(
                    f"伏笔 {foreshadow.key} 的 {item.status} 必须晚于 planted（{item.beat_key}）"
                )
        if sum(item.status == "paid" for item in events) > 1:
            raise ValueError(f"伏笔 {foreshadow.key} 有多个 paid")
        if sum(item.status == "subverted" for item in events) > 1:
            raise ValueError(f"伏笔 {foreshadow.key} 有多个 subverted")

    def _enforce_foreshadow(self) -> None:
        for foreshadow in self.prototype.foreshadows:
            events = [
                item
                for item in self.prototype.foreshadow_events
                if item.foreshadow_key == foreshadow.key
            ]
            if not events:
                continue
            events = self._dedupe_foreshadow_same_beat(foreshadow, events)
            try:
                self._check_foreshadow_events(foreshadow, events)
            except ValueError as exc:
                if self.options.strict:
                    raise ValidationError(str(exc)) from exc
                self._warn(
                    "extract.foreshadow_invalid",
                    str(exc),
                    foreshadow=foreshadow.key,
                )
                events = []
            ordered = sorted(
                events,
                key=lambda item: (
                    item.status != "planted",
                    self._beat_ordinal(item.beat_key),
                ),
            )
            self.prototype.foreshadow_events = [
                item
                for item in self.prototype.foreshadow_events
                if item.foreshadow_key != foreshadow.key
            ] + ordered

    def _beat_ordinal(self, beat_key: str) -> int:
        beat = self.prototype.beat_by_key(beat_key)
        return beat.ordinal if beat is not None else 10**9

    def _relation_publicity(self, relation_key: str, beat_key: str) -> str:
        ordinal = self._beat_ordinal(beat_key)
        latest: RelationEvent | None = None
        for event in self.prototype.relation_events:
            if event.relation_key != relation_key or event.status not in ("start", "changed"):
                continue
            if self._beat_ordinal(event.beat_key) > ordinal:
                continue
            if latest is None or self._beat_ordinal(event.beat_key) >= self._beat_ordinal(
                latest.beat_key
            ):
                latest = event
        if latest is not None:
            return latest.publicity
        relation = next(
            (item for item in self.prototype.relations if item.key == relation_key), None
        )
        return relation.publicity if relation is not None else "public"

    def _enforce_relation_alias(self) -> None:
        for relation in self.prototype.relations:
            events = [
                item
                for item in self.prototype.relation_events
                if item.relation_key == relation.key
            ]
            starts = [item for item in events if item.status == "start"]
            ends = [item for item in events if item.status == "end"]
            changes = [item for item in events if item.status == "changed"]
            filtered: list[RelationEvent] = []
            if starts:
                start = min(starts, key=lambda item: self._beat_ordinal(item.beat_key))
                filtered.append(start)
                start_ordinal = self._beat_ordinal(start.beat_key)
                end = next(
                    (
                        item
                        for item in sorted(
                            ends, key=lambda item: self._beat_ordinal(item.beat_key)
                        )
                        if self._beat_ordinal(item.beat_key) >= start_ordinal
                    ),
                    None,
                )
                if end is not None:
                    filtered.append(end)
                end_ordinal = (
                    self._beat_ordinal(end.beat_key) if end is not None else 10**9
                )
                seen_changes: set[str] = set()
                for change in sorted(
                    changes, key=lambda item: self._beat_ordinal(item.beat_key)
                ):
                    ordinal = self._beat_ordinal(change.beat_key)
                    if ordinal <= start_ordinal or ordinal > end_ordinal:
                        continue
                    if change.beat_key in seen_changes:
                        continue
                    seen_changes.add(change.beat_key)
                    filtered.append(change)
            self.prototype.relation_events = [
                item
                for item in self.prototype.relation_events
                if item.relation_key != relation.key
            ] + filtered
        for alias in self.prototype.aliases:
            events = [
                item
                for item in self.prototype.alias_events
                if item.alias_key == alias.key
            ]
            starts = [item for item in events if item.status == "start"]
            if not starts:
                continue
            start = min(starts, key=lambda item: self._beat_ordinal(item.beat_key))
            start_ordinal = self._beat_ordinal(start.beat_key)
            kept = [start]
            for end in sorted(
                (item for item in events if item.status == "end"),
                key=lambda item: self._beat_ordinal(item.beat_key),
            ):
                if self._beat_ordinal(end.beat_key) > start_ordinal:
                    kept.append(end)
                    break
            self.prototype.alias_events = [
                item
                for item in self.prototype.alias_events
                if item.alias_key != alias.key
            ] + kept
        self.prototype.foreshadow_events.sort(
            key=lambda item: (
                item.status != "planted",
                self._beat_ordinal(item.beat_key),
            )
        )
        self.prototype.relation_events.sort(
            key=lambda item: (
                self._beat_ordinal(item.beat_key),
                item.status != "start",
            )
        )
        self.prototype.alias_events.sort(
            key=lambda item: self._beat_ordinal(item.beat_key)
        )

    def _judge_relation_alias(self) -> None:
        if not self.prototype.relations and not self.prototype.aliases:
            return
        beats = [{"key": item.key, "title": item.title} for item in self.prototype.beats]
        self.prototype.relation_events = []
        self.prototype.alias_events = []
        relation_map = {item.key: item for item in self.prototype.relations}
        alias_map = {item.key: item for item in self.prototype.aliases}
        items: list[tuple[str, Relation | Alias]] = [
            ("relation", item) for item in self.prototype.relations
        ] + [("alias", item) for item in self.prototype.aliases]
        batch_size = 8
        for start in range(0, len(items), batch_size):
            batch = items[start : start + batch_size]
            relations = [item for kind, item in batch if kind == "relation"]
            aliases = [item for kind, item in batch if kind == "alias"]
            payload = {
                "relations": [
                    {
                        "key": item.key,
                        "from": item.from_key,
                        "to": item.to_key,
                        "kind": item.kind,
                        "label": item.label,
                        "initial_publicity": item.publicity,
                    }
                    for item in relations
                ],
                "aliases": [{"key": item.key, "alias": item.alias} for item in aliases],
                "beats": beats,
            }
            try:
                data = self.runner.run(
                    "judge.relation_alias",
                    payload,
                    validate=lambda value, relations=relations, aliases=aliases: (
                        self._validate_relation_alias_output(value, relations, aliases)
                    ),
                )
            except (LLMError, PromptError, LLMOutputError) as exc:
                if self.options.strict:
                    raise
                self._warn("extract.judge_relation_alias_skipped", str(exc))
                return
            for raw in _as_list(data.get("relations")):
                if not isinstance(raw, Mapping):
                    continue
                relation = relation_map[_text(raw.get("relation"))]
                start_beat = _text(raw.get("start"))
                meaning = _text(raw.get("meaning"))
                self.prototype.relation_events.append(
                    RelationEvent(
                        relation_key=relation.key,
                        beat_key=start_beat,
                        status="start",
                        publicity=_text(raw.get("start_publicity")),
                        meaning=meaning,
                    )
                )
                for change in _as_list(raw.get("changes")):
                    self.prototype.relation_events.append(
                        RelationEvent(
                            relation_key=relation.key,
                            beat_key=_text(change.get("beat")),
                            status="changed",
                            publicity=_text(change.get("publicity")),
                            meaning=_text(change.get("meaning")),
                        )
                    )
                end_beat = _text(raw.get("end"))
                if end_beat:
                    self.prototype.relation_events.append(
                        RelationEvent(
                            relation_key=relation.key,
                            beat_key=end_beat,
                            status="end",
                            publicity=self._relation_publicity(relation.key, end_beat),
                            meaning=_text(raw.get("end_meaning")),
                        )
                    )
            for raw in _as_list(data.get("aliases")):
                if not isinstance(raw, Mapping):
                    continue
                alias = alias_map[_text(raw.get("alias"))]
                meaning = _text(raw.get("meaning"))
                self.prototype.alias_events.append(
                    AliasEvent(
                        alias_key=alias.key,
                        beat_key=_text(raw.get("start")),
                        status="start",
                        meaning=meaning,
                    )
                )
                end_beat = _text(raw.get("end"))
                if end_beat:
                    self.prototype.alias_events.append(
                        AliasEvent(
                            alias_key=alias.key,
                            beat_key=end_beat,
                            status="end",
                            meaning=_text(raw.get("end_meaning")),
                        )
                    )

    def _validate_relation_alias_output(
        self,
        data: Mapping[str, Any],
        relations: Sequence[Relation] | None = None,
        aliases: Sequence[Alias] | None = None,
    ) -> None:
        relation_keys = {
            item.key for item in (relations if relations is not None else self.prototype.relations)
        }
        returned_relations: set[str] = set()
        for index, raw in enumerate(_as_list(data.get("relations")), start=1):
            if not isinstance(raw, Mapping):
                raise ValueError(f"relations[{index}] 必须是 object")
            key = _text(raw.get("relation"))
            if key not in relation_keys:
                raise ValueError(f"relations[{index}] 引用了不存在的关系：{key!r}")
            if key in returned_relations:
                raise ValueError(f"关系 {key} 重复出现")
            returned_relations.add(key)
            start = _text(raw.get("start"))
            if start not in self.spans:
                raise ValueError(f"关系 {key} 的 start 不在任何拍中：{start!r}")
            if _text(raw.get("start_publicity")) not in RELATION_PUBLICITY:
                raise ValueError(
                    f"关系 {key} 的 start_publicity 不合法："
                    f"{raw.get('start_publicity')!r}"
                )
            if not _text(raw.get("meaning")):
                raise ValueError(f"关系 {key} 缺少 meaning")
            start_ordinal = self._beat_ordinal(start)
            end = _text(raw.get("end"))
            end_ordinal = 10**9
            if end:
                if end not in self.spans:
                    raise ValueError(f"关系 {key} 的 end 不在任何拍中：{end!r}")
                end_ordinal = self._beat_ordinal(end)
                if end_ordinal <= start_ordinal:
                    raise ValueError(f"关系 {key} 的 end 不晚于 start")
                if not _text(raw.get("end_meaning")):
                    raise ValueError(f"关系 {key} 的 end 缺少 end_meaning")
            seen_changes: set[str] = set()
            for jndex, change in enumerate(_as_list(raw.get("changes")), start=1):
                if not isinstance(change, Mapping):
                    raise ValueError(f"关系 {key} 的 changes[{jndex}] 必须是 object")
                beat_key = _text(change.get("beat"))
                if beat_key not in self.spans:
                    raise ValueError(
                        f"关系 {key} 的 changes[{jndex}] 引用了不存在的拍："
                        f"{beat_key!r}"
                    )
                if beat_key in seen_changes:
                    raise ValueError(f"关系 {key} 的 changes 重复引用拍 {beat_key}")
                seen_changes.add(beat_key)
                ordinal = self._beat_ordinal(beat_key)
                if ordinal <= start_ordinal or ordinal > end_ordinal:
                    raise ValueError(
                        f"关系 {key} 的 changes[{jndex}] 不在 start 与 end 之间"
                    )
                if _text(change.get("publicity")) not in RELATION_PUBLICITY:
                    raise ValueError(
                        f"关系 {key} 的 changes[{jndex}] 的 publicity 不合法"
                    )
                if not _text(change.get("meaning")):
                    raise ValueError(f"关系 {key} 的 changes[{jndex}] 缺少 meaning")
        missing_relations = relation_keys - returned_relations
        if missing_relations:
            raise ValueError(
                "以下关系没有判定结果：" + "、".join(sorted(missing_relations))
            )

        alias_keys = {
            item.key for item in (aliases if aliases is not None else self.prototype.aliases)
        }
        returned_aliases: set[str] = set()
        for index, raw in enumerate(_as_list(data.get("aliases")), start=1):
            if not isinstance(raw, Mapping):
                raise ValueError(f"aliases[{index}] 必须是 object")
            key = _text(raw.get("alias"))
            if key not in alias_keys:
                raise ValueError(f"aliases[{index}] 引用了不存在的称呼：{key!r}")
            if key in returned_aliases:
                raise ValueError(f"称呼 {key} 重复出现")
            returned_aliases.add(key)
            start = _text(raw.get("start"))
            if start not in self.spans:
                raise ValueError(f"称呼 {key} 的 start 不在任何拍中：{start!r}")
            if not _text(raw.get("meaning")):
                raise ValueError(f"称呼 {key} 缺少 meaning")
            end = _text(raw.get("end"))
            if end:
                if end not in self.spans:
                    raise ValueError(f"称呼 {key} 的 end 不在任何拍中：{end!r}")
                if self._beat_ordinal(end) <= self._beat_ordinal(start):
                    raise ValueError(f"称呼 {key} 的 end 不晚于 start")
                if not _text(raw.get("end_meaning")):
                    raise ValueError(f"称呼 {key} 的 end 缺少 end_meaning")
        missing_aliases = alias_keys - returned_aliases
        if missing_aliases:
            raise ValueError(
                "以下称呼没有判定结果：" + "、".join(sorted(missing_aliases))
            )

    def _judge_timeline_edges(self) -> None:
        payload = {
            "beats": [
                {
                    "key": item.key,
                    "title": item.title,
                    "timeline": item.timeline_key,
                    "story_time_order": item.story_time_order,
                }
                for item in self.prototype.beats
            ],
            "timelines": [
                {"key": item.key, "name": item.name, "kind": item.kind}
                for item in self.prototype.timelines
            ],
        }
        data = self.runner.run(
            "judge.timeline_edges",
            payload,
            validate=self._validate_timeline_edges_output,
        )
        beat_map = {item.key: item for item in self.prototype.beats}
        for raw in _as_list(data.get("beats")):
            beat = beat_map[_text(raw.get("beat"))]
            beat.timeline_key = _text(raw.get("timeline"))
            beat.story_time_order = int(raw["story_time_order"])
        for raw in _as_list(data.get("edges")):
            from_key = _text(raw.get("from"))
            to_key = _text(raw.get("to"))
            kind = _text(raw.get("kind"))
            if any(
                item.from_beat == from_key and item.to_beat == to_key
                for item in self.prototype.beat_edges
            ):
                continue
            self.prototype.beat_edges.append(
                BeatEdge(
                    from_beat=from_key,
                    to_beat=to_key,
                    kind=kind,
                    note=_optional_text(raw.get("note")),
                )
            )

    def _validate_timeline_edges_output(self, data: Mapping[str, Any]) -> None:
        beat_keys = {item.key for item in self.prototype.beats}
        timeline_keys = {item.key for item in self.prototype.timelines}
        seen: set[str] = set()
        orders: set[int] = set()
        for index, raw in enumerate(_as_list(data.get("beats")), start=1):
            if not isinstance(raw, Mapping):
                raise ValueError(f"beats[{index}] 必须是 object")
            beat_key = _text(raw.get("beat"))
            if beat_key not in beat_keys:
                raise ValueError(f"beats[{index}] 引用了不存在的拍：{beat_key!r}")
            if beat_key in seen:
                raise ValueError(f"拍 {beat_key} 重复出现")
            seen.add(beat_key)
            if _text(raw.get("timeline")) not in timeline_keys:
                raise ValueError(
                    f"拍 {beat_key} 引用了不存在的时间线：{raw.get('timeline')!r}"
                )
            order = raw.get("story_time_order")
            if not isinstance(order, int) or isinstance(order, bool) or order <= 0:
                raise ValueError(f"拍 {beat_key} 的 story_time_order 不是正整数")
            if order in orders:
                raise ValueError(f"story_time_order 重复：{order}")
            orders.add(order)
        missing = beat_keys - seen
        if missing:
            raise ValueError("以下拍没有时间线判定：" + "、".join(sorted(missing)))
        for index, raw in enumerate(_as_list(data.get("edges")), start=1):
            if not isinstance(raw, Mapping):
                raise ValueError(f"edges[{index}] 必须是 object")
            for field in ("from", "to"):
                if _text(raw.get(field)) not in beat_keys:
                    raise ValueError(f"edges[{index}] 的 {field} 不在拍列表中")
            if _text(raw.get("from")) == _text(raw.get("to")):
                raise ValueError(f"edges[{index}] 是自环")
            if _text(raw.get("kind")) not in EDGE_KINDS:
                raise ValueError(f"edges[{index}] 的 kind 不合法")

    # ------------------------------------------------------------------ finalize
    def _judge_plotlines(self) -> None:
        """给没有 meaning 的 beat_plotline 补一句具体意义；不造默认意义。"""
        pending = [
            item for item in self.prototype.beat_plotlines if not item.meaning
        ]
        if not pending:
            return
        beats = {item.key: item for item in self.prototype.beats}
        plotlines = {item.key: item for item in self.prototype.plotlines}
        by_marker = {
            (item.beat_key, item.plotline_key): item
            for item in self.prototype.beat_plotlines
        }
        for start in range(0, len(pending), 80):
            batch = pending[start:start + 80]
            beat_keys = {item.beat_key for item in batch}
            plotline_keys = {item.plotline_key for item in batch}
            payload = {
                "beats": [
                    {"key": key, "title": beats[key].title, "summary": beats[key].summary}
                    for key in sorted(beat_keys)
                    if key in beats
                ],
                "plotlines": [
                    {"key": key, "name": plotlines[key].name, "kind": plotlines[key].kind}
                    for key in sorted(plotline_keys)
                    if key in plotlines
                ],
                "links": [
                    {"beat": item.beat_key, "plotline": item.plotline_key}
                    for item in batch
                ],
            }
            data, error = self.runner.try_run("judge.plotlines", payload)
            if data is None:
                if error:
                    self._warn("extract.judge_plotlines_skipped", error)
                continue
            for raw in _as_list(data.get("links")):
                if not isinstance(raw, Mapping):
                    continue
                link = by_marker.get((_text(raw.get("beat")), _text(raw.get("plotline"))))
                meaning = _optional_text(raw.get("meaning"))
                if link is not None and meaning:
                    link.meaning = meaning

    def _finalize_beats(self) -> None:
        self.prototype.beats.sort(key=lambda item: item.ordinal)

        self.prototype.beat_entities = _dedupe(
            self.prototype.beat_entities, key=lambda item: (item.beat_key, item.entity_key)
        )
        self.prototype.beat_edges = _dedupe(
            self.prototype.beat_edges, key=lambda item: (item.from_beat, item.to_beat, item.kind)
        )
        self.prototype.beat_plotlines = _dedupe(
            self.prototype.beat_plotlines, key=lambda item: (item.beat_key, item.plotline_key)
        )
        self.prototype.foreshadow_events = _dedupe(
            self.prototype.foreshadow_events,
            key=lambda item: (item.foreshadow_key, item.beat_key, item.status),
        )
        self.prototype.relation_events = _dedupe(
            self.prototype.relation_events,
            key=lambda item: (item.relation_key, item.beat_key, item.status),
        )
        self.prototype.alias_events = _dedupe(
            self.prototype.alias_events, key=lambda item: (item.alias_key, item.status)
        )
        # 只保留能落库的候选：锚定不到拍的 knowledge/state 不写。
        self.prototype.knowledge = [
            item for item in self.prototype.knowledge if item.since_beat is not None
        ]
        self.prototype.state_changes = [
            item for item in self.prototype.state_changes if item.beat_key is not None
        ]
        if self.prototype.facts:
            self.prototype.facts = _dedupe(
                self.prototype.facts, key=lambda item: _norm(item.statement)
            )

    # ------------------------------------------------------------------ helpers
    def _ensure_entity(
        self,
        *,
        kind: str,
        name: str,
        description: str | None,
        importance: int,
        role: str | None,
        profile: Mapping[str, Any],
        aliases: list[str],
    ) -> Entity:
        marker = (kind, _norm(name))
        entity = self._entities.get(marker)
        if entity is None:
            alias_entity = self._aliases.get(_norm(name))
            if alias_entity is not None and alias_entity.kind == kind:
                entity = alias_entity
                self._entities[marker] = entity
            else:
                entity = Entity(
                    key=f"entity:{len(self.prototype.entities) + 1}",
                    kind=kind,
                    name=name,
                    description=description,
                    importance=importance,
                    role=role,
                )
                self.prototype.entities.append(entity)
                self._entities[marker] = entity
                if _norm(entity.name) not in self._aliases:
                    self._aliases[_norm(entity.name)] = entity
        if description and not entity.description:
            entity.description = description
        entity.importance = max(entity.importance, importance)
        if role and not entity.role:
            entity.role = role
        self._merge_profile(entity, profile)
        for alias in aliases:
            self._add_alias(entity, alias)
        return entity

    @staticmethod
    def _stage_chain(values: list[str]) -> str:
        return " → ".join(values)

    def _merge_profile(self, entity: Entity, profile: Mapping[str, Any]) -> None:
        """按章节顺序合并 profile；身份/职业保留出现顺序，arc 保留首末。"""
        for raw_key, raw_value in profile.items():
            key = str(raw_key)
            value = _optional_text(raw_value)
            if value is None:
                continue
            if key in {"identity", "occupation"}:
                history = entity.transitions.setdefault(key, [])
                for part in value.replace("->", "→").split("→"):
                    part = part.strip()
                    if part and part not in history:
                        history.append(part)
                if history:
                    entity.profile[key] = self._stage_chain(history)
            elif key == "arc_start":
                entity.profile.setdefault(key, value)
            elif key == "arc_end":
                entity.profile[key] = value
            else:
                entity.profile.setdefault(key, value)

    def _add_alias(
        self,
        entity: Entity,
        alias: str,
        *,
        alias_type: str = "nickname",
        from_key: str | None = None,
    ) -> None:
        alias = alias.strip()
        if not alias or not _valid_address_term(alias):
            return
        if _norm(alias) == _norm(entity.name):
            return
        if alias not in entity.aliases:
            entity.aliases.append(alias)
        if _norm(alias) not in self._aliases:
            self._aliases[_norm(alias)] = entity
        if any(
            _norm(item.alias) == _norm(alias)
            and item.entity_key == entity.key
            and item.from_key == from_key
            for item in self.prototype.aliases
        ):
            return
        self.prototype.aliases.append(
            Alias(
                key=f"alias:{len(self.prototype.aliases) + 1}",
                entity_key=entity.key,
                alias=alias,
                alias_type=alias_type,
                from_key=from_key,
            )
        )

    def _ensure_plotline(
        self, *, name: str, kind: str, description: str | None
    ) -> Plotline:
        marker = _norm(name)
        plotline = self._plotlines.get(marker)
        if plotline is None:
            plotline = Plotline(
                key=f"plotline:{len(self.prototype.plotlines) + 1}",
                name=name,
                kind=kind,
                description=description,
            )
            self._plotlines[marker] = plotline
            self.prototype.plotlines.append(plotline)
        elif description and not plotline.description:
            plotline.description = description
        return plotline

    def _ensure_fact(
        self,
        *,
        statement: str,
        kind: str,
        truth: bool,
        about_key: str | None = None,
        importance: int = 3,
        note: str | None = None,
    ) -> Fact:
        marker = _norm(statement)
        fact = self._facts.get(marker)
        if fact is None:
            fact = Fact(
                key=f"fact:{len(self.prototype.facts) + 1}",
                statement=statement,
                kind=kind,
                truth=truth,
                about_key=about_key,
                importance=importance,
                note=note,
            )
            self._facts[marker] = fact
            self.prototype.facts.append(fact)
        else:
            if about_key and not fact.about_key:
                fact.about_key = about_key
            if note and not fact.note:
                fact.note = note
            fact.importance = max(fact.importance, importance)
        return fact

    def _ensure_foreshadow(
        self,
        *,
        subject: str,
        kind: str,
        payoff_expectation: str | None,
        importance: int,
        note: str | None = None,
    ) -> Foreshadow:
        marker = _norm(subject)
        foreshadow = self._foreshadows.get(marker)
        if foreshadow is None:
            foreshadow = Foreshadow(
                key=f"foreshadow:{len(self.prototype.foreshadows) + 1}",
                subject=subject,
                kind=kind,
                payoff_expectation=payoff_expectation,
                importance=importance,
                note=note,
            )
            self._foreshadows[marker] = foreshadow
            self.prototype.foreshadows.append(foreshadow)
        else:
            if payoff_expectation and not foreshadow.payoff_expectation:
                foreshadow.payoff_expectation = payoff_expectation
            if note and not foreshadow.note:
                foreshadow.note = note
            foreshadow.importance = max(foreshadow.importance, importance)
        return foreshadow

    def _ensure_rule(
        self,
        *,
        name: str,
        kind: str,
        description: str,
        cost: str | None = None,
        limits: str | None = None,
        exceptions: str | None = None,
        enforcement: str | None = None,
        note: str | None = None,
    ) -> WorldRule:
        marker = _norm(name)
        rule = self._rules.get(marker)
        if rule is None:
            rule = WorldRule(
                key=f"world_rule:{len(self.prototype.world_rules) + 1}",
                name=name,
                kind=kind,
                description=description,
                cost=cost,
                limits=limits,
                exceptions=exceptions,
                enforcement=enforcement,
                note=note,
            )
            self._rules[marker] = rule
            self.prototype.world_rules.append(rule)
        else:
            for field_name, value in (
                ("description", description),
                ("cost", cost),
                ("limits", limits),
                ("exceptions", exceptions),
                ("enforcement", enforcement),
                ("note", note),
            ):
                if value and not getattr(rule, field_name):
                    setattr(rule, field_name, value)
        return rule

    def _ensure_theme(
        self,
        *,
        name: str,
        description: str | None,
        motif: str | None = None,
        note: str | None = None,
    ) -> Theme:
        marker = _norm(name)
        theme = self._themes.get(marker)
        if theme is None:
            theme = Theme(
                key=f"theme:{len(self.prototype.themes) + 1}",
                name=name,
                description=description,
                motif=motif,
                note=note,
            )
            self._themes[marker] = theme
            self.prototype.themes.append(theme)
        else:
            if description and not theme.description:
                theme.description = description
            if motif and not theme.motif:
                theme.motif = motif
            if note and not theme.note:
                theme.note = note
        return theme

    def _warn(self, code: str, message: str, **context: Any) -> None:
        self.warnings.append(Warning(code=code, message=message, context=context))


__all__ = ["Extraction", "ExtractionPipeline"]
