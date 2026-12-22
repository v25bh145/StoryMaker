"""模板抽象与实例化服务。"""
from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path
from typing import Any

from ..db.persist import persist
from ..errors import (
    LLMError,
    PersistenceError,
    TemplateLeakageError,
    TemplateValidationError,
)
from ..extract.runner import TaskRunner, is_batch_error, parallel_map
from ..llm import LLM, require_llm
from ..prompts import PromptRegistry
from ..serve import observe
from ..types import (
    InstantiateResult,
    TemplateOptions,
    TemplateResult,
    Warning,
)
from .convert import prototype_from_output
from .digest import load_digest
from .enrich import enrich_prototype
from .validate import (
    load_lexicon,
    reject_template_markers,
    validate_instance,
    validate_template_shape,
)


def _runner(
    llm: LLM | None, prompts: PromptRegistry | None, options: TemplateOptions
) -> TaskRunner:
    return TaskRunner(
        llm=require_llm(llm),
        prompts=prompts or PromptRegistry(),
        options=options,  # type: ignore[arg-type]
    )


REPAIR_PROMPT = (
    "上一个输出没有通过模板校验：\n{issues}\n"
    "请只返回修正后的单个 JSON object：保持原有结构与 key/ordinal 对齐，"
    "只改违规的名字和文本。模板只保留功能骨架：meta 只写 kind=\"template\" 与 "
    "language（可留一句抽象 synopsis），不写 title/logline/premise；不写 edges 与 "
    "world_rules；拍必须是纯功能句（欲望→阻碍→结果→价值翻转），不得出现具体人物、"
    "地点、物件、交通工具、天气、食物、身体动作、职业、年龄、次数或时间跨度，也不得写"
    "「交通延误」「初吻」这类具体事件；情节线、伏笔、主题名要抽象到功能层级。"
)

# 大体量的故事 JSON 整份回传会显著放大请求，修复时保留校验提示即可。
INSTANCE_REPAIR_OUTPUT_CHARS = 24_000


def _issues(exc: Exception) -> str:
    details = getattr(exc, "details", None) or {}
    findings = [str(item) for item in details.get("findings") or []]
    if findings:
        lines = findings[:10]
    else:
        lines = [str(getattr(exc, "message", exc))]
        context = {
            key: value
            for key, value in details.items()
            if key not in {"findings", "warnings"}
        }
        if context:
            lines.append(json.dumps(context, ensure_ascii=False))
    return "\n".join(f"- {line}" for line in lines)


