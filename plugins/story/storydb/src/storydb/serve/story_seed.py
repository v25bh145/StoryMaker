"""Generate and approve the opening of a new story."""
from __future__ import annotations

import os
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

from ..db.database import StoryDB, create_db, schema_sql
from ..errors import LLMOutputError, StoryDBError
from ..extract.runner import TaskRunner, _validate, parallel_map
from ..fsutil import fsync_dir, fsync_file
from ..llm import require_llm
from ..prompts import PromptRegistry
from ..types import BuildOptions
from . import data, observe, read, records, story_generate
from .beat_summary import _checked_edits

FORMS = {"novel", "short_story", "script", "treatment", "outline", "synopsis"}
MAX_OPENINGS = 16
OPENING_TASK = "story.opening"
ANGLES = (
    "从异常出现的一刻切入", "从主角主动冒险切入", "让另一名人物意外闯入", "用倒计时加剧冲突",
    "从一次错误判断切入", "从代价意外变大切入", "从熟悉的日常遭到破坏切入", "从证据互相矛盾切入",
    "从对手先行动切入", "让主角必须当场取舍", "让主角的办法适得其反", "从一件关键物品易手切入",
    "让求助变成一场交易", "从一条约定被打破切入", "从一个旁观者发现异样切入", "从后果倒推导火索",
)


def _scaffold(db, opening, form):
    title = opening["title"].strip()
    scene = (opening.get("scene") or "").strip() or None
    summary = (opening.get("summary") or "").strip() or None
    db.execute("INSERT INTO T0_1_meta(id,title,kind) VALUES (1,?,?)", (title, form))
    db.execute("INSERT INTO T1_1_timeline(id,name,kind) VALUES (1,'主线','main')")
    db.execute("INSERT INTO T3_5_manuscript(id,title,form) VALUES (1,?,?)", (title, form))
    db.execute("INSERT INTO T3_1_episode(id,no,title,manuscript_id) VALUES (1,1,?,1)", (scene or title,))
    db.execute("INSERT INTO T3_2_scene(id,episode_id,ordinal,slugline,summary) VALUES (1,1,1,?,?)",
               (scene, summary))


def _execute_opening(db, plan, edits=None):
    if set(plan) != {"operations"} or not plan["operations"] or any(
        operation["op"] != "insert" for operation in plan["operations"]
    ):
        raise ValueError("开场建库需要新增节点和关联，不修改已有记录")
    changes = story_generate._execute(db, plan, edits)
    if not db.execute("SELECT 1 FROM T3_3_scene_beat WHERE scene_id = 1").fetchone() or db.execute(
        "SELECT 1 FROM T2_1_beat b WHERE NOT EXISTS (SELECT 1 FROM T3_3_scene_beat s WHERE s.beat_id = b.id)"
    ).fetchone():
        raise ValueError("请为首场生成至少一拍，并将每个新增拍关联到相应场景")
    return changes


def _opening_plan(opening, *, include_extra=True):
    operations = []

    def add(table, values, reason, ref=None):
        operation = {"op": "insert", "table": table, "values": values, "reason": reason}
        if ref is not None:
            operation["ref"] = ref
        operations.append(operation)

    entity_kinds = {}
    for index, (kind, name, *description) in enumerate(opening["entities"], 1):
        ref = f"e{index}"
        entity_kinds[index] = kind
        values = {"kind": kind, "name": name.strip()}
        if description and description[0].strip():
            values["description"] = description[0].strip()
        add("T1_2_entity", values, "记录开场中的实体", ref)

    for index, (title, summary, participants) in enumerate(opening["beats"], 1):
        ref = f"b{index}"
        add("T2_1_beat", {"timeline_id": 1, "title": title.strip(), "summary": summary.strip(),
                          "story_time_order": index}, "记录开场的情节推进", ref)
        add("T3_3_scene_beat", {"scene_id": 1, "beat_id": f"@{ref}"}, "把拍关联到首场")
        for entity in dict.fromkeys(participants):
            kind = entity_kinds.get(entity)
            if kind is None:
                raise ValueError(f"第 {index} 拍引用了不存在的实体序号 {entity}")
            role = "location" if kind == "location" else "actor" if kind in {"character", "creature"} else "mentioned"
            add("T2_2_beat_entity", {"beat_id": f"@{ref}", "entity_id": f"@e{entity}", "role": role},
                "记录实体在本拍中的参与方式")

    if include_extra:
        for extra in opening.get("extra", []):
            add(extra["table"], extra["values"], "补充开场涉及的节点或关联", extra.get("ref"))
    return {"operations": operations}


def _preview_opening(sql, opening, form, *, include_extra=True):
    with closing(sqlite3.connect(":memory:")) as connection:
        connection.row_factory = sqlite3.Row
        connection.executescript(sql)
        db = StoryDB(connection, Path(":memory:"), readonly=False)
        try:
            _scaffold(db, opening, form)
            plan = _opening_plan(opening, include_extra=include_extra)
            changes = _execute_opening(db, plan)
        except (StoryDBError, sqlite3.Error, TypeError, KeyError, OverflowError) as exc:
            raise ValueError(str(exc)) from exc
    return {"title": opening["title"].strip(), "reply": opening["reply"].strip(), "plan": plan, "changes": changes}


