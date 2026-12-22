"""Service health and installed dependencies."""
from __future__ import annotations

import os
import platform
import shutil
import sys
from typing import Any

from ..db.database import SCHEMA_VERSION


def health_payload() -> dict[str, Any]:
    return {
        "ok": True,
        "apiVersion": 2,
        "features": [
            "schema",
            "rows",
            "records",
            "graph",
            "search",
            "probe",
            "deletePlan",
            "storyGenerate",
            "storyGenerateEdits",
            "storyBeatPlacement",
            "storyAssistantReplies",
            "storyAnnotations",
            "storyMemory",
            "storyMemoryEdits",
            "storySeed",
            "storySeedGraph",
            "continuityReview",
            "jobModelConfig",
            "jobLogs",
            "jobProgress",
            "operationHistory",
            "stats",
        ],
        "serviceVersion": storydb_version(),
        "storydb": storydb_version(),
        "schema": SCHEMA_VERSION,
        "schemaVersion": SCHEMA_VERSION,
        "python": platform.python_version(),
        "ffmpeg": has_ffmpeg(),
        "ffprobe": has_ffprobe(),
        "pid": os.getpid(),
        "executable": sys.executable,
    }


def storydb_version() -> str:
    try:
        from importlib.metadata import version

        return version("storydb")
    except Exception:  # pragma: no cover - 源码树里没装元数据时
        return "0.0.0"


def has_ffmpeg() -> bool:
    if shutil.which("ffmpeg"):
        return True
    try:  # imageio-ffmpeg 自带的二进制也算"有"
        import imageio_ffmpeg

        return bool(imageio_ffmpeg.get_ffmpeg_exe())
    except Exception:
        return False


def has_ffprobe() -> bool:
    return bool(shutil.which("ffprobe"))
