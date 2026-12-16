"""视频 → storyDB 管线（P0–P9）。"""
from __future__ import annotations

import json
import logging
import math
import tempfile
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, replace
from hashlib import sha256
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..db import StoryDB
from ..db.persist import persist
from ..extract.journal import CallJournal
from ..extract.model import ManuscriptPlan, EpisodePlan, Prototype
from ..extract.pipeline_v2 import ExtractionPipeline
from ..errors import LLMError, PersistenceError
from ..fsutil import atomic_write_text
from ..extract.runner import TaskRunner, is_batch_error, parallel_map
from ..serve import observe
from ..llm.glm import GLMLLM
from ..prompts import PromptRegistry
from ..source.matter import is_back_matter_heading, is_matter_heading, is_promo_line
from ..types import BuildOptions, VideoBuildOptions, VideoBuildResult, Warning
from .dialogue import collect_cues, cues_in_range, find_external_subtitle
from .media import scan_video
from .models import BeatSpan, CharacterMention, Cue, Probe, SceneSpan, Shot, ShotEvidence
from .probe import probe_video
from .segment import Span, boundary_strength, describe_shot, dp_cut, llm_merge, merge_ranges
from .prototype import apply_chapter_overrides, build_prototype, build_scene_plans, synthetic_source
from .semantics import (
    CHARACTER_FIELDS,
    LOCATION_FIELDS,
    axis_key,
    axis_values,
    beat_attributes,
    entities as extract_entities,
    format_character,
    format_location,
    scene_attributes,
    shot_batch_evidence,
    shot_evidence,
)
from .shots import detect_shots, extract_keyframes, frame_signature
from .vlm import GLMClient, VLMError, VLMRateLimitError
from .write import build_scene_spans, write_scene_beats, write_shots

logger = logging.getLogger("storydb.video")

_LOCATION_ALIASES = {"未知地点": "", "未知": "", "": ""}
_VISION_BATCH_SIZE = 16