def _preview_schema(sql):
    with closing(sqlite3.connect(":memory:")) as connection:
        connection.row_factory = sqlite3.Row
        connection.executescript(sql)
        schema = data.schema_payload(StoryDB(connection, Path(":memory:"), readonly=False))
    return {
        "tables": [table for table in schema["tables"] if table["name"] in story_generate.TABLES],
        "nodeTypes": schema["nodeTypes"],
    }


def analyze(job: dict, *, llm=None) -> dict:
    args = job["args"]
    prompt, form = args.get("prompt"), args.get("kind")
    if (
        not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 12000
        or not isinstance(form, str) or form not in FORMS
    ):
        raise read.InvalidError("请输入一句创作设想并选择体裁")
    count = args.get("opening_count", 3)
    if type(count) is not int or not 1 <= count <= MAX_OPENINGS:
        raise read.InvalidError(f"开场数量必须为 1 到 {MAX_OPENINGS}")

    observe.emit_phase("生成开场和故事图谱", done=0, total=count)
    runner = TaskRunner(require_llm(llm), PromptRegistry(), BuildOptions(max_repair_attempts=1))
    sql = schema_sql()
    schema = _preview_schema(sql)
    fields = {
        table["name"]: ",".join(
            col["name"] + ("(" + "|".join(map(str, col["enum"])) + ")" if col.get("enum") else "")
            for col in table["columns"] if not col["readonly"]
        )
        for table in schema["tables"]
    }
    base = {"额外变更可用表字段": fields, "用户要求": prompt, "体裁": form}

    def generate(index, avoid_replies=()):
        payload = {**base, "方案序号": index + 1, "开场数量": count}
        if count > 1:
            payload["构思角度"] = ANGLES[index]
        if avoid_replies:
            payload["本次是查重后的重写"] = "更改切入点和随后的发展，写出明显不同的开场。"

        scope = f"opening:{index + 1}"
        preview = {}
        core = {}

        def validate(opening):
            if opening["reply"].strip() in avoid_replies:
                raise ValueError("请更换开场的行动与转折，返回正文不同的方案")
            try:
                preview.update(_preview_opening(sql, opening, form))
            except ValueError:
                if opening.get("extra"):
                    core.update(_preview_opening(sql, opening, form, include_extra=False), partialGraph=True)
                raise

        try:
            runner.run(OPENING_TASK, payload, scope=scope, validate=validate)
        except LLMOutputError:
            if core:
                return core
            runner.run(OPENING_TASK, {**payload, "额外变更可用表字段": {},
                                      "恢复要求": "只写 title、reply、entities 和 beats，省略 extra。"},
                       scope=f"{scope}:core", validate=validate)
        return preview

    def progress(done, total):
        observe.emit_phase("生成开场和故事图谱", done=done, total=total)

    openings = parallel_map(generate, list(range(count)), workers=count, progress=progress)
    replies, duplicates = set(), []
    for index, opening in enumerate(openings):
        if opening["reply"] in replies:
            duplicates.append(index)
        replies.add(opening["reply"])
    if duplicates:
        for index, opening in zip(duplicates, parallel_map(
            lambda index: generate(index, replies), duplicates, workers=len(duplicates),
        )):
            if opening["reply"] in replies:
                opening = generate(index, replies)
            openings[index] = opening
            replies.add(opening["reply"])

    titles = {opening["title"] for opening in openings}
    seen = set()
    for index, opening in enumerate(openings, 1):
        title = opening["title"]
        if title in seen:
            number = index
            suffix = f" ({number})"
            while title[:2000 - len(suffix)] + suffix in titles:
                number += 1
                suffix = f" ({number})"
            opening["title"] = title[:2000 - len(suffix)] + suffix
            titles.add(opening["title"])
        seen.add(title)
    return {"openings": openings, "form": form, "schema": schema}


def _check_openings(result):
    for opening in result["openings"]:
        names = [entry["name"].strip() for entry in opening["characters"]]
        if len(names) != len(set(names)):
            raise ValueError("同一开场的角色名必须唯一")
    if len(result["openings"]) > 1 and len({item["summary"].strip() for item in result["openings"]}) != len(result["openings"]):
        raise ValueError("开场方案的摘要必须互不相同")


