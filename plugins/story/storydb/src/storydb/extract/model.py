"""抽取流水线的内部模型。

这些 dataclass 只在库内部使用；落库时统一转成 SQLite 参数。它们不依赖
LLM、不依赖 prompt，也不做校验——校验在 pipeline 与 persist 两层完成。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class Meta:
    title: str
    kind: str = "novel"
    language: str = "zh"


@dataclass
class Entity:
    key: str
    kind: str
    name: str
    description: str | None = None
    importance: int = 3
    role: str | None = None
    profile: dict[str, Any] = field(default_factory=dict)
    transitions: dict[str, list[str]] = field(default_factory=dict)
    aliases: list[str] = field(default_factory=list)


@dataclass
class Alias:
    key: str
    entity_key: str
    alias: str
    alias_type: str = "nickname"
    from_key: str | None = None


@dataclass
class Relation:
    key: str
    from_key: str
    to_key: str
    kind: str
    label: str | None = None
    directed: bool = True
    strength: int = 3
    publicity: str = "public"
    description: str | None = None


@dataclass
class Plotline:
    key: str
    name: str
    kind: str = "sub"
    description: str | None = None


@dataclass
class Timeline:
    key: str
    name: str
    kind: str = "main"
    description: str | None = None


@dataclass
class WorldRule:
    key: str
    name: str
    kind: str = "social"
    statement: str = ""
    description: str = ""
    cost: str | None = None
    limits: str | None = None
    exceptions: str | None = None
    enforcement: str | None = None


@dataclass
class Theme:
    key: str
    name: str
    statement: str = ""
    description: str = ""
    motif: str | None = None


@dataclass
class Beat:
    key: str
    ordinal: int
    title: str
    summary: str
    slugline: str = ""
    int_ext: str = ""
    time_of_day: str = ""
    function_tag: str | None = None
    goal: str | None = None
    obstacle: str | None = None
    outcome: str | None = None
    value_from: str | None = None
    value_to: str | None = None
    emotion: int = 0
    tension: int = 5
    story_time_text: str | None = None
    story_time_order: int | None = None
    timeline_key: str | None = None
    location_key: str | None = None
    pov_key: str | None = None
    evidence: str = ""
    sentence_start: int = 0
    sentence_end: int = 0
    chapter_index: int = 0
    partition_index: int = 0
    segment_index: int = 0
    source_start: int = 0
    source_end: int = 0


@dataclass
class BeatEntity:
    beat_key: str
    entity_key: str
    role: str = "actor"
    appearance: str | None = None
    emotion: str | None = None


@dataclass
class BeatEdge:
    from_beat: str
    to_beat: str
    kind: str = "causes"
    description: str | None = None


@dataclass
class BeatPlotline:
    beat_key: str
    plotline_key: str
    description: str = ""


@dataclass
class Fact:
    key: str
    statement: str
    kind: str = "event"
    truth: bool = True
    reveal_beat: str | None = None
    about_key: str | None = None
    importance: int = 3
    description: str | None = None


@dataclass
class KnowledgeCandidate:
    key: str
    fact_key: str
    entity_key: str
    state: str = "knows"
    evidence: str = ""
    since_beat: str | None = None
    learned_from: str | None = None
    description: str | None = None


@dataclass
class StateChangeCandidate:
    key: str
    entity_key: str
    field: str
    from_value: str | None = None
    to_value: str | None = None
    reason: str | None = None
    evidence: str = ""
    beat_key: str | None = None


@dataclass
class Foreshadow:
    key: str
    subject: str
    kind: str = "mystery"
    payoff_expectation: str | None = None
    importance: int = 2
    description: str | None = None


@dataclass
class ForeshadowEvent:
    foreshadow_key: str
    beat_key: str
    status: str = "planted"
    description: str | None = None


@dataclass
class RelationEvent:
    relation_key: str
    beat_key: str
    status: str = "start"
    publicity: str = "public"
    description: str | None = None


@dataclass
class AliasEvent:
    alias_key: str
    beat_key: str
    status: str = "start"
    description: str | None = None


@dataclass
class ManuscriptPlan:
    volume_index: int
    title: str
    logline: str
    form: str
    premise: str = ""
    theme_line: str = ""


@dataclass
class EpisodePlan:
    chapter_index: int
    volume_index: int
    no: int
    title: str
    logline: str
    hook: str
    cliffhanger: str


@dataclass
class ScenePlan:
    beat_key: str
    chapter_index: int
    volume_index: int
    ordinal: int
    slugline: str
    int_ext: str
    time_of_day: str
    story_time_text: str
    summary: str
    location_key: str | None = None
    pov_key: str | None = None
    word_count: int = 0
    bgm: str | None = None


@dataclass
class Prototype:
    meta: Meta
    timelines: list[Timeline] = field(default_factory=list)
    entities: list[Entity] = field(default_factory=list)
    aliases: list[Alias] = field(default_factory=list)
    relations: list[Relation] = field(default_factory=list)
    plotlines: list[Plotline] = field(default_factory=list)
    world_rules: list[WorldRule] = field(default_factory=list)
    themes: list[Theme] = field(default_factory=list)
    beats: list[Beat] = field(default_factory=list)
    beat_entities: list[BeatEntity] = field(default_factory=list)
    beat_edges: list[BeatEdge] = field(default_factory=list)
    beat_plotlines: list[BeatPlotline] = field(default_factory=list)
    facts: list[Fact] = field(default_factory=list)
    knowledge: list[KnowledgeCandidate] = field(default_factory=list)
    state_changes: list[StateChangeCandidate] = field(default_factory=list)
    foreshadows: list[Foreshadow] = field(default_factory=list)
    foreshadow_events: list[ForeshadowEvent] = field(default_factory=list)
    relation_events: list[RelationEvent] = field(default_factory=list)
    alias_events: list[AliasEvent] = field(default_factory=list)
    manuscripts: list[ManuscriptPlan] = field(default_factory=list)
    episodes: list[EpisodePlan] = field(default_factory=list)
    scenes: list[ScenePlan] = field(default_factory=list)

    def entity_by_key(self, key: str) -> Entity | None:
        return next((item for item in self.entities if item.key == key), None)

    def beat_by_key(self, key: str) -> Beat | None:
        return next((item for item in self.beats if item.key == key), None)


__all__ = [
    "Meta",
    "Entity",
    "Alias",
    "Relation",
    "Plotline",
    "Timeline",
    "WorldRule",
    "Theme",
    "Beat",
    "BeatEntity",
    "BeatEdge",
    "BeatPlotline",
    "Fact",
    "KnowledgeCandidate",
    "StateChangeCandidate",
    "Foreshadow",
    "ForeshadowEvent",
    "RelationEvent",
    "AliasEvent",
    "ManuscriptPlan",
    "EpisodePlan",
    "ScenePlan",
    "Prototype",
]
