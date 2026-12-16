"""render：逐集生成正文、写文件、回写字数。"""
from __future__ import annotations

import hashlib
import json
import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence

from ..db import StoryDB, open_db
from ..fsutil import atomic_write_text
from ..errors import LLMError, RenderError
from ..extract.runner import TaskRunner, is_length_error
from ..serve import observe
from ..llm import LLM, require_llm
from ..prompts import PromptRegistry
from ..types import (
    RenderOptions,
    RenderResult,
    RenderedManuscript,
    RenderedEpisode,
    Usage,
    Warning,
)
from .context import ManuscriptRow, EpisodeRow, build_episode_payload, build_story_bible, load_manuscripts
from .text import count_units


def _summary(data: dict[str, Any]) -> str:
    return str(data["episode_summary"]).strip()


_SHOT_LABEL_RE = re.compile(
    r"(?m)^\s*(?:#{1,6}\s*)?(?:\[|\*\*)?(\d+)\s*[-–—]\s*(\d+)(?:\]|\*\*)?"
)


def _expected_shot_labels(episode: EpisodeRow) -> list[str]:
    return [
        f"{scene.ordinal}-{shot.ordinal}"
        for scene in episode.scenes
        for shot in scene.shots
    ]


def _shot_label_error(episode: EpisodeRow, texts: dict[int, str]) -> str | None:
    expected = _expected_shot_labels(episode)
    if not expected:
        return None
    found: list[str] = []
    for scene in episode.scenes:
        for match in _SHOT_LABEL_RE.finditer(texts.get(scene.id, "")):
            found.append(f"{int(match.group(1))}-{int(match.group(2))}")
    if found == expected:
        return None
    missing = [label for label in expected if label not in found]
    extra = [label for label in found if label not in expected]
    if missing or extra:
        parts: list[str] = []
        if missing:
            parts.append(f"缺少 {missing[:8]}")
        if extra:
            parts.append(f"多出/错位 {extra[:8]}")
        return (
            "镜头标号覆盖不完整："
            + "；".join(parts)
            + "。必须按 shots 顺序逐镜写，每个镜头以 [场-镜] 单独一行开头。"
        )
    return "镜头标号顺序错误：必须严格按 shots 顺序排列。"


def _ask_episode(
    runner: TaskRunner,
    payload: dict[str, Any],
    episode: EpisodeRow,
    *,
    max_repair_attempts: int,
) -> dict[str, Any]:
    expected = [scene.id for scene in episode.scenes]
    budget_for = getattr(runner.llm, "max_tokens_for", None)
    budget = budget_for("render.episode") if callable(budget_for) else None
    target = payload["episode"].get("target_words") or 0
    shot_count = sum(len(scene.shots) for scene in episode.scenes)
    if budget and len(expected) > 1 and max(target * 1.6, shot_count * 64) + 1024 > budget:
        return _render_scene_batches(runner, payload, episode, max_repair_attempts=max_repair_attempts)
    last_error: str | None = None
    attempts = max(0, max_repair_attempts) + 1
    for _ in range(attempts):
        current = dict(payload)
        if last_error:
            current["previous_error"] = last_error
        try:
            data = runner.run("render.episode", current, retry_truncated=len(expected) <= 1)
        except LLMError as exc:
            if not is_length_error(exc) or len(expected) <= 1:
                raise
            return _render_scene_batches(runner, payload, episode, max_repair_attempts=max_repair_attempts)
        scenes = data.get("scenes")
        if not isinstance(scenes, list):
            last_error = "scenes 必须是数组"
            continue
        ids: list[int] = []
        texts: dict[int, str] = {}
        for item in scenes:
            if not isinstance(item, dict):
                last_error = "scenes 的每一项必须是 object"
                break
            try:
                scene_id = int(item.get("scene_id"))
            except (TypeError, ValueError):
                last_error = "scene_id 必须是整数"
                break
            text = str(item.get("text") or "").strip()
            if not text:
                last_error = f"scene {scene_id} 的 text 为空"
                break
            ids.append(scene_id)
            texts[scene_id] = text
        else:
            if len(ids) != len(set(ids)):
                last_error = "scene_id 重复"
            elif set(ids) != set(expected):
                missing = sorted(set(expected) - set(ids))
                extra = sorted(set(ids) - set(expected))
                last_error = f"场景覆盖不完整：缺 {missing}，多 {extra}"
            else:
                label_error = _shot_label_error(episode, texts)
                if label_error:
                    last_error = label_error
                    continue
                data["scenes"] = [
                    {"scene_id": scene_id, "text": texts[scene_id]} for scene_id in expected
                ]
                return data
    raise RenderError(
        f"第 {episode.no} 集渲染失败：{last_error or '未知原因'}",
        details={"episode_no": episode.no, "expected": expected},
    )


