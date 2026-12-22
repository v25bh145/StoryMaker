"""视频链路的中间数据结构。"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal


@dataclass(frozen=True)
class Probe:
    path: Path
    duration_sec: float
    fps: float
    width: int
    height: int
    has_audio: bool
    subtitle_streams: tuple[str, ...] = ()
    rotation: int = 0
    container: str = ""

    @property
    def portrait(self) -> bool:
        return self.height > self.width


@dataclass(frozen=True)
class Cue:
    start_ms: int
    end_ms: int
    text: str
    speaker: str | None = None
    source: Literal["external", "embedded", "ocr", "asr"] = "ocr"
    confidence: float = 1.0


@dataclass(frozen=True)
class Shot:
    index: int
    start_ms: int
    end_ms: int
    keyframe: str | None = None

    @property
    def duration_ms(self) -> int:
        return self.end_ms - self.start_ms


@dataclass(frozen=True)
class CharacterMention:
    name: str
    appearance: dict[str, str] = field(default_factory=dict)
    emotion: str = ""


@dataclass(frozen=True)
class ShotEvidence:
    shot_size: str | None = None
    camera_angle: str | None = None
    camera_pos: str | None = None
    camera_mov: str | None = None
    camera_zoom: str | None = None
    effect: str | None = None
    description: str = ""
    characters: tuple[CharacterMention, ...] = ()
    location: dict[str, str] = field(default_factory=dict)
    location_name: str = ""
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SceneSpan:
    index: int
    shot_start: int
    shot_end: int
    slugline: str = ""
    int_ext: str | None = None
    time_of_day: str | None = None
    location_name: str = ""
    summary: str = ""
    pov: str = ""
    bgm: str = ""
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class BeatSpan:
    index: int
    scene_start: int
    scene_end: int
    title: str = ""
    summary: str = ""
    function_tag: str = ""
    goal: str = ""
    obstacle: str = ""
    outcome: str = ""
    value_from: str = ""
    value_to: str = ""
    emotion: int = 0
    tension: int = 0
    story_time_text: str = ""
    location_name: str = ""
    pov: str = ""
    raw: dict[str, Any] = field(default_factory=dict)
