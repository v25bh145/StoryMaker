"""九个公共函数。

T1 只建立签名与依赖注入契约；具体实现按 T3–T8 落地。
``api.py`` 不写 SQL、不拼 prompt，只做参数校验、默认依赖装配和结果组装。
"""
from __future__ import annotations

import time
import warnings
from pathlib import Path
from typing import Sequence

from .arrangement.service import arrange_db
from .serve import observe
from .merge.service import add_episode
from .video.pipeline import run_video_pipeline
from .db.persist import persist
from .errors import PersistenceError, SourceError
from .extract.journal import CallJournal
from .extract.pipeline_v2 import ExtractionPipeline
from .extract.runner import TaskRunner
from .llm import LLM, require_llm
from .logging_config import configure_logging
from .render.service import render_db
from .prompts import PromptRegistry
from .source import read_source
from .template.service import abstract_template_db, instantiate_template_db
from .types import (
    ArrangeOptions,
    AddEpisodeOptions,
    ArrangeResult,
    BuildOptions,
    BuildResult,
    InstantiateResult,
    MergeResult,
    RenderOptions,
    RenderResult,
    TemplateOptions,
    TemplateResult,
    VideoBuildOptions,
    VideoBuildResult,
    Warning,
)


def build_video_story(
    source: str | Path,
    db_path: str | Path | None = None,
    *,
    llm: LLM | None = None,
    vlm: object | None = None,
    prompts: PromptRegistry | None = None,
    options: VideoBuildOptions | None = None,
) -> VideoBuildResult:
    """视频 → storyDB：探测、台词、切镜、单镜理解、聚场、聚拍、T1/T2/T3。

    ``db_path`` 省略时落在视频同级目录，文件名为「视频名.db」。
    """
    return run_video_pipeline(
        source,
        db_path or _default_video_db(source, suffix=".db"),
        llm=llm,
        vlm=vlm,
        prompts=prompts,
        options=options,
        prototype=False,
    )


def video_add_episode(
    source: str | Path,
    db_path: str | Path,
    manuscript_id: int,
    *,
    llm: LLM | None = None,
    vlm: object | None = None,
    prompts: PromptRegistry | None = None,
    options: AddEpisodeOptions | None = None,
) -> MergeResult:
    """把 ``source`` 这一集并进 ``db_path`` 的 ``manuscript_id``。

    目标库必须是 v22；``episode_no`` 省略时取该 manuscript 的 ``max(no)+1``。
    """
    return add_episode(
        source,
        db_path,
        manuscript_id,
        llm=llm,
        vlm=vlm,
        prompts=prompts,
        options=options,
    )


def build_video_prototype(
    source: str | Path,
    db_path: str | Path | None = None,
    *,
    llm: LLM | None = None,
    vlm: object | None = None,
    prompts: PromptRegistry | None = None,
    options: VideoBuildOptions | None = None,
) -> VideoBuildResult:
    """视频 → 原型：跑到 P8（实体与拍），不写 T3。

    ``db_path`` 省略时落在视频同级目录，文件名为「视频名.prototype.db」。
    """
    return run_video_pipeline(
        source,
        db_path or _default_video_db(source, suffix=".prototype.db"),
        llm=llm,
        vlm=vlm,
        prompts=prompts,
        options=options,
        prototype=True,
    )


def build_text_story(
    source: str | Path,
    db_path: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: BuildOptions | None = None,
) -> BuildResult:
    return _build(source, db_path, llm=llm, prompts=prompts, options=options, story=True)


def build_text_prototype(
    source: str | Path,
    db_path: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: BuildOptions | None = None,
) -> BuildResult:
    return _build(source, db_path, llm=llm, prompts=prompts, options=options, story=False)


def build_prototype(
    source: str | Path,
    db_path: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: BuildOptions | None = None,
) -> BuildResult:
    """已更名为 ``build_text_prototype``；保留别名两个版本。"""
    warnings.warn("build_prototype 已更名 build_text_prototype", DeprecationWarning, stacklevel=2)
    return build_text_prototype(source, db_path, llm=llm, prompts=prompts, options=options)


def build_story(
    source: str | Path,
    db_path: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: BuildOptions | None = None,
) -> BuildResult:
    """已更名为 ``build_text_story``；保留别名两个版本。"""
    warnings.warn("build_story 已更名 build_text_story", DeprecationWarning, stacklevel=2)
    return build_text_story(source, db_path, llm=llm, prompts=prompts, options=options)


def arrange(
    db_path: str | Path,
    prompt: str,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: ArrangeOptions | None = None,
) -> ArrangeResult:
    return arrange_db(
        db_path,
        prompt,
        llm=llm,
        prompts=prompts,
        options=options,
    )


def render(
    db_path: str | Path,
    manuscript_ids: Sequence[int],
    prompt: str,
    out_dir: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: RenderOptions | None = None,
) -> RenderResult:
    return render_db(
        db_path,
        manuscript_ids,
        prompt,
        out_dir,
        llm=llm,
        prompts=prompts,
        options=options,
    )


def abstract_template(
    db_path: str | Path,
    out_db: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: TemplateOptions | None = None,
) -> TemplateResult:
    return abstract_template_db(
        db_path,
        out_db,
        llm=llm,
        prompts=prompts,
        options=options,
    )


def instantiate_template(
    template_db: str | Path,
    out_db: str | Path,
    prompt: str,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: TemplateOptions | None = None,
) -> InstantiateResult:
    return instantiate_template_db(
        template_db,
        out_db,
        prompt,
        llm=llm,
        prompts=prompts,
        options=options,
    )