def _abstract_digest(runner: TaskRunner, digest: dict[str, Any]) -> dict[str, Any]:
    beats = digest["beats"]
    if len(beats) <= 160:
        return digest

    # Summarize consecutive sections before building one work-wide template.
    # Every beat reaches a section request, and selected beats keep their references.
    size = max(80, (len(beats) + 31) // 32)
    sections = [beats[start:start + size] for start in range(0, len(beats), size)]

    def summarize(section):
        allowed = {beat["ordinal"] for beat in section}

        def validate(result):
            if not set(result["ordinals"]) <= allowed:
                raise ValueError("关键拍编号必须在当前区段内")

        try:
            return runner.run(
                "story.digest",
                {"beats": [{key: beat[key] for key in ("ordinal", "title", "summary", "goal", "outcome")}
                           for beat in section]},
                scope=f"beats={section[0]['ordinal']}-{section[-1]['ordinal']}",
                max_tokens=600, validate=validate, continue_truncated=False,
            )
        except LLMError as exc:
            if not is_batch_error(exc):
                raise
            positions = sorted({0, len(section) // 2, len(section) - 1})
            selected = [section[index] for index in positions]
            return {
                "ordinals": [beat["ordinal"] for beat in selected],
                "overview": "，".join(beat["summary"] or beat["title"] for beat in selected)[:140],
            }

    summaries = parallel_map(
        summarize, sections, workers=16,
        progress=lambda done, total: observe.emit_phase("梳理原作各段转折", done=done, total=total),
    )
    chosen = {ordinal for section in summaries for ordinal in section["ordinals"]}
    chosen.update((beats[0]["ordinal"], beats[-1]["ordinal"]))
    selected = [beat for beat in beats if beat["ordinal"] in chosen]
    names = {item["name"] for beat in selected for item in beat["entities"]}
    entities = sorted(digest["entities"], key=lambda row: row["name"] in names, reverse=True)[:36]
    characters = sorted(digest["characters"], key=lambda row: row["name"] in names, reverse=True)[:36]
    names.update(item["name"] for item in characters + entities)
    plotlines = {name for beat in selected for name in beat["plotlines"]}
    return {
        **digest, "sections": summaries, "beats": selected, "characters": characters, "entities": entities,
        "relations": [row for row in digest["relations"] if row["from"] in names and row["to"] in names][:100],
        "edges": [row for row in digest["edges"] if row["from"] in chosen and row["to"] in chosen],
        "plotlines": [row for row in digest["plotlines"] if row["name"] in plotlines][:48],
        "foreshadows": sorted(digest["foreshadows"], key=lambda row: row["importance"], reverse=True)[:48],
        "world_rules": digest["world_rules"][:24],
        "themes": digest["themes"][:24],
    }


def _write_instance_body(db):
    """Start the editable manuscript from the instantiated beats, never the source template."""
    title, form = db.execute("SELECT title,kind FROM T0_1_meta WHERE id=1").fetchone()
    manuscript = db.execute("INSERT INTO T3_5_manuscript(title,form) VALUES (?,?)", (title, form)).lastrowid
    chapter = db.execute("INSERT INTO T3_1_episode(no,title,manuscript_id) VALUES (1,?,?)",
                         (title, manuscript)).lastrowid
    for beat, ordinal, name, summary in db.execute("SELECT id,ordinal,title,summary FROM T2_1_beat ORDER BY ordinal"):
        md = summary or name
        scene = db.execute("""INSERT INTO T3_2_scene(episode_id,ordinal,slugline,summary,body_md,word_count)
            VALUES (?,?,?,?,?,?)""", (chapter, ordinal, name, summary, md, len("".join(md.split())))).lastrowid
        db.execute("INSERT INTO T3_3_scene_beat(scene_id,beat_id) VALUES (?,?)", (scene, beat))


def _abstract_prototype(runner, digest, opts, lexicon, history=None):
    """调模型 → 落成原型 → 形状校验；失败时把错误附回去重试（§10.3-7）。"""
    attempts = max(0, opts.max_repair_attempts) + 1
    for attempt in range(attempts):
        data = runner.run(
            "template.abstract", {"source": digest}, history=history or (), include_schema_requirements=True
        )
        try:
            prototype = prototype_from_output(data, template=True)
            check = validate_template_shape(
                prototype, options=opts, lexicon=lexicon
            )
            return prototype, check
        except (TemplateValidationError, TemplateLeakageError) as exc:
            if attempt + 1 >= attempts:
                raise
            previous = json.dumps(data, ensure_ascii=False)
            history = (
                {"role": "user", "content": REPAIR_PROMPT.format(issues=_issues(exc))[:4000]},
            )
            if len(previous) <= INSTANCE_REPAIR_OUTPUT_CHARS:
                history = ({"role": "assistant", "content": previous}, *history)
    raise AssertionError("unreachable")


def _warnings(check_warnings: list[str]) -> tuple[Warning, ...]:
    return tuple(
        Warning(code="template.leakage", message=message, context={})
        for message in check_warnings
    )


def abstract_template_db(
    source_db: str | Path,
    out_db: str | Path,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: TemplateOptions | None = None,
) -> TemplateResult:
    opts = options or TemplateOptions()
    source = Path(source_db).expanduser()
    target = Path(out_db).expanduser()
    if not source.exists():
        raise TemplateValidationError(
            "源 DB 不存在", details={"path": str(source)}
        )
    if target.resolve() == source.resolve():
        raise PersistenceError("模板输出不能覆盖源故事库")
    if target.exists() and not opts.overwrite:
        raise PersistenceError(
            "模板 DB 已存在；需要 overwrite=True", details={"path": str(target)}
        )
    observe.emit_phase("读取故事资料")
    digest = load_digest(source)
    lexicon = load_lexicon(source)
    runner = _runner(llm, prompts, opts)
    observe.emit_phase("提炼故事模板", done=1, total=3)
    prototype, check = _abstract_prototype(runner, _abstract_digest(runner, digest), opts, lexicon)
    observe.emit_phase("保存模板", done=2, total=3)
    observe.begin_commit(str(target))
    persisted = persist(prototype, None, target, story=False, overwrite=opts.overwrite)
    _ = persisted
    characters = [e for e in prototype.entities if e.kind == "character"]
    return TemplateResult(
        template_db=target,
        beat_count=len(prototype.beats),
        character_count=len(characters),
        role_counts=dict(check.role_counts),
        warnings=_warnings(check.warnings),
        usage=runner.usage,
        prompt_versions=dict(runner.prompt_versions or {}),
    )


def _normalize_instance(data: Any) -> Any:
    """Normalize supported output variants before applying the instance schema."""
    if not isinstance(data, dict):
        return data
    entities = data.get("entities")
    for entity in entities if isinstance(entities, list) else ():
        if isinstance(entity, dict):
            if entity.get("kind") in ("vehicle", "weapon", "tool"):
                entity["kind"] = "item"
            entity.setdefault("importance", 3)
    # Collapse duplicate declarations only when the identity and kind agree.
    if isinstance(entities, list):
        seen = {}
        unique = []
        for entity in entities:
            if isinstance(entity, dict) and entity.get("key") and entity.get("name"):
                identity = (str(entity["key"]), str(entity["name"]), str(entity.get("kind")))
                if identity in seen:
                    prior = seen[identity]
                    prior.update({key: value for key, value in entity.items() if value and not prior.get(key)})
                    continue
                seen[identity] = entity
            unique.append(entity)
        data["entities"] = unique
    statuses = {"start": "planted", "setup": "planted", "hint": "emphasized",
                "payoff": "paid", "resolved": "paid", "subvert": "subverted"}
    events = data.get("foreshadow_beats")
    for event in events if isinstance(events, list) else ():
        if isinstance(event, dict) and isinstance(event.get("status"), str):
            event["status"] = statuses.get(event["status"], event["status"])
    beats = data.get("beats")
    if isinstance(beats, list):
        used = {beat["story_time_order"] for beat in beats if isinstance(beat, dict)
                and type(beat.get("story_time_order")) is int}
        for beat in beats:
            if not isinstance(beat, dict):
                continue
            for field, aliases in (("characters", ("name",)), ("plotlines", ("plotline", "name"))):
                refs = beat.get(field)
                for ref in refs if isinstance(refs, list) else ():
                    if isinstance(ref, dict) and "key" not in ref:
                        for alias in aliases:
                            if isinstance(ref.get(alias), str) and ref[alias].strip():
                                ref["key"] = ref[alias]
                                break
            if "story_time_order" in beat:
                continue
            rank = beat.get("ordinal")
            if type(rank) is not int or rank < 1 or rank in used:
                rank = next(i for i in range(1, len(used) + 2) if i not in used)
            beat["story_time_order"] = rank
            used.add(rank)
    edges = data.get("edges")
    if isinstance(edges, list):
        for edge in edges:
            if isinstance(edge, dict):
                edge.setdefault("kind", "echoes")
                for field in ("from", "to"):
                    value = edge.get(field)
                    if isinstance(value, str):
                        digits = value.strip()
                        if 0 < len(digits) <= 9 and digits.isascii() and digits.isdecimal():
                            edge[field] = int(digits)
    foreshadows = data.get("foreshadows")
    if isinstance(foreshadows, list):
        for foreshadow in foreshadows:
            if isinstance(foreshadow, dict):
                foreshadow.setdefault("importance", 3)
    for field in ("relations", "relation_beats"):
        rows = data.get(field)
        for row in rows if isinstance(rows, list) else ():
            if isinstance(row, dict):
                row.setdefault("publicity", "public")
    for table, field in (("facts", "truth"), ("relations", "directed")):
        rows = data.get(table)
        for row in rows if isinstance(rows, list) else ():
            if isinstance(row, dict) and isinstance(row.get(field), str):
                value = row[field].strip().lower()
                if value in {"true", "false"}:
                    row[field] = value == "true"
    return data


def _number_rows(story):
    """Ephemeral diagnosis addresses, independent of keys and narrative ordering."""
    return {k: [{"_row": i, **row} if isinstance(row, dict) else row for i, row in enumerate(v, 1)]
            if isinstance(v, list) else v for k, v in story.items()}


def _merge_diagnosis(story, output):
    """Only patch existing numbered rows. The complete result is validated afterwards."""
    if not isinstance(output, dict) or not output or not output.keys() <= {"edits", "changes"}:
        return output
    changes, edits = output.get("changes", {}), output.get("edits", [])
    if not isinstance(changes, dict) or not changes.keys() <= story.keys() or not isinstance(edits, list):
        raise ValueError("诊断需要有效的 changes 和 edits")
    candidate = deepcopy({**story, **changes})
    for table in changes:
        if isinstance(candidate[table], list):
            for row in candidate[table]:
                if isinstance(row, dict):
                    row.pop("_row", None)
    for edit in edits:
        if not isinstance(edit, list) or len(edit) != 3:
            raise ValueError("每项诊断修正需给出数组名、行号和修改字段")
        table, number, fields = edit
        rows = candidate.get(table) if isinstance(table, str) else None
        if (not isinstance(rows, list) or table in changes or type(number) is not int or not 1 <= number <= len(rows)
                or not isinstance(rows[number - 1], dict) or not isinstance(fields, dict) or "_row" in fields):
            raise ValueError("无效的修正，请按原数组的 _row 编号定位，不要同时替换该数组")
        rows[number - 1].update(fields)
    return candidate


def instantiate_template_db(
    template_db: str | Path,
    out_db: str | Path,
    prompt: str,
    *,
    llm: LLM | None = None,
    prompts: PromptRegistry | None = None,
    options: TemplateOptions | None = None,
) -> InstantiateResult:
    opts = options or TemplateOptions()
    template = Path(template_db).expanduser()
    target = Path(out_db).expanduser()
    if not template.exists():
        raise TemplateValidationError(
            "模板 DB 不存在", details={"path": str(template)}
        )
    if target.resolve() == template.resolve():
        raise PersistenceError("故事库输出位置不能与模板相同")
    if target.exists() and not opts.overwrite:
        raise PersistenceError(
            "实例 DB 已存在；需要 overwrite=True", details={"path": str(target)}
        )
    observe.emit_phase("读取故事模板")
    reject_template_markers(template)
    digest = load_digest(template)
    template_names = {
        str(item.get("name"))
        for key in ("characters", "entities")
        for item in digest.get(key, [])
        if item.get("name")
    }
    _check_template_digest(digest, opts)
    runner = _runner(llm, prompts, opts)
    warnings: list[Warning] = []
    observe.emit_phase("根据模板生成故事", done=1, total=3)

    def validate_output(output: dict[str, Any]) -> None:
        try:
            candidate = prototype_from_output(output, template=False)
            validate_instance(candidate, template_names=template_names)
        except TemplateValidationError as exc:
            raise ValueError(str(exc)) from exc

    data = runner.run(
        "template.instantiate",
        {"template": digest, "prompt": prompt, "禁止沿用的模板名称": sorted(template_names)},
        normalize=_normalize_instance,
        include_schema_requirements=True,
        validate=validate_output,
        max_repair_output_chars=INSTANCE_REPAIR_OUTPUT_CHARS,
    )
    if opts.diagnose:
        def normalize_diagnosis(output):
            return _normalize_instance(_merge_diagnosis(data, output))

        try:
            data = runner.run(
                "template.diagnose",
                {"story": _number_rows(data), "prompt": prompt, "禁止沿用的模板名称": sorted(template_names)},
                normalize=normalize_diagnosis,
                validate=validate_output,
                max_repair_output_chars=INSTANCE_REPAIR_OUTPUT_CHARS,
            )
        except LLMError as exc:
            warnings.append(
                Warning(
                    code="template.diagnose",
                    message=f"诊断 pass 未完成，保留首轮输出：{exc}",
                    context={},
                )
            )
    prototype = prototype_from_output(data, template=False)
    if opts.enrich:
        notes = enrich_prototype(prototype)
        warnings.extend(
            Warning(code="template.enrich", message=note, context={})
            for note in notes
        )
    observe.emit_phase("校验并保存故事库", done=2, total=3)
    validate_instance(prototype, template_names=template_names)
    observe.begin_commit(str(target))
    persisted = persist(prototype, None, target, story=False, overwrite=opts.overwrite,
                        finalize=_write_instance_body)
    return InstantiateResult(
        db_path=target,
        counts=persisted.counts,
        warnings=tuple(warnings),
        usage=runner.usage,
        prompt_versions=dict(runner.prompt_versions or {}),
    )


def _check_template_digest(digest: dict[str, Any], options: TemplateOptions) -> None:
    beats = digest.get("beats") or []
    characters = digest.get("characters") or []
    entities = digest.get("entities") or []
    if not (options.min_beats <= len(beats) <= options.max_beats):
        raise TemplateValidationError(
            f"模板拍数必须为 {options.min_beats}–{options.max_beats}，实际 {len(beats)}"
        )
    if not (3 <= len(characters) <= options.max_characters):
        raise TemplateValidationError(
            f"模板人物数必须为 3–{options.max_characters}，实际 {len(characters)}"
        )
    if not any(item.get("kind") == "location" for item in entities):
        raise TemplateValidationError("模板至少需要一个 location 实体")


__all__ = ["abstract_template_db", "instantiate_template_db"]
