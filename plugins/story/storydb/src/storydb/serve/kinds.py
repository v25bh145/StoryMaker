"""作业类型注册表：名字 + 是否占用写锁。

单独成文件是为了让 `jobs`（调度）与 `runners`（执行体）都能 import，
而不必互相依赖。
"""
from __future__ import annotations

from dataclasses import dataclass

#: 会写库的作业：同一 realpath 上互斥，冲突回 `E_JOB_BUSY`。
WRITE_KINDS = (
    "build_text",
    "init_story",
    "build_video",
    "video_add_episode",
    "arrange",
    "render",
    "template",
    "fake",
)


@dataclass(frozen=True)
class JobKind:
    name: str
    writes: bool = True


KINDS: dict[str, JobKind] = {name: JobKind(name) for name in WRITE_KINDS}


KINDS["beat_summary"] = JobKind("beat_summary", writes=False)
KINDS["story_context"] = JobKind("story_context", writes=False)
KINDS["story_generate"] = JobKind("story_generate", writes=False)
KINDS["story_seed"] = JobKind("story_seed", writes=False)
KINDS["continuity"] = JobKind("continuity", writes=False)


def register_kind(kind: JobKind) -> None:
    KINDS[kind.name] = kind
