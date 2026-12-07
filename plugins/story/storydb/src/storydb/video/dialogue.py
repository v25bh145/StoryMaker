"""P1：台词。外挂字幕 → 内嵌字幕轨 → 硬字幕 OCR（ASR 留接口）。"""
from __future__ import annotations

import logging
import re
import shutil
import subprocess
from collections.abc import Sequence
from difflib import SequenceMatcher
from pathlib import Path

from ..errors import StoryDBError
from .models import Cue, Probe

logger = logging.getLogger("storydb.video")

_SUBTITLE_SUFFIXES = (".srt", ".ass", ".ssa", ".vtt")
_DISCLAIMER = re.compile(r"纯属|演绎|请勿|代入现实|本故事")
_SPEAKER_PREFIX = re.compile(r"^\s*(?:【([^】]{1,8})】|([^：:]{1,8})[：:])\s*")
_FFMPEG_CANDIDATES = (
    "ffmpeg",
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
)

# 竖屏短剧字幕多在画面 55%–85%；再宽一点兜底。
OCR_BAND = (0.45, 0.90)


class DialogueError(StoryDBError):
    pass


def find_ffmpeg() -> str | None:
    for candidate in _FFMPEG_CANDIDATES:
        if "/" in candidate:
            if Path(candidate).is_file():
                return candidate
        else:
            found = shutil.which(candidate)
            if found:
                return found
    try:  # 和 serve 的口径一致：imageio-ffmpeg 自带二进制也算有
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe() or None
    except Exception:
        return None


def find_external_subtitle(video: str | Path) -> Path | None:
    path = Path(video)
    for suffix in _SUBTITLE_SUFFIXES:
        candidate = path.with_suffix(suffix)
        if candidate.is_file():
            return candidate
    for suffix in _SUBTITLE_SUFFIXES:
        candidate = path.with_name(path.stem + suffix)
        if candidate.is_file():
            return candidate
    return None


def parse_subtitle(path: str | Path) -> list[Cue]:
    import pysubs2

    try:
        subtitles = pysubs2.load(str(path))
    except Exception as exc:  # pysubs2 的异常种类不稳定
        raise DialogueError("字幕解析失败", details={"path": str(path), "error": str(exc)}) from exc
    cues: list[Cue] = []
    for line in subtitles:
        text = _clean_text(line.plaintext)
        if not text:
            continue
        start_ms = max(0, int(line.start))
        end_ms = max(start_ms + 200, int(line.end))
        speaker, body = _split_speaker(text)
        cues.append(Cue(start_ms=start_ms, end_ms=end_ms, text=body, speaker=speaker, source="external"))
    return _sort_and_merge(cues)


def extract_embedded_subtitle(video: str | Path, index: int = 0) -> list[Cue]:
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        return []
    command = [
        ffmpeg, "-v", "error", "-i", str(video),
        "-map", str(f"0:s:{index}"), "-f", "srt", "-",
    ]
    try:
        completed = subprocess.run(command, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.SubprocessError):
        return []
    if completed.returncode != 0 or not completed.stdout.strip():
        return []
    import pysubs2

    try:
        subtitles = pysubs2.SSAFile.from_string(completed.stdout, format_="srt")
    except Exception:
        return []
    cues: list[Cue] = []
    for line in subtitles:
        text = _clean_text(line.plaintext)
        if not text:
            continue
        speaker, body = _split_speaker(text)
        cues.append(
            Cue(
                start_ms=max(0, int(line.start)),
                end_ms=max(int(line.start) + 200, int(line.end)),
                text=body,
                speaker=speaker,
                source="embedded",
            )
        )
    return _sort_and_merge(cues)


def ocr_cues(
    video: str | Path,
    probe: Probe,
    *,
    sample_fps: float = 1.0,
) -> list[Cue]:
    """按固定频率抽帧 OCR 画面中下部的字幕，聚成 cue。"""
    import cv2
    from rapidocr_onnxruntime import RapidOCR

    capture = cv2.VideoCapture(str(video))
    if not capture.isOpened():
        raise DialogueError("OpenCV 打不开视频", details={"path": str(video)})
    # Detect on a reduced band. Recognition still reads the original glyphs.
    engine = RapidOCR(det_limit_side_len=480, det_limit_type="max", det_model_path=None)
    step = max(0.2, 1.0 / sample_fps)
    moments = []
    t = 0.0
    while t < probe.duration_sec:
        moments.append(t)
        t += step
    samples: list[tuple[int, str]] = []
    try:
        for moment in moments:
            capture.set(cv2.CAP_PROP_POS_MSEC, moment * 1000)
            ok, frame = capture.read()
            if not ok:
                continue
            height, width = frame.shape[:2]
            y0, y1 = int(height * OCR_BAND[0]), int(height * OCR_BAND[1])
            result, _ = engine(frame[y0:y1, :])
            text = _ocr_text(result, width)
            if text:
                samples.append((int(moment * 1000), text))
    finally:
        capture.release()
    return _group_ocr_samples(samples, step_ms=int(step * 1000))


