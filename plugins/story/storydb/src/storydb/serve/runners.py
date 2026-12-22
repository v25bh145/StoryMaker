"""作业执行体：把作业参数翻译成公共函数调用，并把结果裁成事件友好的形状。

裁剪规则来自票 05：只留 `counts` / `manuscript_ids` / `warnings`(前 5 条) / `usage` /
`elapsed_sec` 与各类型的少量摘要键；`prompt_versions`、`artifacts`、逐集明细一律不出去
——它们动辄几十 KB，会把 agent 的上下文和 SSE 帧一起撑爆。
"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Any, Iterable, Mapping

from ..api import (
    abstract_template,
    arrange,
    build_text_story,
    build_video_story,
    instantiate_template,
    render,
    video_add_episode,
)
from ..model_api import text_model, vision_model
from . import context_selection, observe, continuity, story_seed
from .beat_summary import analyze as analyze_summary
from .story_generate import analyze as analyze_story
from ..db.database import StoryDB, create_db
from ..errors import RenderError, StoryDBError
from ..types import (
    AddEpisodeOptions,
    ArrangeOptions,
    BuildOptions,
    RenderOptions,
    TemplateOptions,
    VideoBuildOptions,
)

MAX_WARNINGS = 5


def run_beat_summary(job: Mapping[str, Any]) -> dict[str, Any]:
    return analyze_summary(job, llm=text_model(_fast_models(job)))


def _fast_models(job):
    # Keep explicit reasoning preferences. Avoid provider-default thinking for structured extraction.
    result = {}
    for key, config in job.get("models", {}).items():
        if config.get("provider") in ("deepseek", "glm", "qwen") and not config.get("reasoning"):
            config = {**config, "reasoning": "none"}
        result[key] = config
    return result


def run_story_context(job: Mapping[str, Any]) -> dict[str, Any]:
    return context_selection.select(job, llm=text_model(_fast_models(job)))


def run_story_generate(job: Mapping[str, Any]) -> dict[str, Any]:
    models = _fast_models(job)
    return analyze_story(job, llm=text_model(models))

#: 所有类型都保留的键。
COMMON_KEYS = ("db_path", "warnings", "usage", "elapsed_sec")

#: 各类型额外的摘要键（`render` 的逐集明细单独处理）。
EXTRA_KEYS: dict[str, tuple[str, ...]] = {
    "build_text": ("mode", "counts", "manuscript_ids", "cache_hits", "cache_misses"),
    "build_video": ("manuscript_id", "episode_id", "scenes", "shots", "beats", "entities", "cues", "cue_source"),
    "video_add_episode": (
        "manuscript_id",
        "episode_id",
        "episode_no",
        "new_db_path",
        "report_path",
        "applied",
        "conflicts",
        "validation",
        "scenes",
        "shots",
    ),
    "arrange": ("manuscript_id", "episode_count", "scene_count", "assigned_beats", "shot_count", "report_path"),
    "render": ("out_dir",),
    "template": ("template_db", "beat_count", "character_count", "role_counts"),
    "instantiate": ("counts",),
}


def _warning(item: Any) -> dict[str, Any]:
    if isinstance(item, Mapping):
        return {"code": item.get("code"), "message": item.get("message")}
    return {"code": getattr(item, "code", ""), "message": getattr(item, "message", "")}


def trim_warnings(items: Iterable[Any] | None) -> list[dict[str, Any]]:
    if not items:
        return []
    return [_warning(item) for item in list(items)[:MAX_WARNINGS]]


def trim_result(kind: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    """按类型白名单裁剪结果；未知类型只留公共键。"""
    kept: dict[str, Any] = {}
    for key in (*COMMON_KEYS, *EXTRA_KEYS.get(kind, ())):
        if key in payload:
            kept[key] = payload[key]
    if "warnings" in kept:
        kept["warnings"] = trim_warnings(payload.get("warnings"))
    if kind == "render":
        files = [
            episode["path"] for manuscript in payload.get("manuscripts") or ()
            for episode in manuscript.get("episodes") or () if episode.get("path")
        ]
        if files:
            kept["files"] = files
        kept["manuscripts"] = [
            {
                "manuscript_id": manuscript.get("manuscript_id"),
                "status": manuscript.get("status"),
                "total_words": manuscript.get("total_words"),
                "episodes": len(manuscript.get("episodes") or ()),
            }
            for manuscript in payload.get("manuscripts") or ()
        ]
    return kept


def _path(value: Any) -> Path | None:
    return Path(str(value)).expanduser() if value else None


def _build_options(args: Mapping[str, Any]) -> BuildOptions:
    return BuildOptions(
        compact_import=True, beat_summary_chars=96, max_workers=48,
        overwrite=bool(args.get("overwrite", False)),
        work_dir=_path(args.get("work_dir")),
        kind=args.get("kind"),
    )


def _video_options(args: Mapping[str, Any], *, compact_import: bool = False) -> VideoBuildOptions:
    return VideoBuildOptions(
        compact_import=compact_import,
        overwrite=bool(args.get("overwrite", False)),
        work_dir=_path(args.get("work_dir")),
        manuscript_title=args.get("manuscript_title"),
        episode_no=int(args.get("episode_no", 1)),
        skip_ocr=bool(args.get("skip_ocr", False)),
        skip_vlm=bool(args.get("skip_vlm", False)),
        use_llm=bool(args.get("use_llm", True)),
    )


# ---------------------------------------------------------------- 执行体
def run_build_text(job: Mapping[str, Any]) -> dict[str, Any]:
    args = job["args"]
    result = build_text_story(Path(args["source"]), Path(args["db_path"]), llm=text_model(_fast_models(job)), options=_build_options(args))
    return trim_result("build_text", result.to_dict())


def run_build_video(job: Mapping[str, Any]) -> dict[str, Any]:
    args = job["args"]
    result = build_video_story(
        Path(args["source"]),
        _path(args.get("db_path")),
        llm=text_model(_fast_models(job)),
        vlm=vision_model(_fast_models(job)),
        options=_video_options(args, compact_import=True),
    )
    return trim_result("build_video", result.to_dict())


def run_video_add_episode(job: Mapping[str, Any]) -> dict[str, Any]:
    args = job["args"]
    options = AddEpisodeOptions(
        episode_no=args.get("episode_no"),
        build_options=_video_options(args),
    )
    result = video_add_episode(
        Path(args["source"]),
        Path(args["db_path"]),
        int(args["manuscript_id"]),
        llm=text_model(_fast_models(job)),
        vlm=vision_model(_fast_models(job)),
        options=options,
    )
    return trim_result("video_add_episode", result.to_dict())


def run_arrange(job: Mapping[str, Any]) -> dict[str, Any]:
    args = job["args"]
    options = ArrangeOptions(
        max_workers=16, mode=str(args.get("mode") or "text"),
        form=args.get("form"),
        episode_count=args.get("episode_count"),
        report_path=_path(args.get("report_path")),
    )
    result = arrange(Path(args["db_path"]), str(args["prompt"]), llm=text_model(_fast_models(job)), options=options)
    return trim_result("arrange", result.to_dict())


def run_render(job: Mapping[str, Any]) -> dict[str, Any]:
    args = job["args"]
    result = render(
        Path(args["db_path"]),
        [int(value) for value in args["manuscript_ids"]],
        str(args["prompt"]),
        Path(args["out_dir"]),
        llm=text_model(_fast_models(job)),
        options=RenderOptions(max_workers=12, include_heading=bool(args.get("include_heading", True)), resume_id=job.get("id")),
    )
    if result.manuscripts and all(manuscript.status == "failed" for manuscript in result.manuscripts):
        raise RenderError(result.manuscripts[0].error or "没有生成可用的渲染结果")
    return trim_result("render", result.to_dict())


def run_template(job: Mapping[str, Any]) -> dict[str, Any]:
    args = job["args"]
    action = str(args.get("action") or "abstract")
    if action == "abstract":
        result = abstract_template(
            Path(args["db_path"]),
            Path(args["out_db"]),
            llm=text_model(_fast_models(job)),
            options=TemplateOptions(),
        )
        return trim_result("template", result.to_dict())
    if action == "instantiate":
        result = instantiate_template(
            Path(args["template_db"]),
            Path(args["out_db"]),
            str(args["prompt"]),
            llm=text_model(_fast_models(job)),
            options=TemplateOptions(),
        )
        return trim_result("instantiate", result.to_dict())
    from ..errors import StoryDBError

    raise StoryDBError("未知模板动作", details={"action": action})


def _add_practice_records(db: StoryDB, *, english: bool) -> None:
    """Minimal linked records for the tutorial and its UI captures. No model calls."""
    db.execute("INSERT INTO T1_2_entity(id,kind,name) VALUES (1,'character',?)",
               ("Character 01" if english else "人物 01",))
    db.execute("INSERT INTO T2_1_beat(id,timeline_id,ordinal,title) VALUES (1,1,1,?)",
               ("Beat 01" if english else "拍 01",))
    db.execute("INSERT INTO T2_2_beat_entity(beat_id,entity_id,role) VALUES (1,1,'actor')")
    db.execute("INSERT INTO T2_4_foreshadow(id,subject,kind) VALUES (1,?,'mystery')",
               ("Hint 01" if english else "伏笔 01",))
    db.execute("INSERT INTO T2_8_foreshadow_beat(foreshadow_id,beat_id,status) VALUES (1,1,'planted')")
    db.execute("INSERT INTO T3_5_manuscript(id,title,form) VALUES (1,?,'script')",
               ("Practice" if english else "练习稿",))
    db.execute("INSERT INTO T3_1_episode(id,no,manuscript_id,title) VALUES (1,1,1,?)",
               ("Editing" if english else "正文练习",))
    db.execute("INSERT INTO T3_2_scene(id,episode_id,ordinal,slugline) VALUES (1,1,1,?)",
               ("Scene 01" if english else "场景 01",))
    db.execute("INSERT INTO T3_3_scene_beat(scene_id,beat_id) VALUES (1,1)")
    lines = (("Select this passage to add a note.", "Edit this paragraph and compare your changes.")
             if english else ("选中这段文字，试着添加一条批注。", "改写这一段，再对比修改前后的正文。"))
    for index, text in enumerate(lines):
        db.execute("INSERT INTO T3_4_shot(scene_id,ordinal,start_ms,end_ms,time_ms,body_md) "
                   "VALUES (1,?,?,?,?,?)", (index + 1, index * 5000, (index + 1) * 5000, 5000, text))


def run_init_story(job: Mapping[str, Any]) -> dict[str, Any]:
    args = job["args"]
    path = Path(args["db_path"]).expanduser().resolve()
    title = str(args.get("title") or "").strip()
    kind = str(args.get("kind") or "novel")
    if not title or kind not in {"novel", "short_story", "script", "treatment", "outline", "synopsis"}:
        raise StoryDBError("请填写故事标题和有效体裁")
    observe.emit_phase("创建空白故事库")
    try:
        with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
            target = Path(tmp) / "new.db"
            with create_db(target) as db, db.transaction():
                db.execute("INSERT INTO T0_1_meta(id,title,kind) VALUES (1,?,?)", (title, kind))
                db.execute("INSERT INTO T1_1_timeline(name,kind) VALUES ('主线','main')")
                if args.get("tutorial_locale") in ("zh-CN", "en"):
                    _add_practice_records(db, english=args["tutorial_locale"] == "en")
            observe.begin_commit(str(path))
            os.link(target, path)
    except FileExistsError as exc:
        raise StoryDBError("目标数据库文件已经存在") from exc
    return {"db_path": str(path)}


def run_story_seed(job: Mapping[str, Any]) -> dict[str, Any]:
    return story_seed.analyze(job, llm=text_model(_fast_models(job)))


def run_continuity(job: Mapping[str, Any]) -> dict[str, Any]:
    return continuity.analyze(job, llm=text_model(_fast_models(job)))


RUNNERS = {
    "init_story": run_init_story,
    "beat_summary": run_beat_summary,
    "story_context": run_story_context,
    "story_generate": run_story_generate,
    "story_seed": run_story_seed,
    "continuity": run_continuity,
    "build_text": run_build_text,
    "build_video": run_build_video,
    "video_add_episode": run_video_add_episode,
    "arrange": run_arrange,
    "render": run_render,
    "template": run_template,
}