def _render_scene_batches(
    runner: TaskRunner, payload: dict[str, Any], episode: EpisodeRow, *, max_repair_attempts: int,
) -> dict[str, Any]:
    original = payload["episode"]
    count = len(episode.scenes)
    middle = count // 2
    previous_tail = payload["previous_tail"]
    scenes = []
    summaries = []
    for start, end in ((0, middle), (middle, count)):
        batch = {**original, "scenes": original["scenes"][start:end]}
        if original.get("target_words"):
            batch["target_words"] = max(1, round(original["target_words"] * (end - start) / count))
        if start == 0:
            batch["cliffhanger"] = ""
        else:
            batch["hook"] = ""
        result = _ask_episode(
            runner, {**payload, "episode": batch, "previous_tail": previous_tail},
            replace(episode, scenes=episode.scenes[start:end]), max_repair_attempts=max_repair_attempts,
        )
        scenes.extend(result["scenes"])
        summaries.append(result["episode_summary"])
        previous_tail = result["scenes"][-1]["text"][-700:]
    return {"scenes": scenes, "episode_summary": "；".join(summaries)[:300]}


def _check_seam(
    runner: TaskRunner,
    episode: EpisodeRow,
    text_by_id: dict[int, str],
    previous_tail: str,
) -> dict[str, Any] | None:
    """检查本集开头是否复述上一集结尾；重复时用 LLM 改写第一场。"""
    if not previous_tail or not episode.scenes:
        return None
    first = episode.scenes[0]
    original = text_by_id[first.id]
    payload = {
        "episode_no": episode.no,
        "previous_tail": previous_tail,
        "first_scene_text": original,
        "scene_summary": first.summary,
    }
    try:
        data = runner.run("render.seam", payload)
    except observe.Cancelled:
        raise
    except Exception as exc:
        return {
            "episode_no": episode.no,
            "status": "error",
            "reason": str(exc),
        }
    duplicate = bool(data.get("duplicate"))
    rewritten = str(data.get("rewritten_text") or "").strip()
    reason = str(data.get("reason") or "").strip()
    info: dict[str, Any] = {
        "episode_no": episode.no,
        "duplicate": duplicate,
        "reason": reason,
    }
    if not duplicate:
        info["status"] = "ok"
        return info
    if not rewritten:
        info["status"] = "duplicate_no_rewrite"
        return info
    if first.shots and _shot_label_error(episode, {**text_by_id, first.id: rewritten}):
        info["status"] = "duplicate_no_rewrite"
        return info
    text_by_id[first.id] = rewritten
    info["status"] = "rewritten"
    return info


def _update_words(db: StoryDB, episode: EpisodeRow, texts: dict[int, str]) -> None:
    with db.transaction():
        for scene in episode.scenes:
            db.execute(
                "UPDATE T3_2_scene SET word_count=? WHERE id=?",
                (count_units(texts[scene.id]), scene.id),
            )


def _story_so_far(entries: Sequence[str]) -> str:
    text = "\n".join(entries)
    if len(text) <= 2000:
        return text
    return "更早前情从略\n" + text[-2000:]


