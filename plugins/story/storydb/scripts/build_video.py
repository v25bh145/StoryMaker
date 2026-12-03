#!/usr/bin/env python3
"""构建视频故事库：视频 → P0–P6 → Prototype → 文本 refine → persist。"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from storydb.api import build_video_prototype, build_video_story
from storydb.types import VideoBuildOptions


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="视频直入 storyDB")
    parser.add_argument("video", help="视频文件")
    parser.add_argument("--db", help="目标 .db；默认与视频同名")
    parser.add_argument("--work-dir", help="中间产物与 LLM 缓存目录")
    parser.add_argument("--title", help="草稿标题；默认视频文件名")
    parser.add_argument("--episode-no", type=int, default=1)
    parser.add_argument("--overwrite", action="store_true", help="覆盖同名草稿")
    parser.add_argument("--prototype", action="store_true", help="只写 T1/T2，不写 T3/镜头")
    parser.add_argument("--skip-vlm", action="store_true", help="跳过视觉模型（调试用）")
    parser.add_argument("--skip-ocr", action="store_true", help="跳过字幕 OCR（调试用）")
    parser.add_argument("--no-llm", action="store_true", help="不调用文本 LLM（仅启发式）")
    args = parser.parse_args(argv)

    options = VideoBuildOptions(
        work_dir=Path(args.work_dir).expanduser() if args.work_dir else None,
        overwrite=args.overwrite,
        draft_title=args.title,
        episode_no=args.episode_no,
        skip_vlm=args.skip_vlm,
        skip_ocr=args.skip_ocr,
        use_llm=not args.no_llm,
    )
    builder = build_video_prototype if args.prototype else build_video_story
    result = builder(args.video, db_path=args.db, options=options)
    print(f"db       : {result.db_path}")
    print(f"draft    : {result.draft_id}  episode: {result.episode_id}")
    print(f"scenes   : {result.scenes}  shots: {result.shots}  beats: {result.beats}")
    print(f"entities : {result.entities}  cues: {result.cues} ({result.cue_source})")
    print(f"elapsed  : {result.elapsed_sec}s")
    for warning in result.warnings:
        print(f"warning  : [{warning.code}] {warning.message}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