def _chapter_budget(
    max_chapter_chars: int, max_tokens: int | None
) -> tuple[int, Warning | None]:
    """按 extract.structure 的输出上限收紧原文字符预算。

    ``max_tokens`` 是输出 token，原文是字符，两者不能直接相等。实测中文
    对白密集的段落里，8K 原文可以生成 8K token 的 JSON；这里按 0.6
    字符/token 折算，为修复轮和不同文本密度留出余量。
    """
    if max_tokens is None or max_tokens <= 0:
        return max_chapter_chars, None
    budget = max(1, int(max_tokens * 0.6))
    if budget >= max_chapter_chars:
        return max_chapter_chars, None
    warning = Warning(
        code="extract.chapter_budget_clamped",
        message=(
            f"extract.structure 的 max_tokens={max_tokens} 折算后为 "
            f"{budget} 字符，小于 max_chapter_chars={max_chapter_chars}，"
            f"分段上限已收紧为 {budget} 字符"
        ),
        context={
            "task": "extract.structure",
            "max_tokens": max_tokens,
            "configured_max_chapter_chars": max_chapter_chars,
            "effective_max_chapter_chars": budget,
        },
    )
    return budget, warning


def _build(
    source: str | Path,
    db_path: str | Path,
    *,
    llm: LLM | None,
    prompts: PromptRegistry | None,
    options: BuildOptions | None,
    story: bool,
) -> BuildResult:
    started = time.monotonic()
    opts = options or BuildOptions()
    configure_logging(opts.log_level)
    if opts.kind is not None and opts.kind not in {
        "novel",
        "short_story",
        "script",
        "treatment",
        "outline",
        "synopsis",
    }:
        raise ValueError(f"不支持的 kind: {opts.kind!r}")
    target = Path(db_path).expanduser()
    if target.exists() and not opts.overwrite:
        raise PersistenceError(
            "目标 DB 已存在；需要 overwrite=True",
            details={"path": str(target)},
        )
    journal = CallJournal(opts.work_dir) if opts.work_dir else None
    llm_instance = require_llm(llm)
    context_tokens_for = getattr(llm_instance, "context_tokens_for", None)
    context_tokens = (
        context_tokens_for("extract.parse") if callable(context_tokens_for) else 128000
    )
    context_tokens = int(context_tokens or 128000)
    if opts.partition_chars is not None:
        partition_chars = int(opts.partition_chars)
        if partition_chars < 1:
            raise ValueError("partition_chars 必须 >= 1")
    else:
        # 抽取输出随原文增长。为句号、实体和关系留出响应预算。
        max_tokens_for = getattr(llm_instance, "max_tokens_for", None)
        output_tokens = max_tokens_for("extract.parse") if callable(max_tokens_for) else None
        partition_chars = max(
            1000,
            min(3600 if opts.compact_import else 3500, int(context_tokens * opts.partition_token_ratio / 0.65),
                int(output_tokens * 0.8) if output_tokens else 10_000),
        )
    observe.emit_phase("读取原文并筛选非正文")
    book = read_source(
        source,
        max_chapter_chars=opts.max_chapter_chars,
        partition_chars=partition_chars,
    )
    if not book.partitions:
        raise SourceError("原文中没有可导入的正文", details={"path": str(source)})
    source_warnings = [warning for warning in book.warnings if warning.code in {
        "source.matter_filtered", "source.matter_trimmed",
    }]
    for warning in source_warnings:
        observe.emit_warning(warning.code, warning.message, **warning.context)
    runner = TaskRunner(
        llm=llm_instance,
        prompts=prompts or PromptRegistry(),
        options=opts,
        journal=journal,
    )
    pipeline = ExtractionPipeline(
        source=book,
        runner=runner,
        options=opts,
        story=story,
        warnings=source_warnings,
    )
    extraction = pipeline.run()
    observe.emit_phase("保存故事库")
    observe.begin_commit(str(target))
    persisted = persist(
        extraction.prototype,
        book,
        target,
        story=story,
        overwrite=opts.overwrite,
    )
    elapsed = round(time.monotonic() - started, 3)
    if journal is not None:
        journal.write_result(
            {
                "db": str(target),
                "mode": "story" if story else "prototype",
                "elapsed_sec": elapsed,
                "counts": persisted.counts.to_dict(),
                "usage": extraction.usage.to_dict(),
                "prompt_versions": dict(extraction.prompt_versions),
                "cache_hits": runner.cache_hits,
                "cache_misses": runner.cache_misses,
                "warnings": [warning.to_dict() for warning in extraction.warnings],
            }
        )
    return BuildResult(
        db_path=target,
        mode="story" if story else "prototype",
        counts=persisted.counts,
        manuscript_ids=persisted.manuscript_ids,
        warnings=tuple(extraction.warnings),
        usage=extraction.usage,
        prompt_versions=dict(extraction.prompt_versions),
        elapsed_sec=elapsed,
        cache_hits=runner.cache_hits,
        cache_misses=runner.cache_misses,
    )


__all__ = [
    "video_add_episode",
    "build_video_prototype",
    "build_video_story",
    "build_text_prototype",
    "build_text_story",
    "build_prototype",
    "build_story",
    "arrange",
    "render",
    "abstract_template",
    "instantiate_template",
]

def _default_video_db(source: str | Path, *, suffix: str) -> Path:
    """视频同级目录下的默认库路径：<视频名><suffix>。"""
    video = Path(source).expanduser().resolve()
    return video.with_suffix(suffix)
