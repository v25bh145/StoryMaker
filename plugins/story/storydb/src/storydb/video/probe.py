"""P0：探测视频元信息。优先 ffprobe，缺失时用 OpenCV 兜底。"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

from ..errors import StoryDBError
from .models import Probe

_FFPROBE_CANDIDATES = (
    "ffprobe",
    "/opt/homebrew/bin/ffprobe",
    "/usr/local/bin/ffprobe",
    "/usr/bin/ffprobe",
)


class ProbeError(StoryDBError):
    pass


def find_ffprobe() -> str | None:
    for candidate in _FFPROBE_CANDIDATES:
        found = shutil.which(candidate) if "/" not in candidate else (
            candidate if Path(candidate).is_file() else None
        )
        if found:
            return found
    return None


def probe_video(path: str | Path) -> Probe:
    video = Path(path)
    if not video.is_file():
        raise ProbeError("视频文件不存在", details={"path": str(video)})
    ffprobe = find_ffprobe()
    if ffprobe:
        try:
            return _probe_ffprobe(video, ffprobe)
        except ProbeError:
            return _probe_cv2(video)
    return _probe_cv2(video)


def _probe_ffprobe(video: Path, ffprobe: str) -> Probe:
    command = [
        ffprobe, "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(video),
    ]
    try:
        completed = subprocess.run(command, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ProbeError("ffprobe 执行失败", details={"error": str(exc)}) from exc
    if completed.returncode != 0:
        raise ProbeError(
            "ffprobe 读取失败",
            details={"stderr": completed.stderr[-500:], "path": str(video)},
        )
    payload = json.loads(completed.stdout or "{}")
    streams = payload.get("streams") or []
    video_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
    if video_stream is None:
        raise ProbeError("没有视频流", details={"path": str(video)})
    duration = _float(payload.get("format", {}).get("duration"))
    if not duration:
        duration = _float(video_stream.get("duration"))
    fps = _fraction(video_stream.get("avg_frame_rate")) or _fraction(video_stream.get("r_frame_rate"))
    rotation = 0
    for side in video_stream.get("side_data_list") or []:
        if "rotation" in side:
            rotation = int(_float(side.get("rotation")))
    if not rotation:
        rotation = int(_float((video_stream.get("tags") or {}).get("rotate")))
    subtitles = tuple(
        (stream.get("tags") or {}).get("language", "")
        for stream in streams
        if stream.get("codec_type") == "subtitle"
    )
    return Probe(
        path=video,
        duration_sec=round(duration, 3),
        fps=round(fps, 3) if fps else 25.0,
        width=int(video_stream.get("width") or 0),
        height=int(video_stream.get("height") or 0),
        has_audio=any(s.get("codec_type") == "audio" for s in streams),
        subtitle_streams=subtitles,
        rotation=rotation,
        container=payload.get("format", {}).get("format_name", ""),
    )


def _probe_cv2(video: Path) -> Probe:
    import cv2

    capture = cv2.VideoCapture(str(video))
    if not capture.isOpened():
        raise ProbeError("OpenCV 打不开视频", details={"path": str(video)})
    fps = capture.get(cv2.CAP_PROP_FPS) or 25.0
    frames = capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
    capture.release()
    duration = frames / fps if fps else 0.0
    return Probe(
        path=video,
        duration_sec=round(duration, 3),
        fps=round(fps, 3),
        width=width,
        height=height,
        has_audio=False,
    )


def _float(value: object) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0.0


def _fraction(value: object) -> float:
    if not value or not isinstance(value, str):
        return 0.0
    if "/" in value:
        left, _, right = value.partition("/")
        try:
            numerator, denominator = float(left), float(right)
        except ValueError:
            return 0.0
        return numerator / denominator if denominator else 0.0
    try:
        return float(value)
    except ValueError:
        return 0.0