def apply(path: str, job, index, opening, *, jobs) -> dict:
    target = Path(path).resolve()
    result = job.result or {}
    if job.kind != "story_seed" or job.state != "succeeded" or not result.get("openings"):
        raise read.InvalidError("该开场预览不可用")
    if target.suffix.lower() != ".db" or not target.parent.is_dir():
        raise read.InvalidError("请选择有效的 .db 保存位置")
    if type(index) is not int or not 0 <= index < len(result["openings"]):
        raise read.InvalidError("请选择一个开场方案")
    original = result["openings"][index]
    if "plan" in original:
        return _apply_generated(target, original, result["form"], opening, jobs)
    if opening is None:
        opening = original
    try:
        schema = PromptRegistry().get("story.seed").schema
        _validate(opening, {"$ref": "#/$defs/opening", "$defs": schema["$defs"]})
        _check_openings({"openings": [opening]})
    except ValueError as exc:
        raise read.InvalidError(str(exc)) from exc
    kind = result["form"]
    try:
        with jobs.write_guard(str(target), owner="story-seed"), tempfile.TemporaryDirectory(dir=target.parent) as tmp:
            scratch = Path(tmp) / "story.db"
            with create_db(scratch) as db, db.transaction():
                db.execute("INSERT INTO T0_1_meta(id,title,kind) VALUES (1,?,?)", (opening["title"].strip(), kind))
                timeline = db.execute("INSERT INTO T1_1_timeline(name,kind) VALUES ('主线','main')").lastrowid
                cast = []
                for person in opening["characters"]:
                    cast.append(db.execute("INSERT INTO T1_2_entity(kind,name,description) VALUES ('character',?,?)",
                               (person["name"].strip(), person["description"].strip())).lastrowid)
                manuscript = db.execute("INSERT INTO T3_5_manuscript(title,form) VALUES (?,?)", (opening["title"], kind)).lastrowid
                episode = db.execute("INSERT INTO T3_1_episode(no,title,manuscript_id) VALUES (1,?,?)",
                                     (opening["scene"], manuscript)).lastrowid
                scene = db.execute("INSERT INTO T3_2_scene(episode_id,ordinal,slugline,summary) VALUES (?,1,?,?)",
                                   (episode, opening["scene"], opening["summary"])).lastrowid
                for ordinal, beat in enumerate(opening["beats"], 1):
                    goal, obstacle, outcome = (beat.get(key) for key in ("goal", "obstacle", "outcome"))
                    summary = beat.get("description") or "。".join(part for part in (goal, obstacle, outcome) if part)
                    identity = db.execute(
                        "INSERT INTO T2_1_beat(timeline_id,ordinal,title,summary,goal,obstacle,outcome,story_time_order) "
                        "VALUES (?,?,?,?,?,?,?,?)",
                        (timeline, ordinal, beat["title"], summary, goal, obstacle, outcome, ordinal),
                    ).lastrowid
                    db.execute("INSERT INTO T3_3_scene_beat(scene_id,beat_id) VALUES (?,?)", (scene, identity))
                    if ordinal == 1:
                        for person_id in cast:
                            db.execute("INSERT INTO T2_2_beat_entity(beat_id,entity_id) VALUES (?,?)", (identity, person_id))
                md = "\n\n".join(row[0] for row in db.execute("SELECT summary FROM T2_1_beat ORDER BY ordinal"))
                db.execute("UPDATE T3_2_scene SET body_md=?,word_count=? WHERE id=?", (md, len("".join(md.split())), scene))
            fsync_file(scratch)
            os.link(scratch, target)
            fsync_dir(target.parent)
    except FileExistsError as exc:
        raise records.StaleError("目标数据库文件已经存在") from exc
    return {"db_path": str(target), "sceneId": scene}


def _apply_generated(target, original, form, opening, jobs):
    fields = ("title", "scene", "summary") if "scene" in original else ("title",)
    if opening is not None and (not isinstance(opening, dict) or set(opening) - {*fields, "edits"}):
        raise read.InvalidError("只能修改故事标题和预览中的字段")
    edits = _checked_edits(original, (opening or {}).get("edits"))
    heading = {field: (opening or {}).get(field, original[field]) for field in fields}
    try:
        for value in heading.values():
            if not isinstance(value, str) or not value.strip() or len(value) > 2000:
                raise ValueError("标题或摘要必须为 1 到 2000 字符")
        with jobs.write_guard(str(target), owner="story-seed"), tempfile.TemporaryDirectory(dir=target.parent) as tmp:
            scratch = Path(tmp) / "story.db"
            with create_db(scratch) as db, db.transaction():
                _scaffold(db, heading, form)
                _execute_opening(db, original["plan"], edits)
                md = original.get("reply", "")
                if md:
                    db.execute("UPDATE T3_2_scene SET body_md=?,word_count=? WHERE id=1", (md, len("".join(md.split()))))
            fsync_file(scratch)
            os.link(scratch, target)
            fsync_dir(target.parent)
    except FileExistsError as exc:
        raise records.StaleError("目标数据库文件已经存在") from exc
    except ValueError as exc:
        raise read.InvalidError(str(exc)) from exc
    except sqlite3.IntegrityError as exc:
        raise records._integrity_error(exc, kind="story") from exc
    return {"db_path": str(target), "sceneId": 1}