def _ocr_text(result, width: int) -> str:
    if not result:
        return ""
    items = []
    for box, text, confidence in result:
        try:
            score = float(confidence)
        except (TypeError, ValueError):
            score = 0.0
        cleaned = _clean_text(str(text))
        if score < 0.55 or len(cleaned) < 2:
            continue
        if _DISCLAIMER.search(cleaned):
            continue
        xs = [point[0] for point in box]
        center = (min(xs) + max(xs)) / 2
        if center < width * 0.12 or center > width * 0.88:
            continue
        top = min(point[1] for point in box)
        items.append((top, min(xs), cleaned))
    items.sort()
    return "".join(item[2] for item in items)


def _group_ocr_samples(samples: list[tuple[int, str]], *, step_ms: int) -> list[Cue]:
    groups: list[dict[str, object]] = []
    for moment_ms, text in samples:
        normalized = _normalize(text)
        if groups and _similar(groups[-1]["text"], normalized):
            group = groups[-1]
            group["end_ms"] = moment_ms + step_ms
            if len(text) > len(str(group["display"])):
                group["display"] = text
        else:
            groups.append(
                {
                    "start_ms": moment_ms,
                    "end_ms": moment_ms + step_ms,
                    "text": normalized,
                    "display": text,
                }
            )
    raw: list[Cue] = []
    for group in groups:
        text = str(group["display"])
        speaker, body = _split_speaker(text)
        raw.append(
            Cue(
                start_ms=int(group["start_ms"]),
                end_ms=int(group["end_ms"]),
                text=body,
                speaker=speaker,
                source="ocr",
                confidence=0.6,
            )
        )
    cues: list[Cue] = []
    for index, cue in enumerate(raw):
        start_ms = max(0, cue.start_ms - 300)
        end_ms = cue.end_ms + 300
        if index and start_ms < raw[index - 1].end_ms:
            start_ms = raw[index - 1].end_ms
        if index + 1 < len(raw) and end_ms > raw[index + 1].start_ms:
            end_ms = raw[index + 1].start_ms
        cues.append(
            Cue(
                start_ms=start_ms,
                end_ms=max(start_ms + 200, end_ms),
                text=cue.text,
                speaker=cue.speaker,
                source=cue.source,
                confidence=cue.confidence,
            )
        )
    return _sort_and_merge(cues)


def collect_cues(video: str | Path, probe: Probe, *, ocr_fps: float = 1.0, allow_ocr: bool = True) -> tuple[list[Cue], str]:
    external = find_external_subtitle(video)
    if external is not None:
        cues = parse_subtitle(external)
        if cues:
            return cues, f"external:{external.name}"
    if probe.subtitle_streams:
        cues = extract_embedded_subtitle(video)
        if cues:
            return cues, "embedded"
    if allow_ocr:
        cues = ocr_cues(video, probe, sample_fps=ocr_fps)
        if cues:
            return cues, "ocr"
    return [], "none"


def cues_in_range(cues: Sequence[Cue], start_ms: int, end_ms: int) -> list[Cue]:
    return [cue for cue in cues if cue.start_ms < end_ms and cue.end_ms > start_ms]


def _split_speaker(text: str) -> tuple[str | None, str]:
    match = _SPEAKER_PREFIX.match(text)
    if not match:
        return None, text
    speaker = match.group(1) or match.group(2)
    body = text[match.end():].strip()
    if not body:
        return None, text
    return speaker.strip(), body


def _clean_text(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def _normalize(text: str) -> str:
    return re.sub(r"[^\w\u4e00-\u9fff]", "", text)


def _similar(left: object, right: str) -> bool:
    if not isinstance(left, str):
        return False
    if left == right:
        return True
    if not left or not right:
        return False
    return SequenceMatcher(None, left, right).ratio() >= 0.82


def _sort_and_merge(cues: list[Cue]) -> list[Cue]:
    ordered = sorted(cues, key=lambda cue: (cue.start_ms, cue.end_ms))
    merged: list[Cue] = []
    for cue in ordered:
        if merged and cue.start_ms <= merged[-1].end_ms and cue.text == merged[-1].text:
            previous = merged[-1]
            merged[-1] = Cue(
                start_ms=previous.start_ms,
                end_ms=max(previous.end_ms, cue.end_ms),
                text=previous.text,
                speaker=previous.speaker,
                source=previous.source,
                confidence=previous.confidence,
            )
        else:
            merged.append(cue)
    return merged
