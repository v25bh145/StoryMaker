"""工具 3：全局分集 + 逐场贪心，把原型拍编排成一份新 manuscript。"""
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..db import open_db
from ..errors import ArrangementValidationError, LLMError
from ..extract.runner import TaskRunner, is_batch_error, is_length_error, parallel_map
from ..llm import LLM, require_llm
from ..prompts import PromptRegistry
from ..serve import observe
from ..types import (
    ArrangeOptions,
    ArrangeResult,
    DroppedBeat,
    Usage,
    Warning,
)
from .load import PrototypeSnapshot, SnapshotBeat, load_snapshot

INT_EXT_VALUES = {"内", "外", "内外"}
TIME_OF_DAY_VALUES = {"日", "夜", "晨", "黄昏", "不定"}
SHOT_SIZE_VALUES = {"特写", "近景", "中景", "远景"}
CAMERA_MOV_VALUES = {"定", "拉", "推"}
CAMERA_ANGLE_VALUES = {"平", "俯", "仰"}


@dataclass
class PlanEpisode:
    no: int
    title: str
    logline: str | None
    hook: str | None
    cliffhanger: str | None
    duration_sec: int | None
    beat_ordinals: list[int]
    reason: str | None = None
    reversal: str | None = None


@dataclass
class Plan:
    title: str
    logline: str | None
    form: str
    episodes: list[PlanEpisode]
    dropped: list[DroppedBeat] = field(default_factory=list)
    warnings: list[Warning] = field(default_factory=list)