def run_video_pipeline(
    video: str | Path,
    db_path: str | Path,
    *,
    llm: Any | None = None,
    vlm: Any | None = None,
    prompts: Any | None = None,
    options: VideoBuildOptions | None = None,
    prototype: bool = False,
) -> VideoBuildResult:
    options = options or VideoBuildOptions()
    started = time.monotonic()
    video_path = Path(video).expanduser().resolve()
    if not video_path.is_file():
        raise FileNotFoundError(f"视频不存在：{video_path}")
    db_target = Path(db_path).expanduser().resolve()
    if db_target.exists() and not options.overwrite:
        raise PersistenceError("目标库已存在")
    work = Path(options.work_dir).expanduser() if options.work_dir else db_target.parent / "work" / video_path.stem
    work.mkdir(parents=True, exist_ok=True)

    observe.emit_phase("读取视频", done=0, total=8)
    probe = _probe_stage(video_path, work, options)
    observe.emit_phase("提取台词", done=1, total=8)
    registry = prompts if prompts is not None else PromptRegistry()
    media = None
    early_evidences: dict[int, ShotEvidence] = {}
    if (not (work / "shots.meta.json").exists() or not options.reuse_cache) and not options.retest_task:
        # Preserve priority for external and embedded subtitle streams.
        use_ocr = not (options.skip_ocr or find_external_subtitle(video_path) or probe.subtitle_streams)
        early_vision = (
            probe.duration_sec >= 300 and not options.skip_vlm and isinstance(vlm, GLMClient)
            and vlm.model.lower().startswith("glm-4.6v")
            and (use_ocr or options.skip_ocr)
        )
        if early_vision:
            media, early_evidences = _scan_with_vision(probe, work, options, vlm, registry, use_ocr=use_ocr)
        else:
            media = scan_video(probe, work, ocr_fps=options.ocr_fps if use_ocr else None)
    if media is None:
        with ThreadPoolExecutor(max_workers=1) as pool:
            shot_future = pool.submit(_shots_stage, video_path, probe, work, options)
            cues, cue_source = _dialogue_stage(video_path, probe, work, options)
            shots = shot_future.result()
    else:
        shots, ocr_cues = media
        _cache_shots(video_path, work, shots)
        if use_ocr:
            cues, cue_source = ocr_cues, "ocr" if ocr_cues else "none"
            _cache_dialogue(video_path, work, options, cues, cue_source)
        else:
            cues, cue_source = _dialogue_stage(video_path, probe, work, options)
    observe.emit_phase("筛选非剧情字幕", done=2, total=8)
    credits_start = next((
        cue.start_ms for cue in cues
        if cue.start_ms >= probe.duration_sec * 800 and is_back_matter_heading(cue.text)
    ), None)
    story_cues = [
        cue for cue in cues
        if (credits_start is None or cue.start_ms < credits_start)
        and not (is_promo_line(cue.text) or is_matter_heading(cue.text)
                 or (cue.speaker and is_matter_heading(cue.speaker)))
    ]
    removed_cues = len(cues) - len(story_cues)
    cues = story_cues
    filter_warnings = []
    if cue_source == "none":
        message = "未检测到字幕，将使用画面和镜头时序"
        observe.emit_warning("video.no_dialogue", message)
        filter_warnings.append(Warning(code="video.no_dialogue", message=message))
    if removed_cues:
        message = f"已筛除 {removed_cues} 条广告、前情提要或鸣谢字幕"
        observe.emit_warning("video.matter_filtered", message, removed=removed_cues)
        filter_warnings.append(Warning(code="video.matter_filtered", message=message, context={"removed": removed_cues}))
    logger.info("台词 %d 条（%s）", len(cues), cue_source)

    observe.emit_phase("识别镜头", done=2, total=8)
    logger.info("镜头 %d 个", len(shots))

    model_inputs = [
        observe.job_skills(), _file_identity(video_path), registry.versions(),
        [(shot.start_ms, shot.end_ms) for shot in shots], [asdict(cue) for cue in cues],
    ]
    if llm is not None and options.use_llm:
        cache_key = getattr(llm, "cache_key", None)
        model_inputs.append(cache_key("video.beats") if callable(cache_key) else type(llm).__qualname__)
    if not options.skip_vlm:
        model_inputs.append([
            getattr(vlm, "base_url", options.vlm_base_url), getattr(vlm, "models", options.vlm_model),
            getattr(vlm, "provider", None), getattr(vlm, "reasoning", None),
        ])
    # Keep media preprocessing shareable; model stages depend on the selected setup.
    fingerprint = sha256(json.dumps(model_inputs, ensure_ascii=False).encode()).hexdigest()
    model_work = work / "models" / fingerprint
    model_work.mkdir(parents=True, exist_ok=True)
    observe.emit_phase("分析画面内容", done=0, total=len(shots))
    evidences = _vision_stage(model_work, shots, cues, options, client=vlm, registry=registry, initial=early_evidences)
    logger.info("视觉证据 %d 条", sum(1 for item in evidences.values() if item.description))

    # Vision can resume with more evidence. Keep downstream caches tied to what the passes actually saw.
    analysis_inputs = {
        "version": 4 if options.compact_import else 2,
        "shots": [(shot.start_ms, shot.end_ms) for shot in shots],
        "evidence": [asdict(evidences[shot.index]) for shot in shots],
        "cues": [asdict(cue) for cue in cues],
        "segmentation": [options.scene_threshold, options.scene_penalty, options.beat_threshold, options.beat_penalty],
    }
    analysis_id = sha256(json.dumps(analysis_inputs, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    analysis_work = model_work / "analysis" / analysis_id
    analysis_work.mkdir(parents=True, exist_ok=True)
    missing_vision = sum(evidences[shot.index] == ShotEvidence() for shot in shots) if not options.skip_vlm else 0
    vision_warnings = [
        Warning(code="video.vision", message=f"{missing_vision}/{len(shots)} 个镜头缺少视觉证据，已保留台词和时序",
                context={"failed": missing_vision, "total": len(shots)})
    ] if missing_vision else []

    llm = llm if options.use_llm else None
    runner = (
        TaskRunner(llm, registry, options, journal=CallJournal(model_work))
        if llm is not None
        else None
    )
    observe.emit_phase("划分场景", done=4, total=8)
    scene_spans = _scene_stage(shots, evidences, cues, runner, options, work=analysis_work)
    logger.info("场 %d 个", len(scene_spans))

    observe.emit_phase("提取关键情节", done=5, total=8)
    beat_spans = _beat_stage(scene_spans, shots, evidences, runner, options, work=analysis_work, cues=cues)
    logger.info("拍 %d 个", len(beat_spans))

    manuscript_title = options.manuscript_title or video_path.stem
    observe.emit_phase("整理故事资料")
    if llm is not None and options.use_llm:
        entity_data = _entity_stage(beat_spans, scene_spans, shots, evidences, cues, runner, work=analysis_work, options=options)
        logger.info("实体图 %d 个实体 / %d 条关系", len(entity_data.get("entities") or []), len(entity_data.get("relations") or []))
        video_prototype, source, refine_warnings = _refine_stage(
            entity_data, beat_spans, scene_spans, manuscript_title, options, llm, prompts
        )
    else:
        entity_data = _heuristic_entity_graph(beat_spans, scene_spans, shots, evidences, cues)
        video_prototype, source, refine_warnings = _fallback_prototype(
            entity_data, beat_spans, scene_spans, manuscript_title, options
        )
    observe.emit_phase("保存故事库", done=7, total=8)
    observe.begin_commit(str(db_target))
    counts = _write_stage(
        db_target,
        video_path,
        shots,
        evidences,
        scene_spans,
        beat_spans,
        video_prototype,
        source,
        options,
        prototype_only=prototype, cues=cues,
    )
    elapsed = round(time.monotonic() - started, 1)
    artifacts = {
        "work_dir": work,
        "probe": work / "probe.json",
        "cues": work / "cues.jsonl",
        "shots": work / "shots.json",
        "scenes": analysis_work / "scenes.json",
        "beats": analysis_work / "beats.json",
    }
    warnings = (*filter_warnings, *vision_warnings, *counts.get("warnings", ()), *refine_warnings)
    return VideoBuildResult(
        db_path=db_target,
        manuscript_id=counts["manuscript_id"],
        episode_id=counts["episode_id"],
        scenes=counts["scenes"],
        shots=counts["shots"],
        beats=counts["beats"],
        entities=counts["entities"],
        cues=len(cues),
        cue_source=cue_source,
        warnings=warnings,
        artifacts=artifacts,
        elapsed_sec=elapsed,
    )


# ---------------------------------------------------------------- stages
def _file_identity(path: Path | None) -> list[str | int] | None:
    if path is None:
        return None
    stat = path.stat()
    return [str(path.resolve()), stat.st_size, stat.st_mtime_ns]


def _read_cache(path: Path, enabled: bool) -> Any:
    if enabled:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
    return None


def _probe_stage(video: Path, work: Path, options: VideoBuildOptions) -> Probe:
    cached = work / "probe.json"
    identity = _file_identity(video)
    data = _read_cache(cached, options.reuse_cache and not _retest(options, "probe"))
    if isinstance(data, dict) and data.get("source_identity") == identity:
        return Probe(
            path=Path(data["path"]),
            duration_sec=float(data["duration_sec"]),
            fps=float(data["fps"]),
            width=int(data["width"]),
            height=int(data["height"]),
            has_audio=bool(data["has_audio"]),
            subtitle_streams=tuple(data.get("subtitle_streams") or ()),
            rotation=int(data.get("rotation") or 0),
            container=str(data.get("container") or ""),
        )
    probe = probe_video(video)
    atomic_write_text(
        cached,
        json.dumps(
            {
                "source_identity": identity,
                "path": str(probe.path),
                "duration_sec": probe.duration_sec,
                "fps": probe.fps,
                "width": probe.width,
                "height": probe.height,
                "has_audio": probe.has_audio,
                "subtitle_streams": list(probe.subtitle_streams),
                "rotation": probe.rotation,
                "container": probe.container,
                "portrait": probe.portrait,
            },
            ensure_ascii=False,
            indent=2,
        ),
    )
    logger.info(
        "探测：%ss %.1ffps %dx%d 音轨=%s 字幕轨=%s",
        probe.duration_sec, probe.fps, probe.width, probe.height, probe.has_audio, probe.subtitle_streams,
    )
    return probe


def _dialogue_stage(video: Path, probe: Probe, work: Path, options: VideoBuildOptions) -> tuple[list[Cue], str]:
    path = work / "cues.jsonl"
    meta = work / "cues.meta.json"
    identity = [_file_identity(video), _file_identity(find_external_subtitle(video)), options.skip_ocr, options.ocr_fps]
    cached = _read_cache(meta, options.reuse_cache and not _retest(options, "dialogue"))
    if isinstance(cached, dict) and cached.get("identity") == identity:
        try:
            cues = [Cue(**json.loads(line)) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
            return cues, str(cached["source"])
        except (OSError, KeyError, ValueError, TypeError):
            logger.warning("字幕缓存无法读取，重新提取")
    cues, source = collect_cues(video, probe, ocr_fps=options.ocr_fps, allow_ocr=not options.skip_ocr)
    _cache_dialogue(video, work, options, cues, source)
    return cues, source


def _cache_dialogue(video, work, options, cues, source):
    identity = [_file_identity(video), _file_identity(find_external_subtitle(video)), options.skip_ocr, options.ocr_fps]
    atomic_write_text(work / "cues.jsonl", "\n".join(json.dumps(asdict(cue), ensure_ascii=False) for cue in cues))
    atomic_write_text(work / "cues.meta.json", json.dumps({"source": source, "identity": identity}, ensure_ascii=False))


def _shots_stage(video: Path, probe: Probe, work: Path, options: VideoBuildOptions) -> list[Shot]:
    path = work / "shots.json"
    identity = _file_identity(video)
    cached = _read_cache(work / "shots.meta.json", options.reuse_cache and not _retest(options, "shots"))
    if cached == identity:
        try:
            shots = [Shot(**item) for item in json.loads(path.read_text(encoding="utf-8"))]
            if shots and all(not shot.keyframe or Path(shot.keyframe).is_file() for shot in shots):
                return shots
        except (OSError, TypeError, ValueError):
            logger.warning("镜头缓存无法读取，重新识别")
    shots = detect_shots(video, probe)
    shots = extract_keyframes(video, shots, work / "keyframes")
    _cache_shots(video, work, shots)
    return shots


def _cache_shots(video, work, shots):
    atomic_write_text(work / "shots.json", json.dumps([asdict(shot) for shot in shots], ensure_ascii=False))
    atomic_write_text(work / "shots.meta.json", json.dumps(_file_identity(video)))


def _scan_with_vision(
    probe: Probe, work: Path, options: VideoBuildOptions, client: GLMClient, registry: PromptRegistry,
    *, use_ocr: bool,
) -> tuple[tuple[list[Shot], list[Cue]] | None, dict[int, ShotEvidence]]:
    # Decode independently while the previous chunks use the network.
    parallel_chunks = min(4, max(1, options.max_workers // 3))
    vision_options = replace(options, max_workers=max(1, min(3, options.max_workers // parallel_chunks)))
    with tempfile.TemporaryDirectory(dir=work, prefix="early-vision-") as scratch:
        with ThreadPoolExecutor(max_workers=parallel_chunks) as pool:
            futures = []
            pending: list[Shot] = []
            latest_cues: list[Cue] = []
            group_size = _VISION_BATCH_SIZE * vision_options.max_workers

            def submit(shots: list[Shot]) -> None:
                story_cues = [
                    cue for cue in latest_cues
                    if not (is_promo_line(cue.text) or is_matter_heading(cue.text)
                            or (cue.speaker and is_matter_heading(cue.speaker)))
                ]
                futures.append(pool.submit(
                    _vision_stage, Path(scratch) / str(shots[0].index), shots, story_cues,
                    vision_options, client=client, registry=registry, show_progress=False,
                ))

            def enqueue(shots: list[Shot], cues: list[Cue]) -> None:
                nonlocal latest_cues
                latest_cues = cues
                pending.extend(shots)
                while len(pending) >= group_size:
                    submit(pending[:group_size])
                    del pending[:group_size]

            media = scan_video(probe, work, ocr_fps=options.ocr_fps if use_ocr else None, on_shots=enqueue)
            if media is not None and pending:
                submit(pending)
            evidence = {}
            for future in futures:
                try:
                    result = future.result()
                except VLMError:
                    # The regular stage retries any missing shots with the full context.
                    continue
                evidence.update((index, row) for index, row in result.items() if row != ShotEvidence())
    return media, evidence if media is not None else {}


def _vision_stage(
    work: Path,
    shots: Sequence[Shot],
    cues: Sequence[Cue],
    options: VideoBuildOptions,
    *,
    client: Any | None = None,
    registry: PromptRegistry | None = None,
    initial: Mapping[int, ShotEvidence] | None = None,
    show_progress: bool = True,
) -> dict[int, ShotEvidence]:
    directory = work / "shot-evidence"
    directory.mkdir(parents=True, exist_ok=True)
    evidences: dict[int, ShotEvidence] = {}
    pending: list[Shot] = []
    retest_vision = _retest(options, "vision")
    only_shot = _scope(options).get("shot")
    for shot in shots:
        path = directory / f"shot-{shot.index + 1:04d}.json"
        forced = retest_vision and (only_shot is None or str(shot.index + 1) == only_shot)
        if options.reuse_cache and path.is_file() and not forced:
            try:
                evidences[shot.index] = _evidence_from_cache(json.loads(path.read_text(encoding="utf-8")))
                continue
            except (AttributeError, OSError, TypeError, ValueError):
                logger.warning("镜头 %d 的缓存无法读取，将重新分析", shot.index + 1)
        if initial is not None and shot.index in initial:
            evidence = initial[shot.index]
            evidences[shot.index] = evidence
            atomic_write_text(path, json.dumps(asdict(evidence), ensure_ascii=False, default=_json_default))
        else:
            pending.append(shot)
    if not pending:
        return evidences
    if options.skip_vlm:
        for shot in pending:
            evidences[shot.index] = ShotEvidence()
        return evidences
    if client is None:
        if not (options.glm_api_key and options.vlm_base_url and options.vlm_model):
            raise VLMError("请通过接口提供 VLM 地址、模型和密钥")
        client = GLMClient(options.glm_api_key, base_url=options.vlm_base_url, model=options.vlm_model)
    native = not isinstance(client, GLMClient)
    vlm_runner = TaskRunner(GLMLLM(client, retry_rate_limits=False), registry or PromptRegistry(), options)

    saved: set[int] = set()

    def save(shot: Shot, evidence: ShotEvidence) -> None:
        atomic_write_text(
            directory / f"shot-{shot.index + 1:04d}.json",
            json.dumps(asdict(evidence), ensure_ascii=False, default=_json_default),
        )
        saved.add(shot.index)

    def work_one(shot: Shot) -> ShotEvidence:
        dialogue = " / ".join(cue.text for cue in cues_in_range(cues, shot.start_ms, shot.end_ms))
        if native:
            evidence = client.shot_evidence(shot.keyframe or "", duration_ms=shot.duration_ms, dialogue=dialogue)
        else:
            evidence = shot_evidence(
                vlm_runner,
                shot.keyframe or "",
                duration_ms=shot.duration_ms,
                dialogue=dialogue,
            )
        save(shot, evidence)
        return evidence

    def inspect(shot: Shot) -> tuple[Shot, ShotEvidence | Exception]:
        try:
            return shot, work_one(shot)
        except observe.Cancelled:
            raise
        except Exception as exc:
            return shot, exc

    def inspect_batch(group: Sequence[Shot]) -> list[tuple[Shot, ShotEvidence | Exception | None]]:
        if len(group) == 1:
            return [inspect(group[0])]
        try:
            rows = shot_batch_evidence(vlm_runner, group, cues)
        except observe.Cancelled:
            raise
        except LLMError as exc:
            if not is_batch_error(exc):
                return [(shot, exc) for shot in group]
            middle = len(group) // 2
            return inspect_batch(group[:middle]) + inspect_batch(group[middle:])
        except (OSError, ValueError):
            return [inspect(shot) for shot in group]
        complete = []
        for shot in group:
            row = rows.get(shot.index)
            if row is not None:
                save(shot, row)
            complete.append((shot, row))
        return complete

    group_size = _VISION_BATCH_SIZE if not native and client.model.lower().startswith("glm-4.6v") else 1
    if options.compact_import and not native and group_size == 1:
        group_size = 8
    remaining = deque(pending)
    failures: list[tuple[Shot, Exception]] = []
    max_workers = max(1, min(options.max_workers, 4 if native else 12))
    workers = 1 if group_size == 1 else max_workers
    worker_limit = max_workers
    rate_retries = 0
    while remaining:
        # Keep slots occupied across uneven batch latencies. Single-shot clients
        # retain the gradual ramp-up and serial retry behavior.
        count = min(workers, len(remaining)) if group_size == 1 else len(remaining)
        batch = [remaining.popleft() for _ in range(count)]
        rate_limited: list[tuple[Shot, Exception]] = []
        groups = [batch[i:i + group_size] for i in range(0, len(batch), group_size)]
        saved.clear()

        def progress(done, total):
            if total > 1 and show_progress:
                # Groups finish out of order. Count only saved evidence, including partial batches.
                observe.emit_phase("分析画面内容", done=len(evidences) + len(saved), total=len(shots),
                                   note=f"本轮已处理 {done}/{total} 批镜头")

        results = parallel_map(inspect_batch, groups, workers=workers, progress=progress)
        for shot, result in (item for group in results for item in group):
            if result is None:
                remaining.append(shot)
            elif isinstance(result, ShotEvidence):
                evidences[shot.index] = result
            elif isinstance(result, LLMError) and result.details.get("status") == 429:
                rate_limited.append((shot, result))
            elif isinstance(result, LLMError) and result.details.get("status") in {401, 403}:
                raise VLMError("视觉模型认证失败，请检查模型设置中的密钥和访问权限", details=result.details) from result
            else:
                failures.append((shot, result))
        if not evidences and not rate_limited and len(failures) >= 3:
            raise VLMError(
                "视觉模型未返回可用的镜头证据，请检查模型设置",
                details={"failed": len(failures)},
            ) from failures[0][1]

        if rate_limited:
            if native or len(rate_limited) == len(batch):
                worker_limit = 1 if native else max(1, workers // 2)
            workers = worker_limit
            rate_retries = rate_retries + 1 if len(rate_limited) == len(batch) or native else 1
            remaining.extendleft(shot for shot, _ in reversed(rate_limited))
            cause = rate_limited[0][1]
            details = dict(getattr(cause, "details", {}))
            retry_after = max(item.details.get("retry_after", 0) for _, item in rate_limited)
            if rate_retries > 3 or retry_after > 60:
                model = getattr(client, "model", "") or "当前模型"
                raise VLMRateLimitError(
                    f"视觉模型 {model} 持续限流（HTTP 429）。已缓存 {len(evidences)}/{len(shots)} 个镜头；稍后重试或在故事设置中选择可用的视觉模型。",
                    details={**details, "cached_shots": len(evidences), "total_shots": len(shots)},
                ) from cause
            delay = max(retry_after, 2 ** rate_retries)
            retry_mode = "串行重试" if workers == 1 or len(remaining) <= group_size else "重试"
            if show_progress:
                observe.emit_phase("分析画面内容", done=len(evidences), total=len(shots),
                                   note=f"已完成 {len(evidences)}/{len(shots)} 镜，视觉模型限流，{delay} 秒后{retry_mode}")
            time.sleep(delay)
        else:
            rate_retries = 0
            workers = worker_limit if evidences else 1
            if remaining and show_progress:
                observe.emit_phase("分析画面内容", done=len(evidences), total=len(shots), note=f"已分析 {len(evidences)}/{len(shots)} 镜")

    if not evidences and failures:
        raise VLMError("视觉模型未返回可用的镜头证据，请检查模型设置后重试", details={"failed": len(failures)}) from failures[0][1]
    if failures:
        message = f"{len(failures)}/{len(shots)} 个镜头缺少视觉证据，已保留台词和时序"
        logger.warning("%s（首个错误：%s）", message, failures[0][1])
        observe.emit_warning("video.vision", message, failed=len(failures), total=len(shots))
        for shot, _ in failures:
            evidences[shot.index] = ShotEvidence()
    return evidences


def _sparse_vision(shots: Sequence[Shot], evidences: Mapping[int, ShotEvidence]) -> bool:
    covered = sum(bool(e.description or e.location_name or e.characters) for e in evidences.values())
    return covered * 2 < len(shots)


def _limit_spans(spans: Sequence[Span], times: Sequence[tuple[int, int]], limit_ms: int,
                 *, max_items: int = 40) -> list[Span]:
    """Keep requests bounded for both long takes and rapid cuts."""
    result = []
    for span in spans:
        start = span.start
        for index in range(start + 1, span.end + 1):
            if index - start >= max_items or times[index][1] - times[start][0] > limit_ms:
                result.append(Span(start, index - 1))
                start = index
        result.append(Span(start, span.end))
    return result


def _scene_stage(
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
    cues: Sequence[Cue],
    runner: TaskRunner | None,
    options: VideoBuildOptions,
    *,
    work: Path,
) -> list[SceneSpan]:
    cache = _cache_path(work, "scenes.json")
    if cache is not None and cache.is_file() and not _retest(options, "scene"):
        return _load_spans(cache, SceneSpan)
    if len(shots) == 1:
        spans = [Span(0, 0)]
    else:
        signatures = [frame_signature(shot.keyframe) for shot in shots]
        boundaries = [_shot_boundary(shots, evidences, cues, index, signatures) for index in range(len(shots) - 1)]
        spans = dp_cut(len(shots), boundaries, threshold=options.scene_threshold, penalty=options.scene_penalty)
        sparse = _sparse_vision(shots, evidences)
        times = [(shot.start_ms, shot.end_ms) for shot in shots]
        limit = 30_000 if sparse else 180_000
        spans = _limit_spans(spans, times, limit)
        if runner is not None and len(spans) > 1:
            descriptions = [
                _span_description(shots, evidences, cues, span, f"场{i}")
                for i, span in enumerate(spans)
            ]
            try:
                merges = llm_merge(runner, descriptions, kind="scene", label="场")
                spans = merge_ranges(spans, merges)
                spans = _limit_spans(spans, times, limit)
            except observe.Cancelled:
                raise
            except Exception as exc:
                logger.warning("场合并判断失败，保留 DP 结果：%s", exc)
    spans = _fill_scene_attrs(spans, shots, evidences, cues, runner, options)
    _save_spans(cache, spans)
    return spans


def _beat_stage(
    scenes: Sequence[SceneSpan],
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
    runner: TaskRunner | None,
    options: VideoBuildOptions,
    *,
    work: Path,
    cues: Sequence[Cue] = (),
) -> list[BeatSpan]:
    cache = _cache_path(work, "beats.json")
    if cache is not None and cache.is_file() and not _retest(options, "beat"):
        cached = _load_spans(cache, BeatSpan)
        if all(0 <= beat.scene_start <= beat.scene_end < len(scenes) for beat in cached):
            return cached
        logger.info("拍缓存与场数不匹配，重新聚拍")
    if len(scenes) <= 1:
        spans = [Span(0, len(scenes) - 1)]
    else:
        boundaries = []
        times = [(shots[scene.shot_start].start_ms, shots[scene.shot_end].end_ms) for scene in scenes]
        for index in range(len(scenes) - 1):
            left, right = scenes[index], scenes[index + 1]
            left_cast = _scene_cast(left, evidences)
            right_cast = _scene_cast(right, evidences)
            boundaries.append(
                boundary_strength(
                    location_changed=bool(left.location_name and right.location_name
                                          and _norm_location(left.location_name) != _norm_location(right.location_name)),
                    cast_jaccard=_jaccard(left_cast, right_cast),
                    time_changed=bool(left.time_of_day and right.time_of_day and left.time_of_day != right.time_of_day),
                    visual_distance=0.0,
                    silence_ms=_silence_around(cues, times[index][1]),
                )
            )
        spans = dp_cut(len(scenes), boundaries, threshold=options.beat_threshold, penalty=options.beat_penalty)
        sparse = _sparse_vision(shots, evidences)
        limit = 45_000 if sparse else 240_000
        if len(spans) == 1 and times[-1][1] - times[0][0] > 45_000:
            # Give the judge scene summaries even when heuristic scores alone cannot find a boundary.
            spans = [Span(index, index) for index in range(len(scenes))]
        spans = _limit_spans(spans, times, limit, max_items=20)
        if runner is not None and len(spans) > 1:
            descriptions = [
                f"场 {span.start}-{span.end}；地点 {scenes[span.start].location_name or '未知'}；"
                f"人物 {'、'.join(sorted(_scene_cast(scenes[span.start], evidences))) or '未识别'}；"
                f"摘要 {' / '.join(scene.summary for scene in scenes[span.start:span.end + 1] if scene.summary)[:480]}"
                for span in spans
            ]
            try:
                merges = llm_merge(runner, descriptions, kind="beat", label="拍")
                spans = merge_ranges(spans, merges)
                spans = _limit_spans(spans, times, limit, max_items=20)
            except observe.Cancelled:
                raise
            except Exception as exc:
                logger.warning("拍合并判断失败，保留 DP 结果：%s", exc)
    raw = [(span.start, span.end) for span in spans]
    beats = [
        BeatSpan(index=index, scene_start=start, scene_end=end)
        for index, (start, end) in enumerate(raw)
    ]
    beats = _fill_beat_attrs(beats, scenes, shots, evidences, runner, options)
    _save_spans(cache, beats)
    return beats


def _entity_stage(
    beats: Sequence[BeatSpan],
    scenes: Sequence[SceneSpan],
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
    cues: Sequence[Cue],
    runner: TaskRunner | None,
    *,
    work: Path,
    options: VideoBuildOptions,
) -> dict[str, Any]:
    """按拍分批抽实体图；输出 entities/relations/beat_entities/batch_count。"""
    cache = _cache_path(work, "entities.json")
    if cache is not None and cache.is_file() and not _retest(options, "entity"):
        return json.loads(cache.read_text(encoding="utf-8"))
    graph: dict[str, Any] = {"entities": [], "relations": [], "beat_entities": [], "batch_count": 1}
    batch_size = max(1, int(options.beat_batch or 20))
    chunks = [list(range(start, min(start + batch_size, len(beats)))) for start in range(0, len(beats), batch_size)]
    graph["batch_count"] = max(1, len(chunks))
    def extract_batch(indexes: list[int]):
        if options.compact_import:
            payload = _entity_digest(beats, scenes, shots, evidences, cues, indexes)
        else:
            payload = _entity_payload(beats, scenes, shots, evidences, cues, indexes)
        try:
            result = extract_entities(runner, payload) if runner is not None else {}
        except LLMError as exc:
            if is_batch_error(exc) and len(indexes) > 1:
                middle = len(indexes) // 2
                return extract_batch(indexes[:middle]) + extract_batch(indexes[middle:])
            observe.emit_warning("video.entities", f"使用已有镜头证据补齐实体：{exc}", beats=indexes)
            result = None
        return [(indexes, result)]

    batches = parallel_map(extract_batch, chunks, workers=options.max_workers,
                           progress=lambda done, total: observe.emit_phase("整理故事资料", done=done, total=total))
    results = [item for batch in batches for item in batch]
    graph["batch_count"] = max(1, len(results))
    for batch_index, (indexes, result) in enumerate(results):
        _merge_entity_graph(graph, _normalize_entity_graph(result or {}, batch_index=batch_index, beats=beats, indexes=indexes))
    _augment_entity_graph(graph, beats, scenes, shots, evidences, cues)
    _normalize_entity_importance(graph)
    if cache is not None and all(result is not None for _, result in results):
        atomic_write_text(cache, json.dumps(graph, ensure_ascii=False, indent=2))
    return graph


def _entity_digest(beats, scenes, shots, evidences, cues, indexes):
    """Send narrative and names once per beat. Full visual axes stay in _augment_entity_graph."""
    rows = []
    for i in indexes:
        beat = beats[i]
        group = scenes[beat.scene_start:beat.scene_end + 1]
        people, places = {}, {}
        for scene in group:
            if scene.location_name:
                places[scene.location_name] = None
            for j in range(scene.shot_start, scene.shot_end + 1):
                ev = evidences.get(j)
                if ev:
                    people.update(dict.fromkeys(m.name for m in ev.characters if m.name))
                    if ev.location_name:
                        places[ev.location_name] = None
        start, end = shots[group[0].shot_start].start_ms, shots[group[-1].shot_end].end_ms
        lines = [f"{c.speaker}：{c.text}" if c.speaker else c.text for c in cues_in_range(cues, start, end)]
        summary = beat.summary or " / ".join(scene.summary for scene in group if scene.summary)
        rows.append({"key": f"b{i}", "summary": summary, "characters": list(people),
                     "locations": list(places), "dialogue": lines})
    return {"beats": rows}


def _entity_payload(
    beats: Sequence[BeatSpan],
    scenes: Sequence[SceneSpan],
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
    cues: Sequence[Cue],
    indexes: Sequence[int],
) -> dict[str, Any]:
    characters: dict[str, dict[str, Any]] = {}
    locations: dict[str, dict[str, Any]] = {}
    items: list[dict[str, Any]] = []
    for index in indexes:
        beat = beats[index]
        beat_scenes: list[dict[str, Any]] = []
        beat_shots: list[dict[str, Any]] = []
        dialogue: list[str] = []
        for scene_index in range(beat.scene_start, beat.scene_end + 1):
            scene = scenes[scene_index]
            beat_scenes.append(
                {
                    "index": scene_index,
                    "slugline": scene.slugline,
                    "summary": scene.summary,
                    "location": scene.location_name,
                    "time_of_day": scene.time_of_day,
                }
            )
            for shot_index in range(scene.shot_start, scene.shot_end + 1):
                evidence = evidences.get(shot_index) or ShotEvidence()
                location = evidence.raw.get("location") if isinstance(evidence.raw, Mapping) else None
                beat_shots.append(
                    {
                        "shot": shot_index + 1,
                        "description": evidence.description,
                        "characters": [mention.name for mention in evidence.characters if mention.name],
                        "character_axes": [
                            {
                                "name": mention.name,
                                "appearance": dict(mention.appearance or {}),
                                "emotion": str(mention.emotion or ""),
                            }
                            for mention in evidence.characters
                            if mention.name
                        ],
                        "location": evidence.location_name,
                        "location_attributes": location if isinstance(location, Mapping) else {},
                    }
                )
                for mention in evidence.characters:
                    if not mention.name:
                        continue
                    item = characters.setdefault(
                        mention.name,
                        {"name": mention.name, "appearance": {}, "emotion": "", "mentions": 0},
                    )
                    if mention.appearance:
                        item["appearance"] = dict(mention.appearance)
                    if mention.emotion:
                        item["emotion"] = str(mention.emotion)
                    item["mentions"] = int(item["mentions"]) + 1
                if evidence.location_name:
                    item = locations.setdefault(
                        evidence.location_name,
                        {"name": evidence.location_name, "attributes": {}, "mentions": 0},
                    )
                    if isinstance(location, Mapping):
                        item["attributes"].update({str(k): v for k, v in location.items() if v})
                    item["mentions"] = int(item["mentions"]) + 1
                for cue in cues_in_range(cues, shots[shot_index].start_ms, shots[shot_index].end_ms):
                    if cue.text:
                        dialogue.append(cue.text)
        if beat.location_name:
            locations.setdefault(beat.location_name, {"name": beat.location_name, "attributes": {}, "mentions": 0})
        items.append(
            {
                "key": f"b{index}",
                "index": index,
                "title": beat.title,
                "summary": beat.summary,
                "function_tag": beat.function_tag,
                "goal": beat.goal,
                "obstacle": beat.obstacle,
                "outcome": beat.outcome,
                "location": beat.location_name,
                "pov": beat.pov,
                "scenes": beat_scenes,
                "shots": beat_shots,
                "dialogue": list(dict.fromkeys(dialogue))[:16],
            }
        )
    return {
        "beats": items,
        "characters": list(characters.values()),
        "locations": list(locations.values()),
    }


def _normalize_entity_graph(
    data: Mapping[str, Any],
    *,
    batch_index: int,
    beats: Sequence[BeatSpan],
    indexes: Sequence[int],
) -> dict[str, Any]:
    prefix = f"p{batch_index}:"
    raw_entities = [item for item in (data.get("entities") or []) if isinstance(item, Mapping)]
    if not raw_entities:
        for item in data.get("characters") or []:
            if isinstance(item, Mapping) and item.get("name"):
                raw_entities.append({**dict(item), "kind": "character"})
        for item in data.get("locations") or []:
            if isinstance(item, Mapping) and item.get("name"):
                raw_entities.append({**dict(item), "kind": "location"})
    key_map: dict[str, str] = {}
    name_map: dict[str, str] = {}
    entities: list[dict[str, Any]] = []
    for position, item in enumerate(raw_entities):
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        raw_key = str(item.get("key") or f"e{position + 1}")
        key = raw_key if raw_key.startswith(prefix) else f"{prefix}{raw_key}"
        kind = str(item.get("kind") or "other").strip()
        if kind not in {"character", "location", "faction", "item", "concept", "organization", "creature", "event", "other"}:
            kind = "other"
        aliases: list[dict[str, str]] = []
        for alias in item.get("aliases") or []:
            if isinstance(alias, str):
                aliases.append({"alias": alias, "type": "", "from": ""})
            elif isinstance(alias, Mapping):
                aliases.append(
                    {
                        "alias": str(alias.get("alias") or "").strip(),
                        "type": str(alias.get("type") or "").strip(),
                        "from": str(alias.get("from") or "").strip(),
                    }
                )
        entities.append(
            {
                "key": key,
                "kind": kind,
                "name": name,
                "description": str(item.get("description") or "").strip(),
                "importance": _int(item.get("importance"), 3),
                "role": str(item.get("role") or "").strip(),
                "profile": dict(item.get("profile") or {}) if isinstance(item.get("profile"), Mapping) else {},
                "aliases": aliases,
            }
        )
        key_map[raw_key] = key
        name_map[_norm_name(name)] = key
    for item in entities:
        for alias in item["aliases"]:
            raw_from = alias.get("from") or ""
            alias["from"] = key_map.get(raw_from) or name_map.get(_norm_name(raw_from)) or ""
    relations: list[dict[str, Any]] = []
    for position, item in enumerate(data.get("relations") or []):
        if not isinstance(item, Mapping):
            continue
        source = str(item.get("from") or "").strip()
        target = str(item.get("to") or "").strip()
        source_key = key_map.get(source) or name_map.get(_norm_name(source))
        target_key = key_map.get(target) or name_map.get(_norm_name(target))
        if not source_key or not target_key or source_key == target_key:
            continue
        relations.append(
            {
                "key": f"{prefix}r{position + 1}",
                "from": source_key,
                "to": target_key,
                "kind": str(item.get("kind") or "其他").strip() or "其他",
                "label": str(item.get("label") or "").strip(),
                "directed": bool(item.get("directed", True)),
                "strength": _int(item.get("strength"), 3),
                "publicity": str(item.get("publicity") or "public"),
                "description": str(item.get("description") or "").strip(),
            }
        )
    beat_keys = {f"b{index}": f"b{index}" for index in indexes}
    beat_entities: list[dict[str, Any]] = []
    for item in data.get("beat_entities") or []:
        if not isinstance(item, Mapping):
            continue
        beat_key = str(item.get("beat") or "")
        entity_key = str(item.get("entity") or "")
        entity_key = key_map.get(entity_key) or name_map.get(_norm_name(entity_key))
        if beat_key not in beat_keys or not entity_key:
            continue
        beat_entities.append(
            {
                "beat": beat_key,
                "entity": entity_key,
                "role": str(item.get("role") or "actor"),
                # 先保留 LLM 原始结构（对象或旧版自由文本），_augment 阶段补齐轴并格式化。
                "appearance": item.get("appearance") or "",
                "emotion": item.get("emotion") or "",
            }
        )
    return {"entities": entities, "relations": relations, "beat_entities": beat_entities}


def _merge_entity_graph(target: dict[str, Any], data: Mapping[str, Any]) -> None:
    seen = {item["key"] for item in target["entities"]}
    for item in data.get("entities") or []:
        if item["key"] not in seen:
            target["entities"].append(dict(item))
            seen.add(item["key"])
    target["relations"].extend(dict(item) for item in data.get("relations") or [])
    target["beat_entities"].extend(dict(item) for item in data.get("beat_entities") or [])


def _augment_entity_graph(
    graph: dict[str, Any],
    beats: Sequence[BeatSpan],
    scenes: Sequence[SceneSpan],
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
    cues: Sequence[Cue],
) -> None:
    by_name = {_norm_name(item["name"]): item for item in graph["entities"] if item.get("name")}
    # 1) 补地点：场/视觉里出现但实体图漏掉的。
    for index, beat in enumerate(beats):
        for scene_index in range(beat.scene_start, beat.scene_end + 1):
            scene = scenes[scene_index]
            name = (scene.location_name or "").strip()
            if not name or _norm_name(name) in by_name:
                continue
            key = f"loc:{len(graph['entities']) + 1}"
            item = {
                "key": key,
                "kind": "location",
                "name": name,
                "description": scene.summary or f"{scene.slugline or name}",
                "importance": 3,
                "role": "",
                "profile": {
                    "geography": scene.slugline or "",
                    "atmosphere": scene.summary or "",
                },
                "aliases": [],
            }
            graph["entities"].append(item)
            by_name[_norm_name(name)] = item
    # 2) 补人物：视觉里出现但实体图漏掉的。
    for evidence in evidences.values():
        for mention in evidence.characters:
            name = (mention.name or "").strip()
            if not name or _norm_name(name) in by_name:
                continue
            key = f"char:{len(graph['entities']) + 1}"
            item = {
                "key": key,
                "kind": "character",
                "name": name,
                "description": "剧中人物",
                "importance": 2,
                "role": "",
                "profile": {"appearance": _mention_appearance(mention)},
                "aliases": [],
            }
            graph["entities"].append(item)
            by_name[_norm_name(name)] = item
    # 3) 补 profile/description，并把人物、地点挂到拍。
    entity_by_name = by_name
    for item in graph["entities"]:
        if not str(item.get("description") or "").strip():
            item["description"] = f"{item['name']}（{item.get('kind', '')}）"
        if item.get("kind") == "character":
            profile = dict(item.get("profile") or {})
            profile.setdefault("role", str(item.get("role") or "").strip())
            if not profile.get("appearance"):
                profile["appearance"] = _first_character_appearance(item["name"], evidences)
            item["profile"] = {key: str(value).strip() for key, value in profile.items() if str(value).strip()}
        elif item.get("kind") == "location":
            profile = dict(item.get("profile") or {})
            if not profile.get("geography"):
                profile["geography"] = next(
                    (scene.slugline for scene in scenes if _norm_name(scene.location_name) == _norm_name(item["name"]) and scene.slugline),
                    "",
                )
            if not profile.get("atmosphere"):
                profile["atmosphere"] = next(
                    (scene.summary for scene in scenes if _norm_name(scene.location_name) == _norm_name(item["name"]) and scene.summary),
                    "",
                )
            item["profile"] = {key: str(value).strip() for key, value in profile.items() if str(value).strip()}
    seen = {(entry["beat"], entry["entity"]) for entry in graph["beat_entities"]}
    for index, beat in enumerate(beats):
        beat_key = f"b{index}"
        names: list[str] = []
        for scene_index in range(beat.scene_start, beat.scene_end + 1):
            scene = scenes[scene_index]
            if scene.location_name:
                names.append(scene.location_name)
            for shot_index in range(scene.shot_start, scene.shot_end + 1):
                evidence = evidences.get(shot_index)
                if evidence:
                    names.extend(mention.name for mention in evidence.characters if mention.name)
        if beat.location_name:
            names.append(beat.location_name)
        for name in dict.fromkeys(names):
            item = entity_by_name.get(_norm_name(name))
            if not item:
                continue
            marker = (beat_key, item["key"])
            if marker in seen:
                continue
            role = "location" if item["kind"] == "location" else "actor"
            appearance = ""
            emotion = ""
            if item["kind"] == "location":
                profile = item.get("profile") or {}
                appearance = "｜".join(
                    f"{key}：{profile[key]}"
                    for key in ("geography", "atmosphere", "kind")
                    if profile.get(key)
                )
            else:
                appearance = _first_character_appearance(name, evidences)
                emotion = _first_character_emotion(name, evidences)
            graph["beat_entities"].append(
                {"beat": beat_key, "entity": item["key"], "role": role, "appearance": appearance, "emotion": emotion}
            )
            seen.add(marker)
    # 4) 用视觉证据补全轴并统一格式（保留全部轴标签，缺失值写空串）。
    _enrich_beat_entity_axes(graph, beats, scenes, evidences)
    # 5) 去重
    deduped: list[dict[str, Any]] = []
    keys: set[str] = set()
    for item in graph["entities"]:
        if item["key"] in keys:
            continue
        keys.add(item["key"])
        deduped.append(item)
    graph["entities"] = deduped
    graph["beat_entities"] = _dedupe_dicts(graph["beat_entities"], ("beat", "entity"))
    graph["relations"] = _dedupe_dicts(graph["relations"], ("from", "to", "kind"))


def _normalize_entity_importance(graph: dict[str, Any]) -> None:
    characters = [item for item in graph["entities"] if item.get("kind") == "character"]
    if characters and len({_int(item.get("importance"), 3) for item in characters}) == 1:
        mentions: dict[str, int] = {}
        for entry in graph["beat_entities"]:
            mentions[entry["entity"]] = mentions.get(entry["entity"], 0) + 1
        ranked = sorted(characters, key=lambda item: mentions.get(item["key"], 0), reverse=True)
        for position, item in enumerate(ranked):
            item["importance"] = 5 if position == 0 else 4 if position <= 2 else 3 if position <= 4 else 2
    locations = [item for item in graph["entities"] if item.get("kind") == "location"]
    if locations and len({_int(item.get("importance"), 3) for item in locations}) == 1:
        mentions = {}
        for entry in graph["beat_entities"]:
            mentions[entry["entity"]] = mentions.get(entry["entity"], 0) + 1
        ranked = sorted(locations, key=lambda item: mentions.get(item["key"], 0), reverse=True)
        for position, item in enumerate(ranked):
            item["importance"] = 5 if position == 0 else 4 if position <= 2 else 3


def _first_character_appearance(name: str, evidences: Mapping[int, ShotEvidence]) -> str:
    for evidence in evidences.values():
        for mention in evidence.characters:
            if _norm_name(mention.name) == _norm_name(name) and mention.appearance:
                return _mention_appearance(mention)
    return ""


def _first_character_emotion(name: str, evidences: Mapping[int, ShotEvidence]) -> str:
    for evidence in evidences.values():
        for mention in evidence.characters:
            if _norm_name(mention.name) == _norm_name(name) and mention.emotion:
                return str(mention.emotion)
    return ""


def _mention_appearance(mention: Any) -> str:
    appearance = getattr(mention, "appearance", None)
    return format_character(appearance or {}, "")[0]


def _evidence_axes(
    beats: Sequence[BeatSpan],
    scenes: Sequence[SceneSpan],
    evidences: Mapping[int, ShotEvidence],
) -> tuple[dict[tuple[int, str], dict[str, Any]], dict[tuple[int, str], dict[str, str]]]:
    """按 (拍, 实体名) 聚合视觉证据里的 5 轴 / 12 轴。"""
    characters: dict[tuple[int, str], dict[str, Any]] = {}
    locations: dict[tuple[int, str], dict[str, str]] = {}
    for beat_index, beat in enumerate(beats):
        for scene_index in range(beat.scene_start, beat.scene_end + 1):
            if scene_index < 0 or scene_index >= len(scenes):
                continue
            scene = scenes[scene_index]
            for shot_index in range(scene.shot_start, scene.shot_end + 1):
                evidence = evidences.get(shot_index)
                if evidence is None:
                    continue
                for mention in evidence.characters:
                    if not mention.name:
                        continue
                    item = characters.setdefault(
                        (beat_index, _norm_name(mention.name)),
                        {"appearance": {}, "emotion": {}},
                    )
                    for axis, value in (mention.appearance or {}).items():
                        key = axis_key(axis)
                        text = str(value or "").strip()
                        if text and not item["appearance"].get(key):
                            item["appearance"][key] = text
                    if mention.emotion and not item["emotion"].get("神态"):
                        item["emotion"]["神态"] = str(mention.emotion).strip()
                raw = evidence.raw.get("location") if isinstance(evidence.raw, Mapping) else None
                name = evidence.location_name or (str(raw.get("name") or "") if isinstance(raw, Mapping) else "")
                key = (beat_index, _norm_name(name))
                item = locations.setdefault(key, {})
                if isinstance(raw, Mapping):
                    for axis, value in raw.items():
                        axis_name = axis_key(axis)
                        text = str(value or "").strip()
                        if text and not item.get(axis_name):
                            item[axis_name] = text
    return characters, locations


def _beat_axes(
    axes: Mapping[tuple[int, str], Mapping[str, Any]],
    beat_index: int,
    name: str,
) -> Mapping[str, Any]:
    exact = axes.get((beat_index, _norm_name(name)))
    if exact is not None:
        return exact
    # 名字对不上时，仅在拍内唯一候选的情况下兜底，避免把别人的轴安到当前实体上。
    candidates = [value for (index, _), value in axes.items() if index == beat_index]
    return candidates[0] if len(candidates) == 1 else {}


def _enrich_beat_entity_axes(
    graph: dict[str, Any],
    beats: Sequence[BeatSpan],
    scenes: Sequence[SceneSpan],
    evidences: Mapping[int, ShotEvidence],
) -> None:
    entity_by_key = {item["key"]: item for item in graph["entities"]}
    characters, locations = _evidence_axes(beats, scenes, evidences)
    for entry in graph["beat_entities"]:
        entity = entity_by_key.get(entry.get("entity"))
        if entity is None:
            continue
        try:
            beat_index = int(str(entry.get("beat") or "")[1:])
        except ValueError:
            continue
        kind = str(entity.get("kind") or "")
        raw_appearance = axis_values(entry.get("appearance"))
        raw_emotion = entry.get("emotion")
        if kind == "location":
            extra = _beat_axes(locations, beat_index, str(entity.get("name") or ""))
            for field in LOCATION_FIELDS:
                if not raw_appearance.get(field) and extra.get(field):
                    raw_appearance[field] = str(extra[field])
            if isinstance(raw_emotion, Mapping):
                emotion = {str(key): str(value or "").strip() for key, value in raw_emotion.items()}
            else:
                emotion = {"氛围": str(raw_emotion or "").strip()}
            entry["appearance"], entry["emotion"] = format_location(raw_appearance, emotion)
        else:
            extra = _beat_axes(characters, beat_index, str(entity.get("name") or ""))
            extra_appearance = extra.get("appearance") if isinstance(extra, Mapping) else {}
            extra_emotion = extra.get("emotion") if isinstance(extra, Mapping) else {}
            for field in CHARACTER_FIELDS:
                if not raw_appearance.get(field) and isinstance(extra_appearance, Mapping) and extra_appearance.get(field):
                    raw_appearance[field] = str(extra_appearance[field])
            if isinstance(raw_emotion, Mapping):
                emotion = {str(key): str(value or "").strip() for key, value in raw_emotion.items()}
            else:
                emotion = {"神态": str(raw_emotion or "").strip(), "心理": ""}
            if isinstance(extra_emotion, Mapping):
                for field in ("神态", "心理"):
                    if not emotion.get(field) and extra_emotion.get(field):
                        emotion[field] = str(extra_emotion[field])
            entry["appearance"], entry["emotion"] = format_character(raw_appearance, emotion)


def _dedupe_dicts(items: Sequence[Mapping[str, Any]], keys: Sequence[str]) -> list[dict[str, Any]]:
    seen: set[tuple[Any, ...]] = set()
    result: list[dict[str, Any]] = []
    for item in items:
        marker = tuple(item.get(key) for key in keys)
        if marker in seen:
            continue
        seen.add(marker)
        result.append(dict(item))
    return result


def _norm_name(value: str) -> str:
    import re

    return re.sub(r"[\s·・,，。.!！?？:：;；'\"“”‘’()（）\[\]【】]", "", str(value or "")).casefold()


def _fallback_entities(evidences: Mapping[int, ShotEvidence]) -> dict[str, Any]:
    characters: dict[str, Any] = {}
    locations: dict[str, Any] = {}
    for evidence in evidences.values():
        for mention in evidence.characters:
            if mention.name:
                characters.setdefault(mention.name, {"name": mention.name, "aliases": [], "description": ""})
        if evidence.location_name:
            locations.setdefault(evidence.location_name, {"name": evidence.location_name, "description": ""})
    return {"characters": list(characters.values()), "locations": list(locations.values()), "relations": []}


# ---------------------------------------------------------------- helpers
def _shot_boundary(shots: Sequence[Shot], evidences: Mapping[int, ShotEvidence], cues: Sequence[Cue], index: int, signatures):
    left, right = evidences.get(index) or ShotEvidence(), evidences.get(index + 1) or ShotEvidence()
    left_cast = {mention.name for mention in left.characters if mention.name}
    right_cast = {mention.name for mention in right.characters if mention.name}
    left_time = _evidence_time(left)
    right_time = _evidence_time(right)
    left_sig = signatures[index]
    right_sig = signatures[index + 1]
    visual = 0.0
    if left_sig and right_sig:
        visual = sum(abs(a - b) for a, b in zip(left_sig, right_sig)) / len(left_sig) * 3.0
    boundary_ms = shots[index].end_ms
    silence = _silence_around(cues, boundary_ms)
    return boundary_strength(
        location_changed=_norm_location(left.location_name) != _norm_location(right.location_name),
        cast_jaccard=_jaccard(left_cast, right_cast),
        time_changed=bool(left_time and right_time and left_time != right_time),
        visual_distance=min(1.0, visual),
        silence_ms=silence,
    )


def _fill_scene_attrs(
    spans: Sequence[Any],
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
    cues: Sequence[Cue],
    runner: TaskRunner | None,
    options: VideoBuildOptions,
) -> list[SceneSpan]:
    payload = []
    for index, span in enumerate(spans):
        shot_items = []
        texts = []
        for shot_index in range(span.start, span.end + 1):
            evidence = evidences.get(shot_index) or ShotEvidence()
            shot_items.append(
                {
                    "shot": shot_index + 1,
                    "start": round(shots[shot_index].start_ms / 1000, 1),
                    "end": round(shots[shot_index].end_ms / 1000, 1),
                    "shot_size": evidence.shot_size,
                    "description": evidence.description,
                    "characters": [mention.name for mention in evidence.characters],
                    "location": evidence.location_name,
                }
            )
            for cue in cues_in_range(cues, shots[shot_index].start_ms, shots[shot_index].end_ms):
                texts.append(cue.text)
        if options.compact_import:
            shot_items = [[s["description"], s["characters"], s["location"], s["shot_size"]] for s in shot_items]
        payload.append({"index": index, "shots": shot_items, "dialogue": " / ".join(dict.fromkeys(texts))[:800]})
    attrs: list[dict[str, Any]] = []
    if runner is not None and options.use_llm:
        try:
            attrs = scene_attributes(runner, payload, batch=options.scene_batch)
        except observe.Cancelled:
            raise
        except Exception as exc:
            logger.warning("场属性生成失败，用启发式兜底：%s", exc)
    by_index = {int(item.get("index", i)): item for i, item in enumerate(attrs)}
    scenes: list[SceneSpan] = []
    for index, span in enumerate(spans):
        item = by_index.get(index, {})
        evidence = evidences.get(span.start) or ShotEvidence()
        location = str(item.get("location") or evidence.location_name or "")
        scenes.append(
            SceneSpan(
                index=index,
                shot_start=span.start,
                shot_end=span.end,
                slugline=str(item.get("slugline") or _default_slugline(item, evidence)),
                int_ext=item.get("int_ext") if item.get("int_ext") in {"内", "外", "内外"} else _evidence_int_ext(evidence),
                time_of_day=item.get("time_of_day") if item.get("time_of_day") in {"日", "夜", "晨", "黄昏", "不定"} else _evidence_time(evidence),
                location_name=location,
                summary=str(item.get("summary") or _default_summary(span, shots, evidences) or payload[index]["dialogue"][:160]),
                pov=str(item.get("pov") or ""),
                raw=dict(item),
            )
        )
    return scenes


def _fill_beat_attrs(
    beats: Sequence[BeatSpan],
    scenes: Sequence[SceneSpan],
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
    runner: TaskRunner | None,
    options: VideoBuildOptions,
) -> list[BeatSpan]:
    payload = []
    for index, beat in enumerate(beats):
        payload.append(
            {
                "index": index,
                "scenes": [
                    {
                        "index": scene_index,
                        "slugline": scenes[scene_index].slugline,
                        "summary": scenes[scene_index].summary,
                        "location": scenes[scene_index].location_name,
                        "characters": sorted(_scene_cast(scenes[scene_index], evidences)),
                    }
                    for scene_index in range(beat.scene_start, beat.scene_end + 1)
                ],
            }
        )
    attrs: list[dict[str, Any]] = []
    if runner is not None and options.use_llm:
        try:
            attrs = beat_attributes(runner, payload, batch=options.beat_batch)
        except observe.Cancelled:
            raise
        except Exception as exc:
            logger.warning("拍属性生成失败：%s", exc)
    by_index = {int(item.get("index", i)): item for i, item in enumerate(attrs)}
    result: list[BeatSpan] = []
    for index, beat in enumerate(beats):
        item = by_index.get(index, {})
        first = scenes[beat.scene_start]
        result.append(
            BeatSpan(
                index=index,
                scene_start=beat.scene_start,
                scene_end=beat.scene_end,
                title=str(item.get("title") or f"拍{index + 1}"),
                summary=str(item.get("summary") or _beat_default_summary(beat, scenes)),
                function_tag=str(item.get("function_tag") or ""),
                goal=str(item.get("goal") or ""),
                obstacle=str(item.get("obstacle") or ""),
                outcome=str(item.get("outcome") or ""),
                value_from=str(item.get("value_from") or ""),
                value_to=str(item.get("value_to") or ""),
                emotion=_int(item.get("emotion"), 0),
                tension=_int(item.get("tension"), 5),
                story_time_text=str(item.get("story_time") or ""),
                location_name=str(item.get("location") or first.location_name or ""),
                pov=str(item.get("pov") or first.pov or ""),
                raw=dict(item),
            )
        )
    return result


def _refine_stage(
    entity_data: Mapping[str, Any],
    beats: Sequence[BeatSpan],
    scenes: Sequence[SceneSpan],
    title: str,
    options: VideoBuildOptions,
    llm: Any,
    prompts: Any,
) -> tuple[Prototype, Any, list[Warning]]:
    """视频实体图 → Prototype → 复用文本链路 R2b/R2c/R3/R5/R6.1。"""
    prototype = build_prototype(
        entity_data,
        beats,
        scenes,
        title=title,
        batch_count=int(entity_data.get("batch_count") or 1),
    )
    build_options = BuildOptions(
        overwrite=options.overwrite,
        work_dir=options.work_dir,
        reuse_cache=options.reuse_cache,
        retest_task=None,
        retest_scope=None,
        max_repair_attempts=options.max_repair_attempts,
        max_workers=options.max_workers,
        log_level=options.log_level,
        strict=options.strict,
        kind="script", compact_import=options.compact_import,
    )
    registry = prompts if prompts is not None else PromptRegistry()
    journal = CallJournal(build_options.work_dir) if build_options.work_dir else None
    runner = TaskRunner(llm, registry, build_options, journal=journal)
    source = synthetic_source(title, beats, int(entity_data.get("batch_count") or 1))
    pipeline = ExtractionPipeline(source=source, runner=runner, options=build_options, story=True)
    pipeline.prototype = prototype
    pipeline.refine(story=True, scenes=False)
    refined = pipeline.prototype
    refined.scenes = build_scene_plans(refined, beats, scenes)
    apply_chapter_overrides(
        refined,
        title=title,
        episode_no=options.episode_no,
        episode_title=f"第{options.episode_no}集",
    )
    return refined, source, list(pipeline.warnings)


def _fallback_prototype(
    graph: Mapping[str, Any],
    beats: Sequence[BeatSpan],
    scenes: Sequence[SceneSpan],
    title: str,
    options: VideoBuildOptions,
) -> tuple[Prototype, Any, list[Warning]]:
    prototype = build_prototype(graph, beats, scenes, title=title, batch_count=1)
    _fallback_chapters(prototype, beats, title, options.episode_no)
    prototype.scenes = build_scene_plans(prototype, beats, scenes)
    source = synthetic_source(title, beats, 1)
    return prototype, source, []


def _fallback_chapters(prototype: Prototype, beats: Sequence[BeatSpan], title: str, episode_no: int) -> None:
    summaries = [str(beat.summary or beat.title or "").strip() for beat in beats]
    first = next((item for item in summaries if item), "本集剧情")
    logline = first[:120]
    premise = "；".join(item for item in summaries[:3] if item)[:400] or logline
    theme_line = str(beats[-1].outcome or beats[-1].value_to or first)[:120] if beats else logline
    hook = str(beats[0].goal or first)[:120] if beats else logline
    cliff = str(beats[-1].outcome or beats[-1].summary or first)[:120] if beats else logline
    prototype.manuscripts.append(
        ManuscriptPlan(
            volume_index=0,
            title=title,
            logline=logline,
            form="script",
            premise=premise,
            theme_line=theme_line,
        )
    )
    prototype.episodes.append(
        EpisodePlan(
            chapter_index=0,
            volume_index=0,
            no=episode_no,
            title=f"第{episode_no}集",
            logline=logline,
            hook=hook,
            cliffhanger=cliff,
        )
    )


def _heuristic_entity_graph(
    beats: Sequence[BeatSpan],
    scenes: Sequence[SceneSpan],
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
    cues: Sequence[Cue],
) -> dict[str, Any]:
    graph: dict[str, Any] = {"entities": [], "relations": [], "beat_entities": [], "batch_count": 1}
    _augment_entity_graph(graph, beats, scenes, shots, evidences, cues)
    _normalize_entity_importance(graph)
    return graph


def _write_stage(
    db_path: Path,
    video: Path,
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
    scenes: Sequence[SceneSpan],
    beats: Sequence[BeatSpan],
    prototype: Prototype,
    source: Any,
    options: VideoBuildOptions,
    *,
    prototype_only: bool = False,
    cues: Sequence[Cue] = (),
) -> dict[str, Any]:
    title = options.manuscript_title or video.stem
    apply_chapter_overrides(
        prototype,
        title=title,
        episode_no=options.episode_no,
        episode_title=f"第{options.episode_no}集",
    )
    result: dict[str, Any] = {
        "manuscript_id": 0,
        "episode_id": 0,
        "scenes": 0,
        "shots": 0,
        "beats": len(prototype.beats),
        "entities": len(prototype.entities),
        "warnings": [],
    }
    if prototype_only:
        persist(prototype, source, db_path, story=False, overwrite=options.overwrite)
        return result

    def write_video_rows(db: StoryDB) -> None:
        manuscript = db.execute("SELECT id FROM T3_5_manuscript ORDER BY id DESC LIMIT 1").fetchone()
        if manuscript is None:
            raise PersistenceError("视频导入缺少稿件")
        manuscript_id = int(manuscript[0])
        episode = db.execute(
            "SELECT id FROM T3_1_episode WHERE manuscript_id = ? ORDER BY no LIMIT 1",
            (manuscript_id,),
        ).fetchone()
        if episode is None:
            raise PersistenceError("视频导入缺少章节")
        episode_id = int(episode[0])
        scene_ids = [
            int(row[0])
            for row in db.execute(
                "SELECT id FROM T3_2_scene WHERE episode_id = ? ORDER BY ordinal",
                (episode_id,),
            )
        ]
        if len(scene_ids) != len(scenes):
            raise PersistenceError(f"落库场数 {len(scene_ids)} 与视频场数 {len(scenes)} 不一致")
        # The synthetic chapter is only for refinement. Do not transfer it to the first shot.
        db.execute("UPDATE T3_2_scene SET body_md='' WHERE episode_id=?", (episode_id,))
        shot_ids_by_scene = write_shots(
            db.connection,
            scene_ids=scene_ids,
            scenes=scenes,
            shots=shots,
            evidences=evidences,
        )
        shot_count = sum(len(shot_ids) for shot_ids in shot_ids_by_scene.values())
        if shot_count != len(shots):
            raise PersistenceError(f"落库镜头数 {shot_count} 与视频镜头数 {len(shots)} 不一致")
        # Assign each subtitle once, even when it spans a cut.
        dialogue: dict[int, list[str]] = {}
        index = 0
        for cue in sorted(cues, key=lambda c: c.start_ms):
            while index + 1 < len(shots) and shots[index].end_ms <= cue.start_ms:
                index += 1
            dialogue.setdefault(index, []).append(f"{cue.speaker}：{cue.text}" if cue.speaker else cue.text)
        for scene_index, ids in shot_ids_by_scene.items():
            scene = scenes[scene_index]
            count = 0
            for index, identity in enumerate(ids, scene.shot_start):
                description = evidences.get(index, ShotEvidence()).description
                parts = [description, *dialogue.get(index, [])]
                md = "\n\n".join(filter(None, parts))
                if not md and index == scene.shot_start:
                    md = scene.summary or scene.slugline or f"镜头 {index+1}（{shots[index].start_ms} ms）"
                db.execute("UPDATE T3_4_shot SET body_md=? WHERE id=?", (md, identity))
                count += len("".join(md.split()))
            db.execute("UPDATE T3_2_scene SET word_count=? WHERE id=?", (count, scene_ids[scene_index]))
        beat_ids_by_ordinal = {
            int(row[0]): int(row[1]) for row in db.execute("SELECT ordinal, id FROM T2_1_beat")
        }
        scene_to_beat: dict[int, int] = {}
        for scene_index, plan in enumerate(prototype.scenes[: len(scene_ids)]):
            beat = prototype.beat_by_key(plan.beat_key)
            if beat is None:
                continue
            beat_id = beat_ids_by_ordinal.get(beat.ordinal)
            if beat_id is not None:
                scene_to_beat[scene_index] = beat_id
        mapped = write_scene_beats(db.connection, scene_ids=scene_ids, scene_to_beat=scene_to_beat)
        unused = [index for index in range(len(scene_ids)) if index not in scene_to_beat]
        if unused:
            result["warnings"].append(
                Warning(
                    code="unmapped_scenes",
                    message=f"{len(unused)} 个场没有映射到拍",
                    context={"scenes": unused[:10]},
                )
            )
        result.update(manuscript_id=manuscript_id, episode_id=episode_id, scenes=len(scene_ids), shots=shot_count)
        logger.info(
            "写入完成：场 %d 镜头 %d 拍 %d 映射 %d",
            len(scene_ids), shot_count, len(prototype.beats), mapped,
        )

    persist(prototype, source, db_path, story=True, overwrite=options.overwrite, finalize=write_video_rows)
    return result


def _norm_location(value: str | None) -> str:
    return _LOCATION_ALIASES.get(str(value or "").strip(), str(value or "").strip())


def _evidence_time(evidence: ShotEvidence) -> str:
    location = evidence.raw.get("location") if isinstance(evidence.raw, Mapping) else None
    if isinstance(location, Mapping):
        value = str(location.get("time_of_day") or "")
        if value in {"日", "夜", "晨", "黄昏", "不定"}:
            return value
    return ""


def _evidence_int_ext(evidence: ShotEvidence) -> str | None:
    location = evidence.raw.get("location") if isinstance(evidence.raw, Mapping) else None
    if isinstance(location, Mapping):
        value = str(location.get("int_ext") or "")
        if value in {"内", "外", "内外"}:
            return value
    return None


def _jaccard(left: set[str], right: set[str]) -> float:
    if not left and not right:
        return 1.0
    union = left | right
    return len(left & right) / len(union) if union else 1.0


def _silence_around(cues: Sequence[Cue], moment_ms: int) -> int:
    if any(cue.start_ms < moment_ms < cue.end_ms for cue in cues):
        return 0
    before = max((cue.end_ms for cue in cues if cue.end_ms <= moment_ms), default=moment_ms)
    after = min((cue.start_ms for cue in cues if cue.start_ms >= moment_ms), default=moment_ms)
    return max(0, after - before)


def _scene_cast(scene: SceneSpan, evidences: Mapping[int, ShotEvidence]) -> set[str]:
    names: set[str] = set()
    for index in range(scene.shot_start, scene.shot_end + 1):
        evidence = evidences.get(index)
        if evidence:
            names.update(mention.name for mention in evidence.characters if mention.name)
    return names


def _span_description(shots: Sequence[Shot], evidences: Mapping[int, ShotEvidence], cues: Sequence[Cue], span: Any, label: str) -> str:
    start = shots[span.start].start_ms / 1000
    end = shots[span.end].end_ms / 1000
    evidence = evidences.get(span.start) or ShotEvidence()
    dialogue = " / ".join(
        cue.text for cue in cues_in_range(cues, shots[span.start].start_ms, shots[span.end].end_ms)
    )[:480]
    return describe_shot(evidence.raw, dialogue, start, end)


def _default_slugline(item: Mapping[str, Any], evidence: ShotEvidence) -> str:
    int_ext = str(item.get("int_ext") or _evidence_int_ext(evidence) or "内外")
    location = str(item.get("location") or evidence.location_name or "未知")
    time_of_day = str(item.get("time_of_day") or _evidence_time(evidence) or "不定")
    return f"{int_ext} {location} {time_of_day}"


def _default_summary(span: Any, shots: Sequence[Shot], evidences: Mapping[int, ShotEvidence]) -> str:
    texts = [evidences[i].description for i in range(span.start, span.end + 1) if evidences.get(i) and evidences[i].description]
    return "；".join(texts[:2])[:80]


def _beat_default_summary(beat: BeatSpan, scenes: Sequence[SceneSpan]) -> str:
    texts = [scenes[i].summary for i in range(beat.scene_start, beat.scene_end + 1) if scenes[i].summary]
    return "；".join(texts)[:120]


def _beat_payload(index: int, beat: BeatSpan) -> dict[str, Any]:
    return {
        "index": index,
        "title": beat.title,
        "summary": beat.summary,
        "goal": beat.goal,
        "obstacle": beat.obstacle,
        "outcome": beat.outcome,
    }


def _int(value: Any, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _evidence_from_cache(data: Mapping[str, Any]) -> ShotEvidence:
    if "location_name" in data and "raw" in data:
        characters = tuple(CharacterMention(**item) for item in data.get("characters", ()))
        return ShotEvidence(**{**data, "characters": characters})

    from .vlm import evidence_from_json

    return evidence_from_json(data)


def _json_default(value: Any) -> Any:
    if isinstance(value, Path):
        return str(value)
    return str(value)

# ---------------------------------------------------------------- cache helpers
def _retest(options: VideoBuildOptions, name: str) -> bool:
    """``retest_task`` 是否命中这个 pass（支持 "scene" / "video.scene" / "*"）。"""
    task = (options.retest_task or "").strip()
    if not task:
        return False
    return task in {"*", name, f"video.{name}", f"video.*"}


def _scope(options: VideoBuildOptions) -> dict[str, str]:
    raw = (options.retest_scope or "").strip()
    result: dict[str, str] = {}
    for item in raw.split(","):
        if "=" in item:
            key, _, value = item.partition("=")
            result[key.strip()] = value.strip()
    return result


def _cache_path(work: Path, name: str) -> Path | None:
    return work / name


def _save_spans(path: Path | None, spans: Sequence[Any]) -> None:
    if path is None:
        return
    atomic_write_text(
        path,
        json.dumps([asdict(span) for span in spans], ensure_ascii=False, indent=2),
    )


def _load_spans(path: Path, cls: Any) -> list[Any]:
    items = json.loads(path.read_text(encoding="utf-8"))
    return [cls(**item) for item in items]

def _augment_locations(entity_data: Mapping[str, Any], scenes: Sequence[SceneSpan]) -> dict[str, Any]:
    """把场里出现、实体抽取漏掉的地点补进地点表，避免 location_entity_id 落空。"""
    data = dict(entity_data or {})
    locations = [dict(item) for item in (data.get("locations") or []) if isinstance(item, Mapping)]
    known = {str(item.get("name") or "").strip() for item in locations}
    for scene in scenes:
        name = (scene.location_name or "").strip()
        if name and name not in known:
            locations.append({"name": name, "description": ""})
            known.add(name)
    data["locations"] = locations
    return data
