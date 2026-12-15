"""纯文本 → 卷/章/段。所有 offset 都相对传入的 text。"""
from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from storydb.source.model import (
    SourceBook,
    SourceChapter,
    SourcePartition,
    SourceSegment,
    SourceSentence,
    SourceVolume,
)
from storydb.types import Warning as StoryWarning

_NUM = r"[〇零一二三四五六七八九十百千两0-9]{1,8}"
_VOLUME_RE = re.compile(rf"^\s*第\s*{_NUM}\s*[卷部](?:[\s:：、.．·\-—].*)?$")
_CHAPTER_RE = re.compile(
    rf"^\s*(?:第\s*{_NUM}\s*[章回节篇]|Chapter\s+\d+|CHAPTER\s+\d+)(?:[\s:：、.．·\-—].*)?$",
    re.I,
)
_MARKDOWN_RE = re.compile(r"^\s{0,3}#{1,3}\s+\S.{0,60}$")
_SENTENCE_END = "。！？!?；;…\n"
_SENTENCE_CLOSERS = set("”’」』）)】》〉]")
_PAREN_CLOSERS = {"（": "）", "(": ")", "【": "】", "[": "]", "〔": "〕"}
_SENTENCE_COMMAS = "，,、：:"
_MAX_SENTENCE_CHARS = 400


@dataclass(slots=True)
class _ChapterManuscript:
    volume_title: str
    title: str
    text: str


def _heading(line: str) -> tuple[str, str] | None:
    stripped = line.strip()
    if not stripped or len(stripped) > 80:
        return None
    if _VOLUME_RE.match(stripped) and not _CHAPTER_RE.match(stripped):
        return "volume", stripped
    if _CHAPTER_RE.match(stripped):
        return "chapter", stripped
    if _MARKDOWN_RE.match(stripped):
        title = re.sub(r"^\s{0,3}#{1,3}\s+", "", stripped).strip()
        return ("chapter", title) if title else None
    return None


def _strip_leading_chapter_heading(text: str, title: str) -> str:
    """去掉 EPUB 章节正文开头重复的章标题行。

    `parse_text` 切章时已排除标题行；EPUB 解析常把标题和正文一起塞进
    chapter text，这里统一剥掉，避免标题被切成一个伪拍。
    """
    stripped = text.lstrip()
    if not stripped:
        return ""
    first, separator, rest = stripped.partition("\n")
    heading = first.strip()
    if not heading or not separator:
        return stripped
    normalized_title = title.strip()
    kind = _heading(heading)
    name_matches = bool(normalized_title) and heading == normalized_title
    heading_matches = kind is not None and kind[0] == "chapter" and not normalized_title
    if not (name_matches or heading_matches):
        return stripped
    return rest.lstrip("\n") if separator else ""


