"""Check the explicit VLM configuration and installed video dependencies."""
from __future__ import annotations

import shutil
from pathlib import Path
from typing import Mapping

from ..errors import StoryDBError

VIDEO_KINDS = frozenset({"build_video", "video_add_episode"})

HINT_KEY = "请在模型设置中填写 VLM 配置。"
HINT_FFMPEG = "视频链路需要 ffmpeg：装到 PATH（brew install ffmpeg），或让 imageio-ffmpeg 的二进制可用。"

#: 与 `video/dialogue.py:_FFMPEG_CANDIDATES` 保持同一组候选，外加 imageio-ffmpeg 兜底。
FFMPEG_CANDIDATES = (
    "ffmpeg",
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
)


class VlmKeyError(StoryDBError):
    code = "E_VLM_KEY"


class FfmpegMissing(StoryDBError):
    code = "E_FFMPEG_MISSING"


def ffmpeg_path() -> str | None:
    for candidate in FFMPEG_CANDIDATES:
        if "/" in candidate:
            if Path(candidate).is_file():
                return candidate
        else:
            found = shutil.which(candidate)
            if found:
                return found
    try:  # imageio-ffmpeg 自带的二进制也算有（和 health 的口径一致）
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe() or None
    except Exception:
        return None


def check_video(args: Mapping, models: Mapping) -> None:
    if not args.get("skip_vlm") and not models.get("vlm"):
        raise VlmKeyError("缺少 VLM 配置，无法启动视频作业", details={"hint": HINT_KEY})
    if not ffmpeg_path():
        raise FfmpegMissing(
            "找不到 ffmpeg，视频作业现在还不能跑（不会拉起 worker）",
            details={"hint": HINT_FFMPEG, "candidates": list(FFMPEG_CANDIDATES)},
        )
