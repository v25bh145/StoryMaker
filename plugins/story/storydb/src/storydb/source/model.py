"""原文模型：书 → 卷 → 章 → 段，以及拍→原文的 span。"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterator

from storydb.types import Warning as StoryWarning


@dataclass(frozen=True, slots=True)
class SourceSegment:
    """章内的一段，start/end 相对章文本。"""

    index: int
    start: int
    end: int
    text: str

    @property
    def length(self) -> int:
        return self.end - self.start


@dataclass(frozen=True, slots=True)
class SourceSentence:
    """全书的一句；index 全书 1 基，start/end 相对全书 text。"""

    index: int
    chapter_index: int
    start: int
    end: int
    text: str

    @property
    def length(self) -> int:
        return self.end - self.start


@dataclass(frozen=True, slots=True)
class SourcePartition:
    """章内按 token 预算切出的解析划分；句子编号全书连续。"""

    index: int
    chapter_index: int
    sentence_start: int
    sentence_end: int
    start: int
    end: int
    chars: int
    est_tokens: int


@dataclass(frozen=True, slots=True)
class SourceChapter:
    index: int                 # 全书 0-based；T3 的 chapter_index 用它
    number: int                # 卷内 1-based
    title: str
    text: str
    start: int                 # 相对 SourceBook.text
    end: int
    segments: tuple[SourceSegment, ...] = ()
    sentences: tuple[SourceSentence, ...] = ()
    partitions: tuple[SourcePartition, ...] = ()

    @property
    def length(self) -> int:
        return self.end - self.start


@dataclass(frozen=True, slots=True)
class SourceVolume:
    index: int
    title: str
    chapters: tuple[SourceChapter, ...] = ()


@dataclass(frozen=True, slots=True)
class SourceBook:
    path: Path | None
    title: str
    author: str | None
    text: str
    volumes: tuple[SourceVolume, ...]
    warnings: tuple[StoryWarning, ...] = field(default_factory=tuple)
    sentences: tuple[SourceSentence, ...] = ()
    partitions: tuple[SourcePartition, ...] = ()

    @property
    def chapters(self) -> tuple[SourceChapter, ...]:
        return tuple(ch for volume in self.volumes for ch in volume.chapters)

    def chapter(self, index: int) -> SourceChapter:
        for chapter in self.chapters:
            if chapter.index == index:
                return chapter
        raise IndexError(f"chapter index out of range: {index}")

    def __iter__(self) -> Iterator[SourceChapter]:
        return iter(self.chapters)


@dataclass(frozen=True, slots=True)
class BeatSourceSpan:
    """一拍在原文中的位置；start/end 相对全书 text。"""

    beat_key: str
    chapter_index: int
    segment_index: int
    start: int
    end: int

    @property
    def partition_index(self) -> int:
        return self.segment_index

    @property
    def length(self) -> int:
        return max(0, self.end - self.start)