def arrange_db(
    db_path: str | Path,
    prompt: str,
    *,
    llm: LLM | None,
    prompts: PromptRegistry | None,
    options: ArrangeOptions | None,
) -> ArrangeResult:
    opts = options or ArrangeOptions()
    if opts.mode not in {"text", "video"} or opts.form not in {None, "novel", "script"}:
        raise ArrangementValidationError("无效的编排模式或体裁")
    if opts.mode == "video" and opts.form == "novel":
        raise ArrangementValidationError("小说编排只支持到场景")
    observe.emit_phase("读取故事情节和人物资料")
    snapshot = load_snapshot(db_path)
    runner = TaskRunner(
        llm=require_llm(llm),
        prompts=prompts or PromptRegistry(),
        options=opts,  # ArrangeOptions 与 BuildOptions 共享 max_repair_attempts
    )
    observe.emit_phase("规划章节结构")
    plan = _ask_plan(snapshot, prompt, runner, opts)
    total = len(plan.episodes) + 2
    shot_options = replace(opts, max_workers=max(1, opts.max_workers // max(1, len(plan.episodes))))

    def collect(episode: PlanEpisode):
        scenes = _collect_scenes(snapshot, episode, prompt, runner, opts)
        if opts.mode == "video":
            scenes = _collect_shots(snapshot, episode, scenes, prompt, runner, shot_options)
        return episode, scenes

    scene_plans = parallel_map(
        collect, plan.episodes, workers=opts.max_workers,
        progress=lambda done, _: observe.emit_phase("编排章节", done=done, total=total),
    )
    observe.emit_phase("保存章节编排", done=total - 1, total=total)
    observe.begin_commit(str(db_path))
    manuscript_id, episode_count, scene_count, shot_count = _persist(
        snapshot, plan, scene_plans, opts
    )
    report_path = None
    if opts.write_report:
        report_path = _write_report(
            snapshot,
            plan,
            scene_plans,
            manuscript_id,
            opts,
        )
    warnings = list(plan.warnings)
    return ArrangeResult(
        db_path=Path(db_path),
        manuscript_id=manuscript_id,
        episode_count=episode_count,
        scene_count=scene_count,
        shot_count=shot_count,
        assigned_beats=sum(len(ep.beat_ordinals) for ep in plan.episodes),
        dropped_beats=tuple(plan.dropped),
        warnings=tuple(warnings),
        usage=runner.usage,
        prompt_versions=dict(runner.prompt_versions or {}),
        report_path=report_path,
    )


# --------------------------------------------------------------------------- plan
def _ask_plan(
    snapshot: PrototypeSnapshot,
    prompt: str,
    runner: TaskRunner,
    options: ArrangeOptions,
) -> Plan:
    constraints: dict[str, Any] = {
        "mode": options.mode,
        "episode_count": options.episode_count,
        "beat_count": len(snapshot.beats),
    }
    if options.form:
        constraints["form"] = options.form
    large = len(snapshot.beats) > 400
    if large:
        constraints["allow_grouped_drops"] = True
    selection = re.search(r"(?:选取|挑选|保留|压缩为)(?:最有代表性的|最重要的|关键的)?\s*([1-9][0-9]{0,2})\s*(?:个)?拍", prompt)
    count = int(selection[1]) if selection and large else None
    shortlist = count is not None and len(snapshot.beats) > count * 8
    if shortlist:
        constraints["selected_beat_count"] = count
        if options.episode_count:
            base, extra = divmod(count, options.episode_count)
            constraints["suggested_episode_beat_counts"] = [
                base + (index < extra) for index in range(options.episode_count)
            ]
    if options.mode == "video":
        constraints.update(min_duration_sec=120, max_duration_sec=240, min_shots_per_episode=30, max_shots_per_episode=100)
    suggested_groups: list[list[int]] | None = None
    if options.episode_count and snapshot.beats:
        n = options.episode_count
        ordinals = [beat.ordinal for beat in snapshot.beats]
        base, rem = divmod(len(ordinals), n)
        cursor = 0
        suggested_groups = []
        for index in range(n):
            size = base + (1 if index < rem else 0)
            suggested_groups.append(ordinals[cursor : cursor + size])
            cursor += size
        constraints["beats_per_episode"] = f"{base}–{base + (1 if rem else 0)}"
    payload: dict[str, Any] = {
        "prompt": prompt,
        "meta": snapshot.meta,
        "beats": () if shortlist else _compact_beat_digest(snapshot, runner) if large else _beat_digest(snapshot),
        "constraints": constraints,
    }
    if shortlist:
        eligible = _shortlist_beats(snapshot, prompt, runner, count)
        payload["beats"] = [[beat.ordinal, beat.title, (beat.summary or "")[:100], beat.tension]
                            for beat in snapshot.beats if beat.ordinal in eligible]
    if large:
        payload["beat_columns"] = ["ordinal", "title", "summary", "tension"]
    elif suggested_groups:
        payload["suggested_groups"] = suggested_groups
    def compact_payload():
        compact = {name: value for name, value in payload.items() if name != "previous_plan"}
        if large:
            compact["beats"] = [[ordinal, title[:10], summary[:12], tension]
                                for ordinal, title, summary, tension in payload["beats"]]
        else:
            compact["beats"] = [
                {**beat, "summary": (beat.get("summary") or "")[:96]} for beat in payload["beats"]
            ]
        return compact

    last: Plan | None = None
    for attempt in range(max(0, options.max_repair_attempts) + 1):
        data = runner.run("arrange.plan", payload, compact_payload=compact_payload)
        if shortlist and not _text(data.get("unassigned_reason")):
            data["unassigned_reason"] = f"按作者要求选取 {count} 拍，压缩其余情节"
        last, fatal, errors = _normalize_plan(
            data, snapshot, options, allow_grouped_drops=large,
            selection=(count, eligible) if shortlist else None,
        )
        if last is not None and not errors:
            return last
        if fatal:
            if attempt >= options.max_repair_attempts:
                raise ArrangementValidationError(
                    "arrange.plan 输出不合法：" + "；".join(errors),
                    details={"errors": errors},
                )
        if attempt >= options.max_repair_attempts:
            break
        payload = dict(payload)
        payload["repair_errors"] = errors
        if len(json.dumps(data, ensure_ascii=False)) <= 24_000:
            payload["previous_plan"] = data
    if last is None:
        raise ArrangementValidationError("arrange.plan 没有返回可用的分集计划")
    if errors:
        raise ArrangementValidationError(
            "arrange.plan 输出不合法：" + "；".join(errors),
            details={"errors": errors},
        )
    return last


def _normalize_plan(
    data: Mapping[str, Any],
    snapshot: PrototypeSnapshot,
    options: ArrangeOptions,
    *, allow_grouped_drops: bool = False, selection: tuple[int, set[int]] | None = None,
) -> tuple[Plan | None, bool, list[str]]:
    errors: list[str] = []
    warnings: list[Warning] = []
    manuscript = data.get("manuscript")
    if not isinstance(manuscript, Mapping):
        return None, True, ["缺少 manuscript 对象"]
    form = manuscript.get("form")
    if form not in {"novel", "short_story", "script", "treatment", "synopsis", "outline"}:
        return None, True, [f"form 不合法：{form!r}"]
    form = str(form)
    if options.mode == "video" and form != "script":
        warnings.append(
            Warning(
                "arrange.video_form_forced",
                f"视频编排必须使用 script 体裁，已把 {form!r} 改为 script",
                {"from": form},
            )
        )
        form = "script"
    elif options.form:
        form = options.form
    manuscript_title = str(manuscript.get("title") or "").strip()
    if not manuscript_title:
        return None, True, ["manuscript 缺少 title"]
    raw_episodes = data.get("episodes")
    if not isinstance(raw_episodes, list) or not raw_episodes:
        return None, True, ["episodes 必须是非空数组"]
    beat_by_ordinal = snapshot.beat_by_ordinal()
    seen: set[int] = set()
    episodes: list[PlanEpisode] = []
    for raw in raw_episodes:
        if not isinstance(raw, Mapping):
            continue
        ordinals: list[int] = []
        for value in raw.get("beat_ordinals") or []:
            if isinstance(value, bool):
                continue
            try:
                ordinal = int(value)
            except (TypeError, ValueError):
                continue
            if ordinal not in beat_by_ordinal:
                warnings.append(
                    Warning(
                        "arrange.unknown_beat",
                        f"计划引用了不存在的拍 ordinal={ordinal}，已忽略",
                        {"ordinal": ordinal},
                    )
                )
                continue
            if ordinal in ordinals:
                warnings.append(
                    Warning(
                        "arrange.duplicate_beat_in_episode",
                        f"同一集重复引用拍 {ordinal}，已去重",
                        {"ordinal": ordinal},
                    )
                )
                continue
            if ordinal in seen:
                warnings.append(
                    Warning(
                        "arrange.duplicate_beat",
                        f"拍 {ordinal} 被多个集引用，保留第一次",
                        {"ordinal": ordinal},
                    )
                )
                continue
            ordinals.append(ordinal)
            seen.add(ordinal)
        if not ordinals:
            warnings.append(
                Warning(
                    "arrange.empty_episode",
                    "计划中有一集没有有效拍，已丢弃",
                    {},
                )
            )
            continue
        no = len(episodes) + 1
        title = _text(raw.get("title")) or ""
        title = re.sub(r"^第[0-9一二三四五六七八九十百零〇两]+集[\s:：·.\-—]*", "", title).strip() or title
        if not title:
            errors.append(f"第 {no} 集缺少 title")
            continue
        logline = _text(raw.get("logline"))
        hook = _text(raw.get("hook"))
        cliffhanger = _text(raw.get("cliffhanger"))
        reversal = _text(raw.get("reversal"))
        duration = _positive_int(raw.get("duration_sec"))
        if options.mode == "video":
            if not logline:
                errors.append(f"第 {no} 集缺少 logline")
            if not hook:
                errors.append(f"第 {no} 集缺少 hook（开场钩子）")
            if not cliffhanger:
                errors.append(f"第 {no} 集缺少 cliffhanger（集末卡点）")
            if not reversal:
                errors.append(f"第 {no} 集缺少 reversal（本集强反转）")
            if duration is None or not (120 <= duration <= 240):
                errors.append(
                    f"第 {no} 集 duration_sec 必须在 120–240 秒之间（当前 {duration!r}）"
                )
        episodes.append(
            PlanEpisode(
                no=no,
                title=title,
                logline=logline,
                hook=hook,
                cliffhanger=cliffhanger,
                duration_sec=duration,
                beat_ordinals=ordinals,
                reason=_text(raw.get("reason")),
                reversal=reversal,
            )
        )
    if not episodes:
        return None, True, ["没有一集包含有效拍"]
    if options.episode_count is not None and len(episodes) != options.episode_count:
        current = len(episodes)
        if current < options.episode_count:
            hint = (
                f"请把 beat_ordinals 最多的 {options.episode_count - current} 集各拆成两集，"
                "补全新集的 title/logline/hook/reversal/cliffhanger/duration_sec，保持所有拍覆盖。"
            )
        else:
            hint = (
                f"请合并相邻的 {current - options.episode_count} 集，保留所有拍，"
                "每集仍有独立钩子、反转和卡点。"
            )
        errors.append(
            f"集数必须是 {options.episode_count}，当前只有 {current} 集；{hint}"
        )

    if selection is not None and not errors:
        count, eligible = selection
        seen = _fit_selection(episodes, count, eligible, beat_by_ordinal)

    dropped: list[DroppedBeat] = []
    dropped_ordinals: set[int] = set()
    for raw in data.get("dropped") or []:
        if not isinstance(raw, Mapping):
            continue
        try:
            ordinal = int(raw.get("beat_ordinal"))
        except (TypeError, ValueError):
            continue
        if ordinal not in beat_by_ordinal or ordinal in dropped_ordinals or ordinal in seen:
            continue
        dropped_ordinals.add(ordinal)
        beat = beat_by_ordinal[ordinal]
        reason = str(raw.get("reason") or "").strip()
        if not reason:
            errors.append(f"拍 {ordinal} 的丢弃理由为空")
            continue
        dropped.append(
            DroppedBeat(
                beat_id=beat.id,
                title=beat.title,
                reason=reason,
            )
        )
    grouped_reason = _text(data.get("unassigned_reason")) if allow_grouped_drops else None
    missing = [beat for ordinal, beat in beat_by_ordinal.items() if ordinal not in seen and ordinal not in dropped_ordinals]
    if grouped_reason:
        dropped.extend(DroppedBeat(beat.id, beat.title, grouped_reason) for beat in missing)
    elif missing:
        if len(missing) <= 20:
            errors.extend(f"拍 {beat.ordinal} 未被任何集覆盖" for beat in missing)
        else:
            errors.append(f"有 {len(missing)} 拍未覆盖，请补充分集或舍弃理由")

    # 缺拍是可通过一次修复解决的问题；返回 errors 让调用方重试，但 Plan 可用。
    plan = Plan(
        title=manuscript_title,
        logline=manuscript.get("logline"),
        form=str(form),
        episodes=episodes,
        dropped=dropped,
        warnings=warnings,
    )
    return plan, False, errors


def _fit_selection(episodes, target, eligible, beats):
    """Keep each episode and fit the author's explicit total using its candidates."""
    seen = {ordinal for episode in episodes for ordinal in episode.beat_ordinals}
    while len(seen) > target:
        available = [(episode, ordinal) for episode in episodes if len(episode.beat_ordinals) > 1
                     for ordinal in episode.beat_ordinals]
        if not available:
            raise ArrangementValidationError("指定拍数少于集数，无法为每集保留一拍")
        episode, ordinal = min(available, key=lambda pair: (beats[pair[1]].tension, -len(pair[0].beat_ordinals)))
        episode.beat_ordinals.remove(ordinal)
        seen.remove(ordinal)
    candidates = sorted(eligible - seen, key=lambda ordinal: (-beats[ordinal].tension, ordinal))
    for ordinal in candidates[:target - len(seen)]:
        episode = min(episodes, key=lambda item: min(abs(ordinal - chosen) for chosen in item.beat_ordinals))
        index = next((i for i, chosen in enumerate(episode.beat_ordinals) if chosen > ordinal), len(episode.beat_ordinals))
        episode.beat_ordinals.insert(index, ordinal)
        seen.add(ordinal)
    return seen


def _shortlist_beats(snapshot: PrototypeSnapshot, prompt: str, runner: TaskRunner, count: int) -> set[int]:
    beats = snapshot.beats
    size = max(25, (len(beats) + 31) // 32)
    sections = [beats[start:start + size] for start in range(0, len(beats), size)]

    def shortlist(section):
        allowed = {beat.ordinal for beat in section}

        def validate(data):
            if not set(data["ordinals"]) <= allowed:
                raise ValueError("候选拍必须来自当前区段")

        try:
            return runner.run(
                "story.digest",
                {"focus": prompt, "beats": [[beat.ordinal, beat.title, (beat.summary or "")[:90]]
                                           for beat in section]},
                max_tokens=600, validate=validate, continue_truncated=False,
            )["ordinals"]
        except LLMError as exc:
            if not is_batch_error(exc):
                raise
            return [beat.ordinal for beat in sorted(section, key=lambda beat: beat.tension, reverse=True)[:6]]

    results = parallel_map(shortlist, sections, workers=16)
    selected = {ordinal for section in results for ordinal in section}
    if len(selected) < count:
        selected.update(beat.ordinal for beat in sorted(beats, key=lambda beat: beat.tension, reverse=True)[:count])
    return selected


def _compact_beat_digest(snapshot: PrototypeSnapshot, runner: TaskRunner) -> list[list[Any]]:
    # Leave output budget for ordinals and episode plans. Keep every ordinal
    # available for selection, including low-tension passages needed as setup.
    context = getattr(runner.llm, "context_tokens_for", None)
    tokens = context("arrange.plan") if callable(context) else 128_000
    summary_chars = max(0, min(120, (int(tokens or 128_000) * 2 // 3 // len(snapshot.beats) - 24) * 2 // 3))
    rows = []
    for beat in snapshot.beats:
        rows.append([beat.ordinal, beat.title[:18], (beat.summary or "")[:summary_chars], beat.tension])
    return rows


def _beat_digest(snapshot: PrototypeSnapshot) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for beat in snapshot.beats:
        result.append(
            {
                "ordinal": beat.ordinal,
                "title": beat.title,
                "summary": beat.summary,
                "function": beat.function_tag,
                "goal": beat.goal,
                "obstacle": beat.obstacle,
                "outcome": beat.outcome,
                "value_from": beat.value_from,
                "value_to": beat.value_to,
                "emotion": beat.emotion,
                "tension": beat.tension,
                "story_time": beat.story_time_text,
                "location": snapshot.entity_name(beat.location_id),
                "pov": snapshot.entity_name(beat.pov_id),
                "entities": [
                    {
                        "name": snapshot.entity_name(item.entity_id),
                        "role": item.role,
                    }
                    for item in beat.entities
                ],
                "plotlines": [
                    snapshot.plotlines.get(plotline_id)
                    for plotline_id in beat.plotlines
                ],
            }
        )
    return result


# --------------------------------------------------------------------------- scenes
def _collect_scenes(
    snapshot: PrototypeSnapshot,
    episode: PlanEpisode,
    prompt: str,
    runner: TaskRunner,
    options: ArrangeOptions,
) -> list[dict[str, Any]]:
    remaining = list(episode.beat_ordinals)
    scenes: list[dict[str, Any]] = []
    beats = snapshot.beat_by_ordinal()
    total_beats = max(1, len(episode.beat_ordinals))
    if options.mode == "video":
        min_scenes = min(_min_scene_count(episode), total_beats)
        max_beats = max(1, math.ceil(total_beats / min_scenes))
    else:
        min_scenes = 1
        max_beats = total_beats
    while remaining:
        if len(scenes) >= options.max_scenes_per_episode:
            raise ArrangementValidationError(
                f"第 {episode.no} 集的场景数超过上限 {options.max_scenes_per_episode}，"
                f"仍有 {len(remaining)} 个拍未排"
            )
        scene = _ask_scene(
            snapshot,
            episode,
            remaining,
            scenes,
            prompt,
            runner,
            options,
            min_scenes=min_scenes,
            max_beats=max_beats,
        )
        if scene is None:
            raise ArrangementValidationError(
                f"第 {episode.no} 集第 {len(scenes) + 1} 场没有生成合法场景"
            )
        ordinals = _scene_ordinals(scene)
        if not ordinals or any(ordinal not in remaining for ordinal in ordinals):
            raise ArrangementValidationError(
                f"第 {episode.no} 集第 {len(scenes) + 1} 场的 beat_ordinals 不合法"
            )
        for ordinal in ordinals:
            remaining.remove(ordinal)
        scenes.append(scene)
    _allocate_duration(episode, scene_plans=scenes, beats=beats)
    return scenes


def _episode_cast(
    snapshot: PrototypeSnapshot, episode: PlanEpisode
) -> list[dict[str, Any]]:
    """本集出场人物/地点的 T1 档案 + 逐拍外观，供 scene/shot 保持连贯。"""
    beats = snapshot.beat_by_ordinal()
    entity_ids: set[int] = set()
    appearances: dict[int, list[dict[str, Any]]] = {}
    for ordinal in episode.beat_ordinals:
        beat = beats[ordinal]
        if beat.location_id is not None:
            entity_ids.add(beat.location_id)
        if beat.pov_id is not None:
            entity_ids.add(beat.pov_id)
        for item in beat.entities:
            entity_ids.add(item.entity_id)
            appearances.setdefault(item.entity_id, []).append({
                "beat": ordinal, "role": item.role,
                "appearance": _clip(item.appearance, 320), "emotion": _clip(item.emotion, 120),
            })
    cast: list[dict[str, Any]] = []
    for entity_id in entity_ids:
        info = snapshot.entity(entity_id)
        if info is None:
            continue
        profile: dict[str, str] = {}
        for key, value in info.profile.items():
            clipped = _clip(value, 220)
            if clipped:
                profile[key] = clipped
        cast.append(
            {
                "name": info.name,
                "kind": info.kind,
                "aliases": list(info.aliases),
                "description": _clip(info.description, 400),
                "profile": profile,
                "beat_appearances": appearances.get(entity_id, []),
            }
        )
    cast.sort(key=lambda item: item["name"])
    return cast


def _scene_beat_digest(
    snapshot: PrototypeSnapshot, beat: SnapshotBeat
) -> dict[str, Any]:
    return {
        "ordinal": beat.ordinal,
        "title": beat.title,
        "summary": beat.summary,
        "function": beat.function_tag,
        "goal": beat.goal,
        "obstacle": beat.obstacle,
        "outcome": beat.outcome,
        "value_from": beat.value_from,
        "value_to": beat.value_to,
        "emotion": beat.emotion,
        "tension": beat.tension,
        "story_time": beat.story_time_text,
        "location": snapshot.entity_name(beat.location_id),
        "pov": snapshot.entity_name(beat.pov_id),
        "entities": [
            {
                "name": snapshot.entity_name(item.entity_id),
                "role": item.role,
                "appearance": _clip(item.appearance, 320),
                "emotion": _clip(item.emotion, 120),
            }
            for item in beat.entities
        ],
    }


def _min_scene_count(episode: PlanEpisode) -> int:
    """一集最少几场：每场不超过 45 秒，且至少 3 场。"""
    if not episode.duration_sec:
        return 3
    return max(3, math.ceil(episode.duration_sec / 45))


def _ask_scene(
    snapshot: PrototypeSnapshot,
    episode: PlanEpisode,
    remaining: Sequence[int],
    scenes: Sequence[Mapping[str, Any]],
    prompt: str,
    runner: TaskRunner,
    options: ArrangeOptions,
    *,
    min_scenes: int,
    max_beats: int,
) -> dict[str, Any] | None:
    beats = snapshot.beat_by_ordinal()
    payload: dict[str, Any] = {
        "prompt": prompt,
        "episode": {
            "no": episode.no,
            "title": episode.title,
            "logline": episode.logline,
            "hook": episode.hook,
            "reversal": episode.reversal,
            "cliffhanger": episode.cliffhanger,
            "duration_sec": episode.duration_sec,
            "cast": _episode_cast(snapshot, episode),
        },
        "remaining_beats": [
            _scene_beat_digest(snapshot, beats[ordinal]) for ordinal in remaining
        ],
        "scenes_so_far": [
            {key: scene.get(key) for key in ("slugline", "summary", "continuity_notes", "ordinals")}
            for scene in scenes[-3:]
        ],
        "scene_constraints": {
            "mode": options.mode,
            "form": options.form,
            "min_scenes": min_scenes,
            "current_scene_no": len(scenes) + 1,
            "remaining_beat_count": len(remaining),
            "max_beats_this_scene": max_beats,
            "max_scenes": options.max_scenes_per_episode,
        },
    }
    def normalize(data):
        if isinstance(data, dict) and isinstance(notes := data.get("continuity_notes"), list):
            if all(isinstance(note, str) for note in notes):
                return {**data, "continuity_notes": "；".join(note.strip() for note in notes if note.strip()) or None}
        return data

    normalized = None

    def validate(data):
        nonlocal normalized
        ordinals = _scene_ordinals(data)
        if not ordinals or len(set(ordinals)) != len(ordinals) or any(ordinal not in remaining for ordinal in ordinals):
            raise ValueError("beat_ordinals 必须是 remaining_beats 的非空子集，且不能重复")
        if len(ordinals) > max_beats:
            raise ValueError(f"本集至少需要 {min_scenes} 场，本场最多取 {max_beats} 个拍")
        normalized = _normalize_scene(snapshot, beats, data)

    def compact_payload():
        return {
            **payload,
            "episode": {**payload["episode"], "cast": [
                {key: item[key] for key in ("name", "kind") if key in item} for item in payload["episode"]["cast"]
            ]},
            "remaining_beats": [
                {**beat, "summary": (beat.get("summary") or "")[:100]} for beat in payload["remaining_beats"]
            ],
        }

    runner.run("arrange.scene", payload, normalize=normalize, validate=validate, compact_payload=compact_payload)
    return normalized


def _normalize_scene(
    snapshot: PrototypeSnapshot,
    beats: Mapping[int, SnapshotBeat],
    data: Mapping[str, Any],
) -> dict[str, Any]:
    ordinals = _scene_ordinals(data)
    if not ordinals or any(ordinal not in beats for ordinal in ordinals):
        raise ArrangementValidationError("场景的 beat_ordinals 为空或包含不存在的拍")
    slugline = _text(data.get("slugline")) or ""
    if not slugline:
        raise ArrangementValidationError("场景缺少 slugline")
    int_ext = _text(data.get("int_ext")) or ""
    if int_ext not in INT_EXT_VALUES:
        raise ArrangementValidationError(
            f"场景 int_ext 不合法：{int_ext!r}，只能是 内/外/内外"
        )
    time_of_day = _text(data.get("time_of_day")) or ""
    if time_of_day not in TIME_OF_DAY_VALUES:
        raise ArrangementValidationError(
            f"场景 time_of_day 不合法：{time_of_day!r}，只能是 日/夜/晨/黄昏/不定"
        )
    summary = _text(data.get("summary")) or ""
    if not summary:
        raise ArrangementValidationError("场景缺少 summary")
    location = snapshot.resolve_entity(_text(data.get("location")))
    pov = snapshot.resolve_entity(_text(data.get("pov")))
    return {
        "ordinals": ordinals,
        "slugline": slugline,
        "int_ext": int_ext,
        "location_id": location.id if location else None,
        "pov_id": pov.id if pov else None,
        "location_name": location.name if location else None,
        "pov_name": pov.name if pov else None,
        "time_of_day": time_of_day,
        "story_time_text": _text(data.get("story_time_text")) or None,
        "summary": summary,
        "continuity_notes": _text(data.get("continuity_notes")),
    }


def _scene_ordinals(data: Mapping[str, Any]) -> list[int]:
    result: list[int] = []
    raw = data.get("beat_ordinals")
    if raw is None:
        raw = data.get("ordinals")
    for value in raw or []:
        if isinstance(value, bool):
            continue
        try:
            ordinal = int(value)
        except (TypeError, ValueError):
            continue
        result.append(ordinal)
    return result


def _allocate_duration(
    episode: PlanEpisode,
    *,
    scene_plans: list[dict[str, Any]],
    beats: Mapping[int, SnapshotBeat],
) -> None:
    if not episode.duration_sec or not scene_plans:
        return
    counts = [max(1, len(scene["ordinals"])) for scene in scene_plans]
    total = sum(counts)
    used = 0
    for index, count in enumerate(counts):
        if index == len(counts) - 1:
            value = max(0, episode.duration_sec - used)
        else:
            value = int(round(episode.duration_sec * count / total))
            used += value
        scene_plans[index]["duration_sec"] = value


# --------------------------------------------------------------------------- shots
def _collect_shots(
    snapshot: PrototypeSnapshot,
    episode: PlanEpisode,
    scenes: list[dict[str, Any]],
    prompt: str,
    runner: TaskRunner,
    options: ArrangeOptions,
) -> list[dict[str, Any]]:
    """按 1–4 场一批生成镜头，再把每场镜头时长精确拟合到 scene.duration_sec。"""
    if not scenes:
        return scenes
    beats = snapshot.beat_by_ordinal()
    cast = _episode_cast(snapshot, episode)
    batch_size = max(1, options.shot_batch_scenes)
    output_limit = getattr(runner.llm, "max_tokens_for", None)
    budget = output_limit("arrange.shot") if callable(output_limit) else None
    target_per_call = max(4, min(32, budget // 300)) if budget else None
    episode_payload = {
        "no": episode.no,
        "title": episode.title,
        "logline": episode.logline,
        "hook": episode.hook,
        "reversal": episode.reversal,
        "cliffhanger": episode.cliffhanger,
        "duration_sec": episode.duration_sec,
    }

    def collect_batch(
        first: int,
        batch: Sequence[Mapping[str, Any]],
        *,
        offset_sec: int = 0,
        full_seconds: int | None = None,
        previous: str = "",
    ) -> dict[int, list[dict[str, Any]]]:
        payload = {
            "prompt": prompt,
            "episode": episode_payload,
            "cast": cast,
            "scenes": [_shot_scene_payload(snapshot, beats, first + index, scene, options)
                       for index, scene in enumerate(batch)],
            "constraints": {
                "min_shot_ms": options.shot_min_ms,
                "max_shot_ms": options.shot_max_ms,
                "target_avg_shot_ms": 3500,
                "shot_size": ["特写", "近景", "中景", "远景"],
                "camera_mov": ["定", "拉", "推"],
                "camera_angle": ["平", "俯", "仰"],
            },
        }
        seconds = int(batch[0].get("duration_sec") or 0)
        if full_seconds is not None:
            payload["scene_segment"] = {
                "start_sec": offset_sec, "end_sec": offset_sec + seconds,
                "full_scene_sec": full_seconds, "previous_shot": previous,
            }
        left_seconds = seconds // 2
        right_seconds = seconds - left_seconds
        can_split_scene = seconds >= 8 and all(
            math.ceil(part * 1000 / options.shot_max_ms) <= part * 1000 // options.shot_min_ms
            for part in (left_seconds, right_seconds)
        )
        parsed: dict[int, list[dict[str, Any]]] = {}

        def validate(data):
            nonlocal parsed
            errors, parsed = _normalize_shot_batch(data, batch, first, options)
            if errors:
                raise ArrangementValidationError("；".join(errors), details={"findings": errors})

        try:
            runner.run(
                "arrange.shot", payload, validate=validate,
                retry_truncated=len(batch) == 1 and not can_split_scene,
            )
            return parsed
        except LLMError as exc:
            if not is_length_error(exc):
                raise
            if len(batch) > 1:
                middle = len(batch) // 2
                return {**collect_batch(first, batch[:middle]), **collect_batch(first + middle, batch[middle:])}
            if not can_split_scene:
                raise
            total = full_seconds if full_seconds is not None else seconds
            left = {**batch[0], "duration_sec": left_seconds}
            right = {**batch[0], "duration_sec": right_seconds}
            head = collect_batch(first, [left], offset_sec=offset_sec, full_seconds=total, previous=previous)[first]
            tail = collect_batch(
                first, [right], offset_sec=offset_sec + left_seconds, full_seconds=total,
                previous=head[-1]["description"],
            )[first]
            fitted = []
            for shots, duration in ((head, left_seconds), (tail, right_seconds)):
                times = _fit_durations(
                    [shot["duration_ms"] for shot in shots], duration * 1000,
                    options.shot_min_ms, options.shot_max_ms,
                )
                fitted.extend({**shot, "duration_ms": time} for shot, time in zip(shots, times))
            return {first: fitted}

    batches = []
    start = 0
    while start < len(scenes):
        end = min(start + batch_size, len(scenes))
        if target_per_call is not None:
            expected = 0
            for index in range(start, end):
                target_ms, minimum, _ = _shot_bounds(scenes[index], options)
                estimated = max(minimum, round(target_ms / 3500))
                if index > start and expected + estimated > target_per_call:
                    end = index
                    break
                expected += estimated
        batches.append((start, end))
        start = end
    plans = parallel_map(
        lambda span: collect_batch(span[0] + 1, scenes[span[0]:span[1]]),
        batches, workers=options.max_workers,
    )
    shot_by_scene = {ordinal: shots for batch in plans for ordinal, shots in batch.items()}
    missing = [
        ordinal
        for ordinal in range(1, len(scenes) + 1)
        if ordinal not in shot_by_scene
    ]
    if missing:
        raise ArrangementValidationError(
            f"第 {episode.no} 集缺少镜头表：场次 {missing}"
        )
    _fit_shot_times(episode, scenes, shot_by_scene, options)
    return scenes


def _shot_scene_payload(
    snapshot: PrototypeSnapshot,
    beats: Mapping[int, SnapshotBeat],
    ordinal: int,
    scene: Mapping[str, Any],
    options: ArrangeOptions,
) -> dict[str, Any]:
    target_ms, min_shots, max_shots = _shot_bounds(scene, options)
    target_shots = max(
        min_shots,
        min(max_shots, int(round(target_ms / 3500))) if target_ms else min_shots,
    )
    return {
        "scene_ordinal": ordinal,
        "slugline": scene.get("slugline"),
        "int_ext": scene.get("int_ext"),
        "location": scene.get("location_name"),
        "pov": scene.get("pov_name"),
        "time_of_day": scene.get("time_of_day"),
        "story_time_text": scene.get("story_time_text"),
        "summary": scene.get("summary"),
        "continuity_notes": scene.get("continuity_notes"),
        "duration_sec": scene.get("duration_sec"),
        "target_ms": target_ms,
        "min_shots": min_shots,
        "max_shots": max_shots,
        "target_shots": target_shots,
        "beats": [
            _scene_beat_digest(snapshot, beats[item])
            for item in scene.get("ordinals") or []
        ],
    }


def _shot_bounds(
    scene: Mapping[str, Any], options: ArrangeOptions
) -> tuple[int, int, int]:
    target_ms = max(0, int(scene.get("duration_sec") or 0)) * 1000
    if target_ms <= 0:
        return 0, 1, 1
    min_shots = max(1, math.ceil(target_ms / options.shot_max_ms))
    max_shots = max(min_shots, target_ms // options.shot_min_ms)
    return target_ms, min_shots, max_shots


def _normalize_shot_batch(
    data: Mapping[str, Any],
    batch: Sequence[Mapping[str, Any]],
    first_ordinal: int,
    options: ArrangeOptions,
) -> tuple[list[str], dict[int, list[dict[str, Any]]]]:
    errors: list[str] = []
    raw_scenes = data.get("scenes")
    if not isinstance(raw_scenes, list) or not raw_scenes:
        return ["scenes 必须是非空数组"], {}
    expected = {first_ordinal + offset: scene for offset, scene in enumerate(batch)}
    parsed: dict[int, list[dict[str, Any]]] = {}
    for raw in raw_scenes:
        if not isinstance(raw, Mapping):
            errors.append("scenes 里存在非对象元素")
            continue
        try:
            ordinal = int(raw.get("scene_ordinal"))
        except (TypeError, ValueError):
            errors.append("镜头表缺少合法的 scene_ordinal")
            continue
        if ordinal not in expected:
            errors.append(f"scene_ordinal={ordinal} 不在本批场次内")
            continue
        if ordinal in parsed:
            errors.append(f"scene_ordinal={ordinal} 重复")
            continue
        scene = expected[ordinal]
        target_ms, min_shots, max_shots = _shot_bounds(scene, options)
        raw_shots = raw.get("shots")
        if not isinstance(raw_shots, list) or not raw_shots:
            errors.append(f"第 {ordinal} 场 shots 必须是非空数组")
            continue
        if not (min_shots <= len(raw_shots) <= max_shots):
            errors.append(
                f"第 {ordinal} 场镜头数必须在 {min_shots}–{max_shots} 之间"
                f"（当前 {len(raw_shots)}，目标时长 {target_ms}ms）"
            )
            continue
        shots: list[dict[str, Any]] = []
        for index, raw_shot in enumerate(raw_shots, start=1):
            if not isinstance(raw_shot, Mapping):
                errors.append(f"第 {ordinal} 场第 {index} 镜不是对象")
                continue
            duration = _positive_int(raw_shot.get("duration_ms"))
            if duration is None or not (
                options.shot_min_ms <= duration <= options.shot_max_ms
            ):
                errors.append(
                    f"第 {ordinal} 场第 {index} 镜 duration_ms 必须在 "
                    f"{options.shot_min_ms}–{options.shot_max_ms} 之间"
                )
                continue
            shot_size = _text(raw_shot.get("shot_size"))
            camera_mov = _text(raw_shot.get("camera_mov"))
            camera_angle = _text(raw_shot.get("camera_angle"))
            camera_pos = _text(raw_shot.get("camera_pos"))
            camera_zoom = _text(raw_shot.get("camera_zoom"))
            description = _text(raw_shot.get("description"))
            if shot_size not in SHOT_SIZE_VALUES:
                errors.append(f"第 {ordinal} 场第 {index} 镜 shot_size 不合法")
            if camera_mov not in CAMERA_MOV_VALUES:
                errors.append(f"第 {ordinal} 场第 {index} 镜 camera_mov 不合法")
            if camera_angle not in CAMERA_ANGLE_VALUES:
                errors.append(f"第 {ordinal} 场第 {index} 镜 camera_angle 不合法")
            if not camera_pos:
                errors.append(f"第 {ordinal} 场第 {index} 镜缺少 camera_pos")
            if not camera_zoom:
                errors.append(f"第 {ordinal} 场第 {index} 镜缺少 camera_zoom")
            if not description:
                errors.append(f"第 {ordinal} 场第 {index} 镜缺少 description")
            if errors:
                continue
            shots.append(
                {
                    "duration_ms": duration,
                    "shot_size": shot_size,
                    "camera_pos": camera_pos,
                    "camera_mov": camera_mov,
                    "camera_zoom": camera_zoom,
                    "camera_angle": camera_angle,
                    "effect": _text(raw_shot.get("effect")) or "无",
                    "description": description,
                }
            )
        if len(shots) == len(raw_shots):
            parsed[ordinal] = shots
    missing = [ordinal for ordinal in expected if ordinal not in parsed]
    if missing:
        errors.append(f"缺少场次镜头表：{missing}")
    return errors, parsed


def _fit_shot_times(
    episode: PlanEpisode,
    scenes: Sequence[dict[str, Any]],
    shot_by_scene: Mapping[int, list[dict[str, Any]]],
    options: ArrangeOptions,
) -> None:
    cursor = 0
    for ordinal, scene in enumerate(scenes, start=1):
        shots = list(shot_by_scene[ordinal])
        target_ms = max(0, int(scene.get("duration_sec") or 0)) * 1000
        durations = _fit_durations(
            [int(shot["duration_ms"]) for shot in shots],
            target_ms,
            options.shot_min_ms,
            options.shot_max_ms,
        )
        fitted: list[dict[str, Any]] = []
        for index, (shot, duration) in enumerate(zip(shots, durations), start=1):
            start_ms = cursor
            end_ms = start_ms + duration
            fitted.append(
                {
                    "ordinal": index,
                    "start_ms": start_ms,
                    "end_ms": end_ms,
                    "time_ms": duration,
                    "shot_size": shot["shot_size"],
                    "camera_pos": shot["camera_pos"],
                    "camera_mov": shot["camera_mov"],
                    "camera_zoom": shot["camera_zoom"],
                    "camera_angle": shot["camera_angle"],
                    "effect": shot["effect"],
                    "description": shot["description"],
                }
            )
            cursor = end_ms
        scene["shots"] = fitted
    expected_ms = sum(int(scene.get("duration_sec") or 0) for scene in scenes) * 1000
    if cursor != expected_ms:
        raise ArrangementValidationError(
            f"第 {episode.no} 集镜头总时长 {cursor}ms 与本集分配时长 {expected_ms}ms 不一致"
        )


def _fit_durations(
    raw: Sequence[int], target_ms: int, min_ms: int, max_ms: int
) -> list[int]:
    count = len(raw)
    if count <= 0:
        raise ArrangementValidationError("场景没有镜头")
    if target_ms < count * min_ms or target_ms > count * max_ms:
        raise ArrangementValidationError(
            f"场景时长 {target_ms}ms 无法容纳 {count} 个 {min_ms}–{max_ms}ms 的镜头"
        )
    weights = [max(min_ms, min(max_ms, int(value))) for value in raw]
    total = sum(weights)
    durations = [
        max(min_ms, min(max_ms, int(round(weight * target_ms / total))))
        for weight in weights
    ]
    diff = target_ms - sum(durations)
    guard = 0
    while diff:
        moved = False
        for index in range(count):
            if diff > 0 and durations[index] < max_ms:
                durations[index] += 1
                diff -= 1
                moved = True
            elif diff < 0 and durations[index] > min_ms:
                durations[index] -= 1
                diff += 1
                moved = True
            if diff == 0:
                break
        guard += 1
        if not moved or guard > 100_000:
            raise ArrangementValidationError("镜头时长无法精确拟合到场景时长")
    return durations


# --------------------------------------------------------------------------- persist
def _persist(
    snapshot: PrototypeSnapshot,
    plan: Plan,
    scene_plans: Sequence[tuple[PlanEpisode, list[dict[str, Any]]]],
    options: ArrangeOptions,
) -> tuple[int, int, int, int]:
    db = open_db(snapshot.db_path)
    has_scene_beat = bool(
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='T3_3_scene_beat'"
        ).fetchone()
    )
    has_shot = bool(
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='T3_4_shot'"
        ).fetchone()
    )
    if options.mode == "video" and not has_shot:
        db.close()
        raise ArrangementValidationError(
            "当前数据库没有 T3_4_shot 表，无法保存视频编排；请先把库迁移到 v22"
        )
    try:
        with db.transaction():
            manuscript_id = int(
                db.execute(
                    "INSERT INTO T3_5_manuscript (title, logline, form, word_count) VALUES (?, ?, ?, 0)",
                    (plan.title, plan.logline, plan.form),
                ).lastrowid
            )
            episode_count = 0
            scene_count = 0
            shot_count = 0
            timed = plan.form == "script"
            for episode, scenes in scene_plans:
                episode_id = int(
                    db.execute(
                        """
                        INSERT INTO T3_1_episode
                          (no, title, logline, hook, cliffhanger, reversal,
                           duration_sec, word_count, manuscript_id)
                        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
                        """,
                        (
                            episode.no,
                            episode.title,
                            episode.logline,
                            episode.hook,
                            episode.cliffhanger,
                            episode.reversal,
                            episode.duration_sec if timed else None,
                            manuscript_id,
                        ),
                    ).lastrowid
                )
                episode_count += 1
                for ordinal, scene in enumerate(scenes, start=1):
                    scene_id = int(
                        db.execute(
                            """
                            INSERT INTO T3_2_scene
                              (episode_id, ordinal, slugline, int_ext,
                               location_entity_id, time_of_day, story_time_text, summary,
                               duration_sec, word_count, pov_entity_id)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
                            """,
                            (
                                episode_id,
                                ordinal,
                                scene["slugline"],
                                scene["int_ext"],
                                scene.get("location_id"),
                                scene["time_of_day"],
                                scene.get("story_time_text"),
                                scene["summary"],
                                scene.get("duration_sec") if timed else None,
                                scene.get("pov_id"),
                            ),
                        ).lastrowid
                    )
                    scene_count += 1
                    if has_scene_beat:
                        for beat_ordinal in scene["ordinals"]:
                            beat = snapshot.beat_by_ordinal()[beat_ordinal]
                            db.execute(
                                "INSERT INTO T3_3_scene_beat (scene_id, beat_id) VALUES (?, ?)",
                                (scene_id, beat.id),
                            )
                    if options.mode == "video":
                        shots = scene.get("shots")
                        if not shots:
                            raise ArrangementValidationError(
                                f"第 {episode.no} 集第 {ordinal} 场没有镜头，无法保存视频编排"
                            )
                        for shot in shots:
                            db.execute(
                                """
                                INSERT INTO T3_4_shot
                                  (scene_id, ordinal, start_ms, end_ms, time_ms,
                                   shot_size, camera_pos, camera_mov, camera_zoom,
                                   camera_angle, effect, description)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                """,
                                (
                                    scene_id,
                                    shot["ordinal"],
                                    shot["start_ms"],
                                    shot["end_ms"],
                                    shot["time_ms"],
                                    shot["shot_size"],
                                    shot["camera_pos"],
                                    shot["camera_mov"],
                                    shot["camera_zoom"],
                                    shot["camera_angle"],
                                    shot["effect"],
                                    shot["description"],
                                ),
                            )
                            shot_count += 1
        return manuscript_id, episode_count, scene_count, shot_count
    finally:
        db.close()


def _write_report(
    snapshot: PrototypeSnapshot,
    plan: Plan,
    scene_plans: Sequence[tuple[PlanEpisode, list[dict[str, Any]]]],
    manuscript_id: int,
    options: ArrangeOptions,
) -> Path:
    path = (
        Path(options.report_path).expanduser()
        if options.report_path is not None
        else Path(f"{snapshot.db_path}.manuscript-{manuscript_id}.report.json")
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "manuscript_id": manuscript_id,
        "title": plan.title,
        "form": plan.form,
        "mode": options.mode,
        "shot_count": sum(
            len(scene.get("shots") or [])
            for _episode, scenes in scene_plans
            for scene in scenes
        ),
        "episodes": [
            {
                "no": episode.no,
                "title": episode.title,
                "logline": episode.logline,
                "hook": episode.hook,
                "reversal": episode.reversal,
                "cliffhanger": episode.cliffhanger,
                "duration_sec": episode.duration_sec,
                "beats": episode.beat_ordinals,
                "scenes": [
                    {
                        "slugline": scene["slugline"],
                        "beats": scene["ordinals"],
                        "summary": scene["summary"],
                        "continuity_notes": scene.get("continuity_notes"),
                        "duration_sec": scene.get("duration_sec"),
                        "shots": [
                            {
                                "ordinal": shot["ordinal"],
                                "start_ms": shot["start_ms"],
                                "end_ms": shot["end_ms"],
                                "time_ms": shot["time_ms"],
                                "shot_size": shot["shot_size"],
                                "camera_pos": shot["camera_pos"],
                                "camera_mov": shot["camera_mov"],
                                "camera_zoom": shot["camera_zoom"],
                                "camera_angle": shot["camera_angle"],
                                "effect": shot["effect"],
                                "description": shot["description"],
                            }
                            for shot in scene.get("shots") or []
                        ],
                    }
                    for scene in scenes
                ],
            }
            for episode, scenes in scene_plans
        ],
        "dropped": [
            {"beat_id": item.beat_id, "title": item.title, "reason": item.reason}
            for item in plan.dropped
        ],

    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def _text(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _positive_int(value: Any) -> int | None:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def _clip(value: Any, limit: int) -> str | None:
    text = _text(value)
    if text is None:
        return None
    if len(text) <= limit:
        return text
    return text[: max(0, limit - 1)].rstrip() + "…"


__all__ = ["arrange_db"]
