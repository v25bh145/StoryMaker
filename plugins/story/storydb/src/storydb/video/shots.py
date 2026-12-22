"""P2/P3：切镜与关键帧。"""
from __future__ import annotations

import logging
from pathlib import Path

from .models import Probe, Shot

logger = logging.getLogger("storydb.video")

_MIN_SHOT_MS = 320
_KEYFRAME_MAX_WIDTH = 1080


def detect_shots(path: str | Path, probe: Probe) -> list[Shot]:
    from scenedetect import AdaptiveDetector, SceneManager, open_video

    video = open_video(str(path))
    manager = SceneManager()
    manager.add_detector(
        AdaptiveDetector(
            adaptive_threshold=3.0,
            min_scene_len=max(1, int(round(probe.fps * 0.35))),
        )
    )
    manager.detect_scenes(video, show_progress=False)
    scene_list = manager.get_scene_list()
    shots: list[Shot] = []
    for start, end in scene_list:
        start_ms = int(round(start.get_seconds() * 1000))
        end_ms = int(round(end.get_seconds() * 1000))
        if end_ms > start_ms:
            shots.append(Shot(index=len(shots), start_ms=start_ms, end_ms=end_ms))
    if not shots:
        shots.append(Shot(index=0, start_ms=0, end_ms=int(probe.duration_sec * 1000)))
    shots = _merge_short(shots, _MIN_SHOT_MS)
    return [Shot(index=i, start_ms=s.start_ms, end_ms=s.end_ms) for i, s in enumerate(shots)]


def _merge_short(shots: list[Shot], min_ms: int) -> list[Shot]:
    merged: list[Shot] = []
    for shot in shots:
        if merged and shot.duration_ms < min_ms:
            previous = merged[-1]
            merged[-1] = Shot(index=previous.index, start_ms=previous.start_ms, end_ms=shot.end_ms)
        else:
            merged.append(shot)
    if len(merged) > 1 and merged[0].duration_ms < min_ms:
        first, second = merged[0], merged[1]
        merged[0] = Shot(index=0, start_ms=first.start_ms, end_ms=second.end_ms)
        merged.pop(1)
    return merged


def extract_keyframes(
    path: str | Path,
    shots: list[Shot],
    out_dir: str | Path,
) -> list[Shot]:
    """在每镜 30% 处取代表帧，返回带 keyframe 路径的 Shot。"""
    import cv2

    directory = Path(out_dir)
    directory.mkdir(parents=True, exist_ok=True)
    capture = cv2.VideoCapture(str(path))
    result: list[Shot] = []
    try:
        for shot in shots:
            moment = shot.start_ms + max(1, min(1200, int(shot.duration_ms * 0.3)))
            capture.set(cv2.CAP_PROP_POS_MSEC, moment)
            ok, frame = capture.read()
            if not ok:
                capture.set(cv2.CAP_PROP_POS_MSEC, shot.start_ms)
                ok, frame = capture.read()
            keyframe = None
            if ok:
                height, width = frame.shape[:2]
                if width > _KEYFRAME_MAX_WIDTH:
                    scale = _KEYFRAME_MAX_WIDTH / width
                    frame = cv2.resize(frame, (int(width * scale), int(height * scale)))
                target = directory / f"shot-{shot.index + 1:04d}.jpg"
                cv2.imwrite(str(target), frame, [cv2.IMWRITE_JPEG_QUALITY, 88])
                keyframe = str(target)
            result.append(Shot(index=shot.index, start_ms=shot.start_ms, end_ms=shot.end_ms, keyframe=keyframe))
    finally:
        capture.release()
    return result


def frame_signature(keyframe: str | None) -> tuple[float, ...]:
    """4×4 网格平均 RGB，用于边界代价。"""
    if not keyframe:
        return ()
    import cv2

    image = cv2.imread(keyframe, cv2.IMREAD_REDUCED_COLOR_8)
    if image is None or min(image.shape[:2]) < 4:
        return ()
    image = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
    height, width = image.shape[:2]
    cells = []
    for row in range(4):
        for col in range(4):
            block = image[
                row * height // 4:(row + 1) * height // 4,
                col * width // 4:(col + 1) * width // 4,
            ]
            cells.append(tuple(float(v) / 255.0 for v in block.mean(axis=(0, 1))))
    return tuple(value for cell in cells for value in cell)
