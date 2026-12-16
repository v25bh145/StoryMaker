"""Decode long videos once for cut detection, keyframes and subtitle OCR."""
from __future__ import annotations

import logging
import re
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import local

from ..serve import observe
from .dialogue import OCR_BAND, _group_ocr_samples, _ocr_text, find_ffmpeg
from .models import Cue, Probe, Shot

logger = logging.getLogger("storydb.video")
_CHUNK_SEC = 60
_SAMPLE_FPS = 4
_MIN_CUT_MS = 320


def _scaled(probe: Probe, edge: int) -> str:
    ratio = min(edge / max(probe.width, probe.height), 1)
    return f"w={max(2, round(probe.width * ratio / 2) * 2)}:h={max(2, round(probe.height * ratio / 2) * 2)}"


def _decode(ffmpeg: str, probe: Probe, start: int, stop: float, scratch: Path, *, hardware: bool) -> tuple[list[int], list[Path]]:
    cuts = scratch / "cuts.txt"
    # Decode with VideoToolbox and resize before transferring frames to the CPU.
    graph = (
        f"[0:v:0]split=2[detect][sample];"
        f"[detect]scale_vt={_scaled(probe, 320)},hwdownload,format=nv12,"
        "select='gt(scene,0.23)',metadata=print:file=cuts.txt,nullsink;"
        f"[sample]fps={_SAMPLE_FPS},scale_vt={_scaled(probe, 960)},hwdownload,format=nv12[img]"
    )
    if not hardware:
        graph = graph.replace("scale_vt=", "scale=").replace(",hwdownload,format=nv12", ",format=yuv420p")
    command = [
        ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error",
        *(["-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld"] if hardware else ["-threads", "2"]),
        "-ss", str(start), "-t", str(stop - start), "-i", str(probe.path),
        "-filter_complex_threads", "2", "-filter_complex", graph,
        "-map", "[img]", "-c:v", "mjpeg", "-threads", "1", "-q:v", "4", "sample-%05d.jpg",
    ]
    subprocess.run(command, cwd=scratch, check=True, capture_output=True, timeout=150)
    times = [round((start + float(time)) * 1000)
             for time in re.findall(r"pts_time:([0-9.]+)", cuts.read_text())]
    frames = sorted(scratch.glob("sample-*.jpg"))
    if not frames:
        raise ValueError("没有解码出有效关键帧")
    return times, frames


def _ocr_frames(engine, frames: list[Path], start: int, stop: float, sample_fps: float) -> list[tuple[int, str]]:
    import cv2

    step = max(0.2, 1 / sample_fps)
    first = max(0, round(start / step) - 1)
    samples = []
    for index in range(first, round(stop / step) + 1):
        time = index * step
        if not start <= time < stop:
            continue
        frame = cv2.imread(str(frames[min(len(frames) - 1, round((time - start) * _SAMPLE_FPS))]))
        if frame is None:
            continue
        height, width = frame.shape[:2]
        result, _ = engine(frame[int(height * OCR_BAND[0]):int(height * OCR_BAND[1])])
        text = _ocr_text(result, width)
        if text:
            samples.append((round(time * 1000), text))
    return samples


def scan_video(
    probe: Probe, work: Path, *, ocr_fps: float | None,
    on_shots: Callable[[list[Shot], list[Cue]], None] | None = None,
) -> tuple[list[Shot], list[Cue]] | None:
    """Use VideoToolbox where available. Other sources can use the regular decoders."""
    if probe.duration_sec < 300 or probe.rotation or min(probe.width, probe.height) < 2:
        return None
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        return None
    try:
        with tempfile.TemporaryDirectory(dir=work, prefix="media-") as directory:
            root = Path(directory)
            decoder = local()

            def scan(start: int):
                observe.emit_phase("解码关键帧与字幕", note=f"{start} 秒")
                stop = min(start + _CHUNK_SEC, probe.duration_sec)
                scratch = root / str(start)
                scratch.mkdir()
                hardware = sys.platform == "darwin" and max(probe.width, probe.height) > 960
                try:
                    times, frames = _decode(ffmpeg, probe, start, stop, scratch, hardware=hardware)
                except (subprocess.SubprocessError, ValueError):
                    if not hardware:
                        raise
                    # Keep already submitted vision batches and isolate any partial files.
                    scratch = scratch / "software"
                    scratch.mkdir()
                    times, frames = _decode(ffmpeg, probe, start, stop, scratch, hardware=False)
                samples = []
                if ocr_fps:
                    if not hasattr(decoder, "ocr"):
                        from rapidocr_onnxruntime import RapidOCR

                        decoder.ocr = RapidOCR(det_limit_side_len=384, det_limit_type="max", det_model_path=None)
                    samples = _ocr_frames(decoder.ocr, frames, start, stop, ocr_fps)
                return times, frames, samples

            end = round(probe.duration_sec * 1000)
            starts = list(range(0, end, _CHUNK_SEC * 1000))
            keyframes = work / "keyframes"
            keyframes.mkdir(exist_ok=True)
            shots: list[Shot] = []
            chunks = []
            samples = []
            start = 0
            step_ms = round(max(0.2, 1 / ocr_fps) * 1000) if ocr_fps else 0
            with ThreadPoolExecutor(max_workers=3) as pool:
                for times, frames, rows in pool.map(scan, (start_ms // 1000 for start_ms in starts)):
                    chunks.append(frames)
                    samples.extend(rows)
                    final = len(chunks) == len(starts)
                    first_new = len(shots)
                    stops = [cut for cut in times if cut < end - _MIN_CUT_MS]
                    if final:
                        stops.append(end)
                    for cut in stops:
                        if cut != end and cut - start < _MIN_CUT_MS:
                            continue
                        moment = start + min(1200, round((cut - start) * 0.3))
                        chunk = min(len(chunks) - 1, moment // (_CHUNK_SEC * 1000))
                        frames = chunks[chunk]
                        index = min(len(frames) - 1, round((moment - starts[chunk]) * _SAMPLE_FPS / 1000))
                        keyframe = keyframes / f"shot-{len(shots) + 1:04d}.jpg"
                        shutil.copyfile(frames[index], keyframe)
                        shots.append(Shot(len(shots), start, cut, str(keyframe)))
                        start = cut
                    if on_shots is not None and len(shots) > first_new:
                        chunk_cues = _group_ocr_samples(samples, step_ms=step_ms) if step_ms else []
                        on_shots(shots[first_new:], chunk_cues)
            cues = _group_ocr_samples(samples, step_ms=step_ms) if step_ms else []
            return shots, cues
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        logger.info("视频分段解码不可用，改用常规解码：%s", type(exc).__name__)
        return None
