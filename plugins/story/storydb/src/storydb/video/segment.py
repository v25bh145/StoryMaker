"""P5/P6：DP 粗切 + LLM 判合并（场、拍同构）。"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping, Sequence

from ..errors import LLMError
from ..extract.runner import TaskRunner, is_batch_error, parallel_map
from ..serve import observe

logger = logging.getLogger("storydb.video")


@dataclass(frozen=True)
class Boundary:
    strength: float
    location_change: bool = False
    cast_change: bool = False
    time_change: bool = False
    silence: bool = False


@dataclass(frozen=True)
class Span:
    start: int
    end: int


def dp_cut(
    n: int,
    boundaries: Sequence[Boundary],
    *,
    threshold: float = 0.42,
    penalty: float = 0.34,
    merge_weight: float = 1.0,
) -> list[Span]:
    """在 n 个单元之间选切点。

    目标是「该切的地方切、该并的地方并」：跨过一条强边界合并要付
    ``strength * merge_weight``，每多切一段付固定 ``penalty``。
    因此边界强度超过 ``penalty / merge_weight`` 才值得切；`threshold`
    只作为额外的强边界加成（强度 ≥ threshold 时合并代价再放大 1.5 倍）。
    """
    if n <= 0:
        return []
    if n == 1:
        return [Span(0, 0)]
    spans = []
    start = 0
    for index, boundary in enumerate(boundaries):
        weight = 1.5 if boundary.strength >= threshold else 1.0
        if boundary.strength * weight * merge_weight > penalty:
            spans.append(Span(start, index))
            start = index + 1
    spans.append(Span(start, n - 1))
    return spans


def boundary_strength(
    *,
    location_changed: bool,
    cast_jaccard: float,
    time_changed: bool,
    visual_distance: float,
    silence_ms: int,
) -> Boundary:
    strength = 0.0
    if location_changed:
        strength += 0.34
    strength += 0.26 * (1.0 - cast_jaccard)
    if time_changed:
        strength += 0.14
    strength += 0.16 * min(1.0, visual_distance)
    if silence_ms >= 1500:
        strength += 0.10
    return Boundary(
        strength=min(1.0, strength),
        location_change=location_changed,
        cast_change=cast_jaccard < 0.5,
        time_change=time_changed,
        silence=silence_ms >= 1500,
    )


def merge_ranges(spans: Sequence[Span], merges: Iterable[tuple[int, int]]) -> list[Span]:
    if not spans:
        return []
    merged: list[Span] = []
    index = 0
    ranges = sorted((max(0, a), min(len(spans) - 1, b)) for a, b in merges if b > a)
    lookup: dict[int, int] = {}
    for a, b in ranges:
        for i in range(a, b + 1):
            lookup[i] = max(lookup.get(i, i), b)
    while index < len(spans):
        end_index = lookup.get(index, index)
        merged.append(Span(spans[index].start, spans[end_index].end))
        index = end_index + 1
    return merged


def llm_merge(
    runner: TaskRunner,
    descriptions: Sequence[str],
    *,
    kind: str,
    label: str,
    batch: int = 40,
) -> list[tuple[int, int]]:
    """让文本模型判断相邻片段是否该合并，返回 (start,end) 区间。"""
    batch = max(2, min(batch, 16))

    def merge_batch(start: int, end: int) -> list[tuple[int, int]]:
        if end - start < 2:
            return []

        def validate(data: dict[str, Any]) -> None:
            previous_end = start - 1
            for left, right in sorted(data["merges"]):
                if not start <= left < right < end or left <= previous_end:
                    raise ValueError(f"合并区间只能使用当前批次序号 {start}–{end - 1}，区间不能重叠")
                previous_end = right

        try:
            result = runner.run(
                f"video.{kind}_merge",
                {"items": [{"index": index, "text": descriptions[index][:600]} for index in range(start, end)]},
                scope=f"{kind}={start}-{end - 1}",
                max_tokens=2000,
                retry_truncated=end - start <= 2,
                validate=validate,
            )
            return [tuple(pair) for pair in result["merges"]]
        except LLMError as exc:
            if is_batch_error(exc) and end - start > 2:
                middle = (start + end) // 2
                return merge_batch(start, middle) + merge_batch(middle, end)
            observe.emit_warning("video.segment_merge", f"保留该批{label}的本地切分：{exc}", start=start, end=end - 1)
            return []

    chunks = parallel_map(
        lambda start: merge_batch(start, min(start + batch, len(descriptions))),
        range(0, len(descriptions), batch), workers=runner.options.max_workers,
    )
    return [pair for chunk in chunks for pair in chunk]


def describe_shot(evidence: Mapping[str, Any], dialogue: str, start: float, end: float) -> str:
    location = evidence.get("location_name") or "未知地点"
    cast = "、".join(
        str(item.get("name"))
        for item in evidence.get("characters") or []
        if isinstance(item, Mapping) and item.get("name")
    ) or "无人"
    description = evidence.get("description") or ""
    text = dialogue or "（无台词）"
    return (
        f"{start:.1f}-{end:.1f}s；地点 {location}；人物 {cast}；"
        f"景别 {evidence.get('shot_size') or '未知'}；画面 {description}；台词 {text[:60]}"
    )
