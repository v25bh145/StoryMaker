"""公共类型：选项、结果、统计与警告。

这些类型是库的公开契约。它们不依赖 SQLite、网络或具体 prompt。
"""
from __future__ import annotations

from dataclasses import dataclass, field, fields, is_dataclass
from pathlib import Path
from typing import Any, Literal, Mapping


def _jsonable(value: Any) -> Any:
    """把 dataclass / Path / Mapping / tuple 转成可 JSON 序列化的值。"""
    if is_dataclass(value) and not isinstance(value, type):
        return {f.name: _jsonable(getattr(value, f.name)) for f in fields(value)}
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, Mapping):
        return {str(k): _jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_jsonable(v) for v in value]
    return value


class _ResultMixin:
    def to_dict(self) -> dict[str, Any]:
        return _jsonable(self)  # type: ignore[return-value]


@dataclass(frozen=True)
class Warning(_ResultMixin):
    code: str
    message: str
    context: Mapping[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        object.__setattr__(self, "context", dict(self.context))


@dataclass(frozen=True)
class Usage(_ResultMixin):
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    calls: int = 0

    def __add__(self, other: "Usage") -> "Usage":
        if not isinstance(other, Usage):
            return NotImplemented
        return Usage(
            prompt_tokens=self.prompt_tokens + other.prompt_tokens,
            completion_tokens=self.completion_tokens + other.completion_tokens,
            total_tokens=self.total_tokens + other.total_tokens,
            calls=self.calls + other.calls,
        )


@dataclass(frozen=True)
class Counts(_ResultMixin):
    entities: int = 0
    relations: int = 0
    timelines: int = 0
    plotlines: int = 0
    beats: int = 0
    facts: int = 0
    foreshadows: int = 0
    manuscripts: int = 0
    episodes: int = 0
    scenes: int = 0
    shots: int = 0


@dataclass(frozen=True)
class DroppedBeat(_ResultMixin):
    beat_id: int
    title: str
    reason: str


@dataclass(frozen=True)
class SuggestedChange(_ResultMixin):
    action: Literal["add", "remove", "modify"]
    target: str
    reason: str


@dataclass(frozen=True)
class PassOptions(_ResultMixin):
    """文本与视频链路共用的构建参数。

    ``work_dir`` + ``reuse_cache`` 让每个 pass 的中间产物落盘可复用；
    ``retest_task`` / ``retest_scope`` 只强制重跑某一个 pass（或其单个 scope），
    其余 pass 直接读缓存，便于逐个 stage 调试、避免重复消耗 token。
    """

    overwrite: bool = False
    #: LLM 调用日志与可重放缓存的目录；None 表示不落盘、不缓存。
    work_dir: Path | None = None
    #: 有 work_dir 时是否复用已成功的中间产物。
    reuse_cache: bool = True
    #: 只强制重跑这个 pass（如 "scene" / "extract.parse"）；其余用缓存。
    retest_task: str | None = None
    #: 配合 retest_task 限定单个 scope（如 "shot=3"）；None 表示该 pass 全部重跑。
    retest_scope: str | None = None
    max_repair_attempts: int = 2
    max_workers: int = 4
    #: 0 全部、1 warning+error、2 error、3 静默；None 时读 STORYDB_LOG_LEVEL。
    log_level: int | None = None
    strict: bool = True
    compact_import: bool = field(default=False, kw_only=True)


@dataclass(frozen=True)
class BuildOptions(PassOptions):
    max_workers: int = 80
    kind: str | None = None
    # 兼容旧调用；v19 流水线不再使用，保留字段避免破坏外部构造。
    max_chapter_chars: int = 12000
    merge_batch: int = 150
    partition_token_ratio: float = 0.5
    #: 显式划分字符数；None 时按 context_tokens * partition_token_ratio / 0.65 计算。
    partition_chars: int | None = None
    beat_summary_chars: int = 200
    #: 解析后短拍合并阈值（按原文非空白字数）；0 表示不启用。
    min_beat_chars: int = 0
    cast_window: int = 20
    merge_group: int = 10
    link_window: int = 120


@dataclass(frozen=True)
class ArrangeOptions(_ResultMixin):
    max_scenes_per_episode: int = 40
    max_repair_attempts: int = 2
    write_report: bool = True
    report_path: Path | None = None
    #: text = 只编排集/场；video = 再生成 T3_4_shot 镜头表。
    mode: Literal["text", "video"] = "text"
    #: 期望集数；None 表示由用户 prompt 与模型决定。video 模式会强校验。
    episode_count: int | None = None
    #: 单镜时长范围（毫秒），仅 video 模式使用。
    shot_min_ms: int = 1000
    shot_max_ms: int = 5000
    #: 每次 arrange.shot 调用最多覆盖几场，避免单次输出过长。
    shot_batch_scenes: int = 4
    form: Literal["novel", "script"] | None = None
    max_workers: int = 4


@dataclass(frozen=True)
class RenderOptions(_ResultMixin):
    overwrite: bool = False
    target_words_per_episode: int | None = None
    fail_fast: bool = False
    include_heading: bool = True
    scene_separator: str = "\n\n"
    max_repair_attempts: int = 2
    seam_check: bool = True
    #: 只渲染这些集号；None = 整个 manuscript。支持在已有输出目录追加单集。
    episode_nos: tuple[int, ...] | None = None
    #: 有 T3_4_shot 时，在正文后追加 Markdown 分镜表。
    include_storyboard: bool = True
    resume_id: str | None = None
    max_workers: int = 1


@dataclass(frozen=True)
class TemplateOptions(_ResultMixin):
    min_beats: int = 10
    max_beats: int = 20
    max_characters: int = 12
    max_roles_per_type: int = 4
    overwrite: bool = False
    strict_leakage: bool = True
    max_repair_attempts: int = 2
    diagnose: bool = True
    enrich: bool = True


@dataclass(frozen=True)
class BuildResult(_ResultMixin):
    db_path: Path
    mode: Literal["prototype", "story"]
    counts: Counts
    manuscript_ids: tuple[int, ...]
    warnings: tuple[Warning, ...]
    usage: Usage
    prompt_versions: Mapping[str, int]
    elapsed_sec: float
    cache_hits: int = 0
    cache_misses: int = 0


@dataclass(frozen=True)
class VideoBuildOptions(PassOptions):
    """视频构建参数（与文本链路共用 PassOptions 的缓存/重跑语义）。"""
    max_workers: int = 32
    #: 硬字幕 OCR 采样频率（帧/秒）。
    ocr_fps: float = 1.0
    skip_ocr: bool = False
    skip_vlm: bool = False
    use_llm: bool = True
    #: DP 粗切参数：切点代价阈值与每段固定代价。
    scene_threshold: float = 0.42
    scene_penalty: float = 0.34
    beat_threshold: float = 0.40
    beat_penalty: float = 0.45
    #: 视觉模型（OpenAI 兼容）。
    vlm_model: str | None = None
    vlm_base_url: str | None = None
    glm_api_key: str | None = None
    manuscript_title: str | None = None
    episode_no: int = 1
    scene_batch: int = 12
    beat_batch: int = 10


@dataclass(frozen=True)
class VideoBuildResult(_ResultMixin):
    db_path: Path
    manuscript_id: int
    episode_id: int
    scenes: int
    shots: int
    beats: int
    entities: int
    cues: int
    cue_source: str
    warnings: tuple[Warning, ...]
    artifacts: Mapping[str, Path]
    elapsed_sec: float


@dataclass(frozen=True)
class AddEpisodeOptions(_ResultMixin):
    """video_add_episode 的参数；视频构建参数独立传入。"""
    episode_no: int | None = None
    build_options: VideoBuildOptions | None = None
    merge_workers: int = 4
    keep_work_db: bool = True


@dataclass(frozen=True)
class MergeResult(_ResultMixin):
    db_path: Path
    manuscript_id: int
    episode_id: int
    episode_no: int
    new_db_path: Path
    plans_dir: Path
    report_path: Path
    entity_map: Mapping[int, int]
    id_maps: Mapping[str, Mapping[int, int]]
    applied: Mapping[str, int]
    conflicts: tuple[str, ...]
    warnings: tuple[Warning, ...]
    validation: Mapping[str, str]
    elapsed_sec: float


@dataclass(frozen=True)
class ArrangeResult(_ResultMixin):
    db_path: Path
    manuscript_id: int
    episode_count: int
    scene_count: int
    assigned_beats: int
    dropped_beats: tuple[DroppedBeat, ...]
    warnings: tuple[Warning, ...]
    usage: Usage
    prompt_versions: Mapping[str, int]
    report_path: Path | None
    shot_count: int = 0


@dataclass(frozen=True)
class RenderedEpisode(_ResultMixin):
    no: int
    title: str
    path: Path | None
    words: int
    scene_count: int


@dataclass(frozen=True)
class RenderedManuscript(_ResultMixin):
    manuscript_id: int
    dir: Path
    status: Literal["ok", "partial", "failed"]
    episodes: tuple[RenderedEpisode, ...]
    total_words: int
    error: str | None = None


@dataclass(frozen=True)
class RenderResult(_ResultMixin):
    out_dir: Path
    manuscripts: tuple[RenderedManuscript, ...]
    warnings: tuple[Warning, ...]
    usage: Usage


@dataclass(frozen=True)
class TemplateResult(_ResultMixin):
    template_db: Path
    beat_count: int
    character_count: int
    role_counts: Mapping[str, int]
    warnings: tuple[Warning, ...]
    usage: Usage
    prompt_versions: Mapping[str, int]


@dataclass(frozen=True)
class InstantiateResult(_ResultMixin):
    db_path: Path
    counts: Counts
    warnings: tuple[Warning, ...]
    usage: Usage
    prompt_versions: Mapping[str, int]


__all__ = [
    "Warning",
    "Usage",
    "Counts",
    "DroppedBeat",
    "SuggestedChange",
    "BuildOptions",
    "ArrangeOptions",
    "RenderOptions",
    "TemplateOptions",
    "BuildResult",
    "ArrangeResult",
    "RenderedEpisode",
    "RenderedManuscript",
    "RenderResult",
    "TemplateResult",
    "InstantiateResult",
]
