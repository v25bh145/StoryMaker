"""Generate and approve the opening of a new story."""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

from ..db.database import create_db
from ..extract.runner import TaskRunner, _validate
from ..fsutil import fsync_dir, fsync_file
from ..llm import require_llm
from ..prompts import PromptRegistry
from ..types import BuildOptions
from . import observe, read, records

FORMS = {"novel", "short_story", "script", "treatment", "outline", "synopsis"}


def analyze(job: dict, *, llm=None) -> dict:
    args = job["args"]
    prompt, form = args.get("prompt"), args.get("kind")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 12000 or form not in FORMS:
        raise read.InvalidError("请输入一句创作设想并选择体裁")
    count = args.get("opening_count", 3)
    if type(count) is not int or not 1 <= count <= 6:
        raise read.InvalidError("开场数量必须为 1 到 6")
    observe.emit_phase("构思开场方案")

    def validate(result):
        if len(result["openings"]) != count:
            raise ValueError(f"请提供恰好 {count} 个开场方案")
        _check_openings(result)
    runner = TaskRunner(require_llm(llm), PromptRegistry(), BuildOptions())
    result = runner.run("story.seed", {"创作设想": prompt, "体裁": form, "开场数量": count}, validate=validate, include_schema_requirements=True)
    return {**result, "form": form}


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
    if opening is None:
        opening = result["openings"][index]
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
                draft = db.execute("INSERT INTO T3_5_draft(title,form) VALUES (?,?)", (opening["title"], kind)).lastrowid
                episode = db.execute("INSERT INTO T3_1_episode(no,title,draft_id) VALUES (1,?,?)",
                                     (opening["scene"], draft)).lastrowid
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
            fsync_file(scratch)
            os.link(scratch, target)
            fsync_dir(target.parent)
    except FileExistsError as exc:
        raise records.StaleError("目标数据库文件已经存在") from exc
    return {"db_path": str(target), "sceneId": scene}