def _write_manifest(path: Path, payload: dict[str, Any]) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _load_manifest(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _cell(value: Any) -> str:
    text = "" if value is None else str(value).strip()
    text = " ".join(text.split())
    return text.replace("|", "\\|") or "—"


def _storyboard_table(episode: EpisodeRow) -> str:
    rows: list[str] = []
    for scene in episode.scenes:
        for shot in scene.shots:
            camera = _cell(shot.camera_mov)
            if shot.camera_zoom:
                camera = f"{camera} / {_cell(shot.camera_zoom)}"
            visual = "；".join(
                part for part in (shot.camera_pos, shot.description) if part
            )
            rows.append(
                f"| {scene.ordinal} | {shot.ordinal} | {shot.time_ms / 1000:.1f}s | "
                f"{_cell(shot.shot_size)} | {_cell(shot.camera_angle)} | {camera} | "
                f"{_cell(visual)} | {_cell(shot.effect)} |"
            )
    if not rows:
        return ""
    return "\n".join(
        [
            "## 分镜表",
            "",
            "| 场次 | 镜号 | 时长 | 景别 | 角度 | 运镜 | 画面 | 备注 |",
            "|---:|---:|---:|---|---|---|---|---|",
            *rows,
        ]
    )


def _prior_story_so_far(
    manuscript: ManuscriptRow, episode: EpisodeRow, summary_by_no: dict[int, str]
) -> str:
    entries: list[str] = []
    for prior in manuscript.episodes:
        if prior.no >= episode.no:
            break
        summary = summary_by_no.get(prior.no) or prior.logline or prior.title
        entries.append(f"第{prior.no}集：{summary}")
    return _story_so_far(entries)


def _previous_tail(manuscript_dir: Path, episode: EpisodeRow) -> str:
    if episode.no <= 1:
        return ""
    path = manuscript_dir / f"ep-{episode.no - 1:02d}.md"
    if not path.exists():
        return ""
    try:
        return path.read_text(encoding="utf-8")[-800:]
    except OSError:
        return ""


def _owns_render_dir(directory: Path, resume_id: str | None) -> bool:
    marker = directory / ".storydb-job"
    return bool(resume_id and marker.is_file() and marker.read_text(encoding="utf-8") == resume_id)


def _render_manuscript(
    db: StoryDB,
    manuscript: ManuscriptRow,
    *,
    out_dir: Path,
    prompt: str,
    runner: TaskRunner,
    options: RenderOptions,
    story_bible: str,
    progress: tuple[int, int],
) -> RenderedManuscript:
    manuscript_dir = out_dir / f"manuscript-{manuscript.id:04d}"
    if not manuscript.episodes:
        raise RenderError("manuscript 没有可渲染的集", details={"manuscript_id": manuscript.id})

    selected: list[EpisodeRow] = list(manuscript.episodes)
    if options.episode_nos is not None:
        wanted = [int(no) for no in options.episode_nos]
        if len(wanted) != len(set(wanted)):
            raise RenderError("episode_nos 不能重复", details={"episode_nos": wanted})
        missing = sorted(set(wanted) - {episode.no for episode in manuscript.episodes})
        if missing:
            raise RenderError(
                "指定的集不存在",
                details={"manuscript_id": manuscript.id, "missing": missing},
            )
        wanted_set = set(wanted)
        selected = [episode for episode in manuscript.episodes if episode.no in wanted_set]
    if not selected:
        raise RenderError("没有可渲染的集", details={"manuscript_id": manuscript.id})

    replay = _owns_render_dir(manuscript_dir, options.resume_id)
    if manuscript_dir.exists() and options.episode_nos is None and not options.overwrite and not replay:
        raise RenderError(
            "目标目录已存在，使用 overwrite=True 重跑",
            details={"dir": str(manuscript_dir)},
        )
    manuscript_dir.mkdir(parents=True, exist_ok=True)

    if options.overwrite:
        if options.episode_nos is None:
            for path in manuscript_dir.glob("ep-*.md"):
                path.unlink()
            (manuscript_dir / "manifest.json").unlink(missing_ok=True)
        else:
            for episode in selected:
                (manuscript_dir / f"ep-{episode.no:02d}.md").unlink(missing_ok=True)

    for episode in selected:
        path = manuscript_dir / f"ep-{episode.no:02d}.md"
        if path.exists() and not options.overwrite and not replay:
            raise RenderError(
                "目标集文件已存在，使用 overwrite=True 重跑",
                details={"dir": str(manuscript_dir), "episode_no": episode.no},
            )

    if options.resume_id and not replay:
        atomic_write_text(manuscript_dir / ".storydb-job", options.resume_id)
    existing = _load_manifest(manuscript_dir / "manifest.json")
    summary_by_no: dict[int, str] = {}
    manifest_episodes: dict[int, dict[str, Any]] = {}
    for item in existing.get("episodes", []):
        if not isinstance(item, dict) or "no" not in item:
            continue
        try:
            no = int(item["no"])
        except (TypeError, ValueError):
            continue
        manifest_episodes[no] = dict(item)
        summary_by_no[no] = str(item.get("summary") or "")
    seam_checks: dict[int, dict[str, Any]] = {}
    for item in existing.get("seam_checks", []):
        if not isinstance(item, dict):
            continue
        try:
            no = int(item.get("episode_no"))
        except (TypeError, ValueError):
            continue
        seam_checks[no] = dict(item)

    rendered: list[RenderedEpisode] = []
    status: str = "ok"
    error: str | None = None

    done, total = progress
    # Prepare SQL context on the owning thread. Only the model calls run in
    # parallel. Publish in order and check each seam against the actual file.
    width = max(1, min(options.max_workers, len(selected)))
    with ThreadPoolExecutor(max_workers=width) as pool:
        pending = {}
        for offset, episode in enumerate(selected):
            observe.emit_phase("撰写章节正文", done=done + offset, total=total,
                               note=f"{manuscript.title} · 第 {episode.no} 章")
            try:
                if not pending:
                    for upcoming in selected[offset:offset + width]:
                        prior = pending.get(upcoming.no - 1)
                        previous_tail = "" if prior else _previous_tail(manuscript_dir, upcoming)
                        payload = build_episode_payload(
                            db, manuscript, upcoming, user_prompt=prompt, story_bible=story_bible,
                            story_so_far=_prior_story_so_far(manuscript, upcoming, summary_by_no),
                            previous_tail=previous_tail, target_words=options.target_words_per_episode,
                        )
                        if prior:
                            preceding = prior[0]
                            payload["上章收尾计划"] = {
                                "悬念": preceding.cliffhanger,
                                "末场": [scene.summary for scene in preceding.scenes[-2:]],
                            }
                        pending[upcoming.no] = (upcoming, pool.submit(
                            _ask_episode, runner, payload, upcoming, max_repair_attempts=options.max_repair_attempts,
                        ))
                data = pending.pop(episode.no)[1].result()
                text_by_id = {
                    int(item["scene_id"]): str(item["text"]).strip()
                    for item in data["scenes"]
                }
                previous_tail = _previous_tail(manuscript_dir, episode) if options.seam_check else ""
                if previous_tail:
                    seam = _check_seam(runner, episode, text_by_id, previous_tail)
                    if seam is not None:
                        seam_checks[episode.no] = seam
                scene_texts = [text_by_id[scene.id] for scene in episode.scenes]
                scene_words = sum(count_units(text) for text in scene_texts)
                body = options.scene_separator.join(scene_texts)
                if options.include_heading:
                    body = f"# 第{episode.no}集 {episode.title}\n\n{body}"
                body = body.rstrip() + "\n"
                if options.include_storyboard:
                    table = _storyboard_table(episode)
                    if table:
                        body = body.rstrip() + "\n\n---\n\n" + table + "\n"
                path = manuscript_dir / f"ep-{episode.no:02d}.md"
                atomic_write_text(path, body)
                _update_words(db, episode, text_by_id)
                summary = _summary(data)
                summary_by_no[episode.no] = summary
                manifest_episodes[episode.no] = {
                    "no": episode.no,
                    "title": episode.title,
                    "file": path.name,
                    "words": scene_words,
                    "scenes": len(episode.scenes),
                    "summary": summary,
                }
                rendered.append(
                    RenderedEpisode(
                        no=episode.no,
                        title=episode.title,
                        path=path,
                        words=scene_words,
                        scene_count=len(episode.scenes),
                    )
                )
            except observe.Cancelled:
                raise
            except Exception as exc:
                if options.fail_fast:
                    raise
                status = "partial" if rendered else "failed"
                error = str(exc)
                break

    total_words = sum(item.words for item in rendered)
    all_episodes = [manifest_episodes[no] for no in sorted(manifest_episodes)]
    manifest_total_words = sum(int(item.get("words") or 0) for item in all_episodes)
    manifest = {
        "manuscript_id": manuscript.id,
        "title": manuscript.title,
        "form": manuscript.form,
        "prompt_hash": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
        "prompt_versions": dict(runner.prompt_versions or {}),
        "model": getattr(runner.llm, "model", None)
        or getattr(runner.llm, "model_override", None),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "status": status,
        "complete": len(all_episodes) == len(manuscript.episodes),
        "requested_episodes": [episode.no for episode in selected],
        "episodes": all_episodes,
        "total_words": manifest_total_words,
        "seam_checks": [seam_checks[no] for no in sorted(seam_checks)],
        "usage": runner.usage.to_dict(),
    }
    _write_manifest(manuscript_dir / "manifest.json", manifest)
    return RenderedManuscript(
        manuscript_id=manuscript.id,
        dir=manuscript_dir,
        status=status,  # type: ignore[arg-type]
        episodes=tuple(rendered),
        total_words=total_words,
        error=error,
    )


def render_db(
    db_path: str | Path,
    manuscript_ids: Sequence[int],
    prompt: str,
    out_dir: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: RenderOptions | None = None,
) -> RenderResult:
    opts = options or RenderOptions()
    ids: list[int] = []
    for value in manuscript_ids:
        try:
            manuscript_id = int(value)
        except (TypeError, ValueError) as exc:
            raise RenderError("manuscript_ids 必须是整数") from exc
        if manuscript_id not in ids:
            ids.append(manuscript_id)
    if not ids:
        raise RenderError("manuscript_ids 不能为空")

    path = Path(db_path).expanduser()
    try:
        db = open_db(path)
    except Exception as exc:
        raise RenderError(f"无法打开 DB：{exc}", details={"path": str(path)}) from exc

    out = Path(out_dir).expanduser()
    if out.exists() and not out.is_dir():
        db.close()
        raise RenderError("输出路径不是目录", details={"path": str(out)})
    out.mkdir(parents=True, exist_ok=True)

    try:
        observe.emit_phase("读取章节编排和故事资料")
        manuscripts = load_manuscripts(db, ids)
        story_bible = build_story_bible(db)
        runner = TaskRunner(
            llm=require_llm(llm),
            prompts=prompts or PromptRegistry(),
            options=opts,  # type: ignore[arg-type]
        )
        for manuscript in manuscripts:
            manuscript_dir = out / f"manuscript-{manuscript.id:04d}"
            if (
                manuscript_dir.exists()
                and opts.episode_nos is None
                and not opts.overwrite
                and not _owns_render_dir(manuscript_dir, opts.resume_id)
            ):
                raise RenderError(
                    "目标目录已存在，使用 overwrite=True 重跑",
                    details={"dir": str(manuscript_dir)},
                )
        rendered: list[RenderedManuscript] = []
        warnings: list[Warning] = []
        wanted = {int(no) for no in opts.episode_nos} if opts.episode_nos is not None else None
        sizes = [sum(wanted is None or episode.no in wanted for episode in manuscript.episodes) for manuscript in manuscripts]
        total = sum(sizes) + 1
        done = 1
        for manuscript, size in zip(manuscripts, sizes):
            try:
                rendered.append(
                    _render_manuscript(
                        db,
                        manuscript,
                        out_dir=out,
                        prompt=prompt,
                        runner=runner,
                        options=opts,
                        story_bible=story_bible,
                        progress=(done, total),
                    )
                )
            except observe.Cancelled:
                raise
            except Exception as exc:
                if opts.fail_fast:
                    raise
                manuscript_dir = out / f"manuscript-{manuscript.id:04d}"
                manuscript_dir.mkdir(parents=True, exist_ok=True)
                rendered.append(
                    RenderedManuscript(
                        manuscript_id=manuscript.id,
                        dir=manuscript_dir,
                        status="failed",
                        episodes=(),
                        total_words=0,
                        error=str(exc),
                    )
                )
                warnings.append(
                    Warning(
                        code="render.manuscript_failed",
                        message=f"manuscript {manuscript.id} 渲染失败：{exc}",
                        context={"manuscript_id": manuscript.id},
                    )
                )
            done += size
        return RenderResult(
            out_dir=out,
            manuscripts=tuple(rendered),
            warnings=tuple(warnings),
            usage=runner.usage,
        )
    finally:
        db.close()


__all__ = ["render_db"]
