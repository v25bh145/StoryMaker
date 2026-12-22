"""P7/P8/P9a：场的语义属性、拍表、实体/别名/关系、集卡。

提示词在 ``prompts/tasks/video_*``；这里只负责分批、组装 payload 与兜底字段。
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any, Mapping, Sequence

from pathlib import Path

from ..errors import LLMError
from ..extract.compact import expand_video
from ..extract.runner import TaskRunner, is_batch_error, parallel_map
from ..serve import observe
from ..llm.base import Attachment
from .dialogue import cues_in_range
from .models import Cue, Shot, ShotEvidence
from .vlm import evidence_from_json

logger = logging.getLogger("storydb.video")


def scene_attributes(
    runner: TaskRunner, scenes: Sequence[Mapping[str, Any]], *, batch: int = 20
) -> list[dict[str, Any]]:
    return _attributes(runner, "scenes", scenes, batch=batch, max_tokens=4000)


def beat_attributes(
    runner: TaskRunner, beats: Sequence[Mapping[str, Any]], *, batch: int = 20
) -> list[dict[str, Any]]:
    return _attributes(runner, "beats", beats, batch=batch, max_tokens=6000)


def _attributes(
    runner: TaskRunner, key: str, items: Sequence[Mapping[str, Any]], *, batch: int, max_tokens: int,
) -> list[dict[str, Any]]:
    task = f"video.{'scene' if key == 'scenes' else 'beat'}_attributes"
    batch = max(1, batch)

    def call(offset: int, end: int, *, split: bool = False) -> list[dict[str, Any]]:
        scope = f"batch={offset // batch}"
        if split:
            scope += f" window={offset}-{end - 1}"
        try:
            data = runner.run(
                task, {key: list(items[offset:end])}, scope=scope, max_tokens=max_tokens,
                retry_truncated=end - offset <= 1, continue_truncated=end - offset <= 1,
            )
        except LLMError as exc:
            if is_batch_error(exc) and end - offset > 1:
                middle = (offset + end) // 2
                return call(offset, middle, split=True) + call(middle, end, split=True)
            observe.emit_warning("video.attributes", f"使用本地摘要补齐视频属性：{exc}", task=task, scope=scope)
            return []
        valid_indexes = {item.get("index", offset + pos) for pos, item in enumerate(items[offset:end])}
        result = []
        for position, item in enumerate(data[key]):
            index = item.get("index", offset + position)
            if index in valid_indexes:
                result.append({**item, "index": index})
        return result

    batches = parallel_map(
        lambda start: call(start, min(start + batch, len(items))),
        range(0, len(items), batch), workers=runner.options.max_workers,
    )
    return [item for chunk in batches for item in chunk]


def entities(runner: TaskRunner, payload: Mapping[str, Any]) -> dict[str, Any]:
    """一次实体图抽取；payload 由 video.pipeline._entity_stage 组装。"""
    return runner.run(
        "video.entities",
        {"material": dict(payload)},
        max_tokens=8000,
        normalize=expand_video if runner.options.compact_import else None,
        continue_truncated=len(payload.get("beats", [])) <= 1,
        retry_truncated=False,
    )


def episode_card(runner: TaskRunner, beats: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    return runner.run(
        "video.episode_card",
        {"beats": list(beats)},
        max_tokens=1200,
    )


def _join(values: Sequence[str]) -> str:
    seen: list[str] = []
    for value in values:
        text = str(value or "").strip()
        if text and text not in seen:
            seen.append(text)
    return "；".join(seen)


CHARACTER_FIELDS = ("容貌", "体型", "衣着", "姿态", "动作")
LOCATION_FIELDS = (
    "颜色", "形状", "大小", "透明度", "气味", "粗糙程度",
    "轻重", "软硬", "声音", "温度", "材质", "光泽",
)
CHARACTER_EMOTION_FIELDS = ("神态", "心理")
LOCATION_EMOTION_FIELDS = ("氛围",)
_AXIS_ALIASES = {"粗糙": "粗糙程度"}


def axis_key(key: str) -> str:
    text = str(key or "").strip()
    return _AXIS_ALIASES.get(text, text)


def axis_values(value: Any) -> dict[str, str]:
    """把 axis 对象或 ``a：x｜b：y`` 自由文本解析成 {轴: 值}，值可为空串。"""
    if isinstance(value, Mapping):
        return {axis_key(str(key)): str(item or "").strip() for key, item in value.items()}
    text = str(value or "").strip()
    if not text:
        return {}
    values: dict[str, str] = {}
    for part in re.split(r"[｜|；;\n]+", text):
        part = part.strip()
        if not part:
            continue
        if "：" in part:
            key, item = part.split("：", 1)
        elif ":" in part:
            key, item = part.split(":", 1)
        else:
            continue
        values[axis_key(key)] = item.strip()
    return values


def _format_axes(fields: Sequence[str], values: Mapping[str, str]) -> str:
    # 保留全部轴标签；看不清的轴写空串，便于严格校验与后续补全。
    return "｜".join(f"{field}：{values.get(field, '')}" for field in fields)


def format_character(appearance: Any, emotion: Any) -> tuple[str, str]:
    values = axis_values(appearance)
    if isinstance(emotion, Mapping):
        emotion_values = {str(key): str(value or "").strip() for key, value in emotion.items()}
    else:
        emotion_values = {"神态": str(emotion or "").strip(), "心理": ""}
    emotion_text = _format_axes(CHARACTER_EMOTION_FIELDS, emotion_values)
    return _format_axes(CHARACTER_FIELDS, values), emotion_text


def format_location(appearance: Any, emotion: Any = "") -> tuple[str, str]:
    values = axis_values(appearance)
    if isinstance(emotion, Mapping):
        emotion_values = {str(key): str(value or "").strip() for key, value in emotion.items()}
    else:
        emotion_values = {"氛围": str(emotion or "").strip()}
    emotion_text = _format_axes(LOCATION_EMOTION_FIELDS, emotion_values)
    return _format_axes(LOCATION_FIELDS, values), emotion_text


def shot_evidence(
    runner: TaskRunner,
    keyframe: str | Path,
    *,
    duration_ms: int,
    dialogue: str,
):
    """单镜视觉证据：图片走 Attachment，文本字段走 payload。"""
    path = Path(keyframe)
    payload = {"duration_ms": int(duration_ms), "dialogue": dialogue or "（无）"}
    data = runner.run(
        "video.shot_evidence",
        payload,
        scope=f"shot={path.name}",
        max_tokens=2000,
        images=[Attachment("image/jpeg", path.read_bytes(), path.name)],
        compact_payload=lambda: {**payload, "dialogue": payload["dialogue"][:500]},
    )
    return evidence_from_json(data)


_SHOT_COLUMNS = (
    "id", "description", "shot_size", "camera_angle", "camera_pos", "camera_mov",
    "camera_zoom", "effect", "location", "characters",
)


def _expand_shot_rows(data: Any) -> Any:
    if not isinstance(data, dict) or not isinstance(data.get("shots"), list):
        return data
    shots = []
    for row in data["shots"]:
        if isinstance(row, list):
            if len(row) == 5 and isinstance(row[4], list):
                shot_id, description, camera, location, cast = row
                params, *extra = str(camera or "").split("|")
                size, angle, motion = params[:2], params[2:3], params[3:4]
                position, zoom, effect = (extra + [None] * 3)[:3]
                row = [shot_id, description, size, angle, position, motion, zoom, effect,
                       location.split("|") if isinstance(location, str) else location,
                       [person.split("|") if isinstance(person, str) else person for person in cast]]
            row = {key: value for key, value in zip(_SHOT_COLUMNS, row) if value is not None}
            if isinstance(row.get("location"), list):
                row["location"] = dict(zip(("name", "int_ext", "time_of_day", "appearance"), row["location"]))
            if isinstance(row.get("characters"), list):
                row["characters"] = [
                    dict(zip(("name", "appearance", "emotion"), item)) if isinstance(item, list) else item
                    for item in row["characters"]
                ]
        if not isinstance(row, dict) or not isinstance(row.get("description"), str):
            continue
        row = dict(row)
        index = row.get("id")
        if isinstance(index, str) and re.fullmatch(r"[0-9]{1,9}", index):
            row["id"] = int(index)
        if type(row.get("id")) is not int:
            continue
        if isinstance(row.get("location"), str):
            row["location"] = {"name": row["location"]}
        elif row.get("location") is None:
            row.pop("location", None)
        if not isinstance(row.get("characters"), list):
            continue
        shots.append(row)
    return {**data, "shots": shots}


def _complete_shot_rows(text: str) -> dict | None:
    start = re.match(r'\s*(?:```(?:json)?\s*)?\{\s*"shots"\s*:\s*\[', text)
    if start is None:
        return None
    decoder = json.JSONDecoder()
    rows = []
    end = start.end()
    # Only positional shot rows begin with an integer ID and a description.
    # Resynchronize after an invalid row without losing later complete rows.
    for match in re.finditer(r'\[\s*"?[0-9]{1,9}"?\s*,\s*"', text[start.end():]):
        offset = start.end() + match.start()
        if offset < end:
            continue
        try:
            row, end = decoder.raw_decode(text, offset)
        except ValueError:
            continue
        rows.append(row)
    return {"shots": rows} if rows else None


def shot_batch_evidence(
    runner: TaskRunner, shots: Sequence[Shot], cues: Sequence[Cue],
) -> dict[int, ShotEvidence]:
    """Keep chronological shot IDs attached to tiles, dialogue and returned records."""
    import cv2
    import numpy as np

    frames = [cv2.imread(shot.keyframe or "", cv2.IMREAD_REDUCED_COLOR_2) for shot in shots]
    if any(frame is None for frame in frames):
        raise ValueError("无法读取镜头关键帧")
    columns = min(4, len(shots))
    tile_width = 192 if all(frame.shape[0] >= frame.shape[1] * 1.5 for frame in frames) else 320
    tile_height = min(320, 24 + max(round(tile_width * f.shape[0] / f.shape[1]) for f in frames))
    rows = (len(shots) + columns - 1) // columns
    sheet = np.zeros((rows * tile_height, columns * tile_width, 3), dtype=np.uint8)
    metadata = []
    for pos, (shot, frame) in enumerate(zip(shots, frames)):
        height, width = frame.shape[:2]
        scale = min(tile_width / width, (tile_height - 24) / height)
        thumb = cv2.resize(
            frame, (max(1, round(width * scale)), max(1, round(height * scale))),
            interpolation=cv2.INTER_AREA,
        )
        y = pos // columns * tile_height
        x = pos % columns * tile_width
        sheet[y + 24:y + 24 + thumb.shape[0], x:x + thumb.shape[1]] = thumb
        cv2.putText(sheet, str(shot.index), (x + 4, y + 19), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 1)
        metadata.append({"id": shot.index, "duration_ms": shot.duration_ms,
                         "dialogue": " / ".join(c.text for c in cues_in_range(cues, shot.start_ms, shot.end_ms))})
    ok, jpeg = cv2.imencode(".jpg", sheet, [cv2.IMWRITE_JPEG_QUALITY, 85])
    if not ok:
        raise ValueError("无法编码镜头关键帧")
    expected = {shot.index for shot in shots}

    def validate(data):
        ids = [row["id"] for row in data["shots"]]
        if not ids or not set(ids) <= expected or len(ids) != len(set(ids)):
            raise ValueError("每条记录必须对应一个唯一输入 id")

    result = runner.run(
        "video.shot_batch", {"shots": metadata}, images=[Attachment("image/jpeg", jpeg.tobytes())],
        scope=f"shots={shots[0].index}-{shots[-1].index}", max_tokens=6000,
        validate=validate, normalize=_expand_shot_rows, recover_partial=_complete_shot_rows,
        continue_truncated=False,
    )
    return {row["id"]: evidence_from_json(row) for row in result["shots"]}