def _paragraph_spans(text: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    pos = 0
    for match in re.finditer(r"\n[ \t]*\n", text):
        _append_trimmed(text, pos, match.start(), spans)
        pos = match.end()
    _append_trimmed(text, pos, len(text), spans)
    return spans


def _append_trimmed(text: str, start: int, end: int, spans: list[tuple[int, int]]) -> None:
    while start < end and text[start].isspace():
        start += 1
    while end > start and text[end - 1].isspace():
        end -= 1
    if start < end:
        spans.append((start, end))


def _append_sentence(text: str, start: int, end: int, spans: list[tuple[int, int]]) -> None:
    start, end = _trim(text, start, end)
    if start >= end:
        return
    while end - start > _MAX_SENTENCE_CHARS:
        floor = start + _MAX_SENTENCE_CHARS // 2
        ceiling = start + _MAX_SENTENCE_CHARS
        cut = -1
        for mark in _SENTENCE_COMMAS:
            found = text.rfind(mark, floor, ceiling)
            if found > cut:
                cut = found
        if cut < floor:
            cut = ceiling
        else:
            cut += 1
        left, right = _trim(text, start, cut)
        if left < right:
            spans.append((left, right))
        start = cut
        while start < end and text[start].isspace():
            start += 1
    start, end = _trim(text, start, end)
    if start < end:
        spans.append((start, end))


def split_sentences(
    text: str,
    *,
    chapter_index: int = -1,
    index_offset: int = 0,
    start_offset: int = 0,
) -> list[SourceSentence]:
    """把文本切成编号句子。

    默认用于章/段局部文本：index 从 1 起、start/end 相对传入 text。
    构建 SourceBook 时传 chapter_index / index_offset / start_offset，得到全书编号。
    """
    spans: list[tuple[int, int]] = []
    start = 0
    index = 0
    while index < len(text):
        if text[index] not in _SENTENCE_END:
            index += 1
            continue
        end = index + 1
        while end < len(text):
            if text[end] in _SENTENCE_CLOSERS:
                end += 1
                continue
            closer = _PAREN_CLOSERS.get(text[end])
            if closer is not None:
                stop = text.find(closer, end + 1, min(len(text), end + 24))
                if stop != -1:
                    end = stop + 1
                    continue
            break
        _append_sentence(text, start, end, spans)
        start = end
        index = end
    _append_sentence(text, start, len(text), spans)
    return [
        SourceSentence(
            index=index_offset + offset + 1,
            chapter_index=chapter_index,
            start=start_offset + left,
            end=start_offset + right,
            text=text[left:right],
        )
        for offset, (left, right) in enumerate(spans)
    ]


def _pack_partitions(
    sentences: Sequence[SourceSentence],
    *,
    chapter_index: int,
    partition_chars: int,
    index_offset: int,
    tokens_per_char: float,
) -> tuple[SourcePartition, ...]:
    if not sentences:
        return ()
    budget = max(1, int(partition_chars))
    groups: list[list[SourceSentence]] = []
    current: list[SourceSentence] = []
    current_chars = 0
    for sentence in sentences:
        width = max(0, sentence.end - sentence.start)
        if current and current_chars + width > budget:
            groups.append(current)
            current = []
            current_chars = 0
        current.append(sentence)
        current_chars += width
    if current:
        groups.append(current)

    partitions: list[SourcePartition] = []
    for group in groups:
        chars = sum(max(0, item.end - item.start) for item in group)
        partitions.append(
            SourcePartition(
                index=index_offset + len(partitions),
                chapter_index=chapter_index,
                sentence_start=group[0].index,
                sentence_end=group[-1].index,
                start=group[0].start,
                end=group[-1].end,
                chars=chars,
                est_tokens=int(chars * tokens_per_char + 0.999999),
            )
        )
    return tuple(partitions)


def _trim(text: str, start: int, end: int) -> tuple[int, int]:
    while start < end and text[start].isspace():
        start += 1
    while end > start and text[end - 1].isspace():
        end -= 1
    return start, end


def _split_oversized(text: str, start: int, end: int, limit: int) -> list[tuple[int, int]]:
    pieces: list[tuple[int, int]] = []
    while end - start > limit:
        cut = start + limit
        floor = start + max(1, limit // 2)
        best = -1
        for mark in _SENTENCE_END:
            found = text.rfind(mark, floor, cut)
            if found > best:
                best = found
        if best >= floor:
            cut = best + 1
        pieces.append((start, cut))
        start = cut
        while start < end and text[start].isspace():
            start += 1
    if start < end:
        pieces.append((start, end))
    return pieces


def split_segments(text: str, *, max_chars: int = 12000, index_offset: int = 0) -> tuple[SourceSegment, ...]:
    """按段落边界切段；单段超限时退到句末，再退到硬切。"""
    limit = max(200, int(max_chars))
    if len(text) <= limit:
        return (SourceSegment(index=index_offset, start=0, end=len(text), text=text),)

    pieces: list[tuple[int, int]] = []
    for start, end in _paragraph_spans(text):
        if end - start > limit:
            pieces.extend(_split_oversized(text, start, end, limit))
        else:
            pieces.append((start, end))

    segments: list[SourceSegment] = []
    current_start: int | None = None
    current_end = 0
    for start, end in pieces:
        if current_start is None:
            current_start, current_end = start, end
        elif end - current_start <= limit:
            current_end = end
        else:
            segments.append(
                SourceSegment(
                    index=index_offset + len(segments),
                    start=current_start,
                    end=current_end,
                    text=text[current_start:current_end],
                )
            )
            current_start, current_end = start, end
    if current_start is not None:
        segments.append(
            SourceSegment(
                index=index_offset + len(segments),
                start=current_start,
                end=current_end,
                text=text[current_start:current_end],
            )
        )
    if not segments:
        segments = [SourceSegment(index=index_offset, start=0, end=len(text), text=text)]
    return tuple(segments)


def _fallback_chapters(text: str, *, max_chars: int) -> list[str]:
    """没有章节标题时按空行/长度切；只有一段就整本一章。"""
    paragraphs = _paragraph_spans(text)
    if not paragraphs:
        return []
    if len(paragraphs) == 1 or len(text) <= max_chars:
        return [text]
    chapters: list[str] = []
    chunk_start = paragraphs[0][0]
    chunk_end = paragraphs[0][1]
    for start, end in paragraphs[1:]:
        if end - chunk_start > max_chars:
            chapters.append(text[chunk_start:chunk_end])
            chunk_start, chunk_end = start, end
        else:
            chunk_end = end
    if chunk_end > chunk_start:
        chapters.append(text[chunk_start:chunk_end])
    return chapters


def _assemble(
    manuscripts: list[_ChapterManuscript],
    *,
    title: str,
    path: Path | None,
    warnings: list[StoryWarning],
    max_chapter_chars: int,
    partition_chars: int = 98461,
    tokens_per_char: float = 0.65,
    author: str | None = None,
) -> SourceBook:
    """把卷/章稿件组装成带 offset 的 SourceBook。"""
    volume_groups: list[tuple[str, list[_ChapterManuscript]]] = []
    for manuscript in manuscripts:
        if not volume_groups or volume_groups[-1][0] != manuscript.volume_title:
            volume_groups.append((manuscript.volume_title or title, []))
        volume_groups[-1][1].append(manuscript)

    chapters: list[SourceChapter] = []
    volumes: list[SourceVolume] = []
    global_index = 0
    for volume_index, (volume_title, group) in enumerate(volume_groups):
        volume_chapters: list[SourceChapter] = []
        for number, manuscript in enumerate(group, 1):
            segments = split_segments(manuscript.text, max_chars=max_chapter_chars)
            if len(segments) > 1:
                warnings.append(
                    StoryWarning(
                        code="source.long_chapter",
                        message="章节超长，已按段落切段",
                        context={"chapter_index": global_index, "segments": len(segments)},
                    )
                )
            chapter = SourceChapter(
                index=global_index,
                number=number,
                title=manuscript.title,
                text=manuscript.text,
                start=0,
                end=0,
                segments=segments,
            )
            chapters.append(chapter)
            volume_chapters.append(chapter)
            global_index += 1
        if volume_chapters:
            volumes.append(SourceVolume(index=volume_index, title=volume_title, chapters=tuple(volume_chapters)))

    book_text = "\n\n".join(ch.text for ch in chapters)
    offsets: list[int] = []
    cursor = 0
    for chapter in chapters:
        offsets.append(cursor)
        cursor += len(chapter.text) + 2

    rebuilt_volumes: list[SourceVolume] = []
    for volume in volumes:
        rebuilt_chapters: list[SourceChapter] = []
        for chapter in volume.chapters:
            start = offsets[chapter.index]
            rebuilt_chapters.append(
                SourceChapter(
                    index=chapter.index,
                    number=chapter.number,
                    title=chapter.title,
                    text=chapter.text,
                    start=start,
                    end=start + len(chapter.text),
                    segments=chapter.segments,
                )
            )
        rebuilt_volumes.append(
            SourceVolume(index=volume.index, title=volume.title, chapters=tuple(rebuilt_chapters))
        )

    final_volumes: list[SourceVolume] = []
    all_sentences: list[SourceSentence] = []
    all_partitions: list[SourcePartition] = []
    sentence_cursor = 0
    partition_cursor = 0
    for volume in rebuilt_volumes:
        final_chapters: list[SourceChapter] = []
        for chapter in volume.chapters:
            sentences = tuple(
                split_sentences(
                    chapter.text,
                    chapter_index=chapter.index,
                    index_offset=sentence_cursor,
                    start_offset=chapter.start,
                )
            )
            partitions = _pack_partitions(
                sentences,
                chapter_index=chapter.index,
                partition_chars=partition_chars,
                index_offset=partition_cursor,
                tokens_per_char=tokens_per_char,
            )
            sentence_cursor += len(sentences)
            partition_cursor += len(partitions)
            all_sentences.extend(sentences)
            all_partitions.extend(partitions)
            final_chapters.append(
                SourceChapter(
                    index=chapter.index,
                    number=chapter.number,
                    title=chapter.title,
                    text=chapter.text,
                    start=chapter.start,
                    end=chapter.end,
                    segments=chapter.segments,
                    sentences=sentences,
                    partitions=partitions,
                )
            )
        final_volumes.append(
            SourceVolume(index=volume.index, title=volume.title, chapters=tuple(final_chapters))
        )

    return SourceBook(
        path=path,
        title=title,
        author=author,
        text=book_text,
        volumes=tuple(final_volumes),
        warnings=tuple(warnings),
        sentences=tuple(all_sentences),
        partitions=tuple(all_partitions),
    )


def parse_text(
    text: str,
    *,
    title: str,
    path: Path | None = None,
    max_chapter_chars: int = 12000,
    partition_chars: int = 98461,
    tokens_per_char: float = 0.65,
    author: str | None = None,
) -> SourceBook:
    """识别卷/章；识别不到时回退切章并记 Warning。"""
    warnings: list[StoryWarning] = []
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.splitlines(keepends=True)
    line_starts: list[int] = []
    pos = 0
    for line in lines:
        line_starts.append(pos)
        pos += len(line)

    manuscripts: list[_ChapterManuscript] = []
    volume_title = title
    chapter_title: str | None = None
    chapter_start = 0
    saw_volume = False
    saw_chapter = False

    def close_chapter(end: int) -> None:
        nonlocal chapter_title, chapter_start
        if chapter_title is None:
            return
        start, stop = chapter_start, end
        while start < stop and normalized[start].isspace():
            start += 1
        while stop > start and normalized[stop - 1].isspace():
            stop -= 1
        if start < stop:
            manuscripts.append(_ChapterManuscript(volume_title, chapter_title, normalized[start:stop]))

    for line, line_start in zip(lines, line_starts):
        kind = _heading(line)
        if kind is None:
            continue
        label, heading = kind
        if label == "volume":
            close_chapter(line_start)
            chapter_title = None
            volume_title = heading
            saw_volume = True
            continue
        close_chapter(line_start)
        chapter_title = heading
        chapter_start = line_start + len(line)
        saw_chapter = True
    close_chapter(len(normalized))

    if not saw_chapter:
        fallback = _fallback_chapters(normalized, max_chars=max(200, max_chapter_chars))
        if fallback:
            manuscripts = [
                _ChapterManuscript(title, f"第{i}节" if len(fallback) > 1 else title, body)
                for i, body in enumerate(fallback, 1)
            ]
            warnings.append(
                StoryWarning(
                    code="source.no_chapter_headings",
                    message="未识别到章节标题，已按空行/长度切章",
                    context={"chapters": len(fallback)},
                )
            )
    if not manuscripts:
        trimmed = normalized.strip()
        if trimmed:
            manuscripts = [_ChapterManuscript(title, title, trimmed)]
            warnings.append(
                StoryWarning(code="source.empty_structure", message="原文没有可识别结构，按单章处理")
            )
        else:
            warnings.append(StoryWarning(code="source.empty", message="原文为空"))

    if saw_volume and not saw_chapter:
        warnings.append(
            StoryWarning(
                code="source.volume_without_chapter",
                message="只识别到卷/部标题，正文按卷内单章处理",
            )
        )

    return _assemble(
        manuscripts,
        title=title,
        path=path,
        warnings=warnings,
        max_chapter_chars=max_chapter_chars,
        partition_chars=partition_chars,
        tokens_per_char=tokens_per_char,
        author=author,
    )


def build_from_volumes(
    volumes: Sequence[tuple[str, Sequence[tuple[str, str]]]],
    *,
    title: str,
    path: Path | None = None,
    author: str | None = None,
    max_chapter_chars: int = 12000,
    partition_chars: int = 98461,
    tokens_per_char: float = 0.65,
) -> SourceBook:
    """从已有的 (卷名, [(章名, 正文)]) 构造；EPUB 解析走这里。"""
    warnings: list[StoryWarning] = []
    manuscripts: list[_ChapterManuscript] = []
    for volume_title, chapters in volumes:
        for chapter_title, text in chapters:
            body = _strip_leading_chapter_heading(text, chapter_title).strip()
            if body:
                manuscripts.append(_ChapterManuscript(volume_title or title, chapter_title or title, body))
    if not manuscripts:
        warnings.append(StoryWarning(code="source.empty", message="没有解析出正文"))
    return _assemble(
        manuscripts,
        title=title,
        path=path,
        warnings=warnings,
        max_chapter_chars=max_chapter_chars,
        partition_chars=partition_chars,
        tokens_per_char=tokens_per_char,
        author=author,
    )
