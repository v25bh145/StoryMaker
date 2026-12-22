"""Chapter reads and confirmed, atomic body + story changes."""
from collections import defaultdict
from pathlib import Path
import re
import sqlite3

from . import data, read, records, story_generate


def library(db):
    def rows(sql):
        return [dict(row) for row in db.execute(sql)]

    return {
        "books": rows("SELECT id,title,form FROM T3_5_manuscript ORDER BY id"),
        "episodes": rows("SELECT id,manuscript_id,no,title FROM T3_1_episode ORDER BY manuscript_id,no"),
        "scenes": rows("SELECT id,episode_id,ordinal,slugline,body_md FROM T3_2_scene ORDER BY episode_id,ordinal"),
        "shots": rows("SELECT id,scene_id,ordinal,description,body_md FROM T3_4_shot ORDER BY scene_id,ordinal"),
        "notes": rows("SELECT * FROM _story_body_note ORDER BY episode_id,start,id"),
    }


def _title(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 2000:
        raise read.InvalidError("请输入 1 到 2000 字的标题")
    return value.strip()


def _create(db, body):
    book = body.get("book")
    after = body.get("after")
    if book is None:
        if after is not None:
            raise read.InvalidError("请在当前稿件中选择插入位置")
        book = db.execute("INSERT INTO T3_5_manuscript(title,form) VALUES (?,?)",
                          (_title(body.get("title")), body.get("form", "novel"))).lastrowid
    title = _title(body.get("chapter"))
    fields = {"manuscript_id": book}
    records._insert_position(db, "episode", fields, {"afterId": after} if after is not None else None)
    chapter = db.execute("INSERT INTO T3_1_episode(manuscript_id,no,title) VALUES (?,?,?)",
                         (book, fields["no"], title)).lastrowid
    return {"book": book, "episode": chapter}


def _write_chapter(db, body, placements=None):
    if not isinstance(body.get("blocks"), list) or not body["blocks"] or not isinstance(body.get("notes"), list):
        raise read.InvalidError("正文和批注数据不完整")
    episode = body["episode"]
    if type(episode) is not int or not db.execute("SELECT 1 FROM T3_1_episode WHERE id=?", (episode,)).fetchone():
        raise read.InvalidError("章节不存在")
    # Reconstruct the allowed targets in narrative order. Never trust a supplied table name.
    targets = {}
    scenes = {}
    for row in db.execute("""SELECT s.id,s.ordinal,t.id AS shot FROM T3_2_scene s
        LEFT JOIN T3_4_shot t ON s.id=t.scene_id WHERE s.episode_id=? ORDER BY s.ordinal,t.ordinal""", (episode,)):
        scene, shot = row["id"], row["shot"]
        scenes[scene] = row["ordinal"]
        targets[f"shot:{shot}" if shot else f"scene:{scene}"] = (scene, shot)
    ordinal = max(scenes.values(), default=0)
    for item in body.get("newScenes", []) if placements is None else []:
        key = item["key"]
        if not key.startswith("new:") or key in targets:
            raise read.InvalidError("新场标识重复或无效")
        ordinal += 1
        scene = db.execute("INSERT INTO T3_2_scene(episode_id,ordinal,slugline) VALUES (?,?,?)",
                           (episode, ordinal, _title(item["title"]))).lastrowid
        targets[key] = (scene, None)
    if not targets and placements is not None:
        scene = db.execute("INSERT INTO T3_2_scene(episode_id,ordinal,slugline) VALUES (?,1,'场 1')", (episode,)).lastrowid
        targets["new:1"] = (scene, None)
    parts = defaultdict(list)
    ranks = {key: i for i, key in enumerate(targets)}
    last = -1
    order = list(targets)
    for i, block in enumerate(body["blocks"], 1):
        key = block["owner"]
        if placements is not None:
            key = placements.get(i, key)
            if key not in targets:
                # A declined or deleted target must never discard the paragraph.
                key = next((k for k, (scene, _) in targets.items() if key == f"scene:{scene}"),
                           order[max(0, last)])
        if key not in targets or ranks[key] < last or not isinstance(block["md"], str):
            raise read.InvalidError("请按场镜顺序为每段正文指定归属")
        last = ranks[key]
        parts[key].append(block["md"])
    counts = defaultdict(int)
    for key, (scene, shot) in targets.items():
        md = "\n\n".join(parts[key])
        counts[scene] += len(re.sub(r"\s+", "", md))
        if shot:
            db.execute("UPDATE T3_4_shot SET body_md=? WHERE id=?", (md, shot))
        else:
            db.execute("UPDATE T3_2_scene SET body_md=? WHERE id=?", (md, scene))
    for scene, count in counts.items():
        db.execute("UPDATE T3_2_scene SET word_count=? WHERE id=?", (count, scene))
    db.execute("DELETE FROM _story_body_note WHERE episode_id=?", (episode,))
    for note in body["notes"]:
        start, stop = note["start"], note["stop"]
        if (not all(isinstance(note[k], str) and note[k].strip() for k in ("id", "body", "quote"))
                or type(start) is not int or type(stop) is not int
                or not (0 <= start < stop or start == stop == -1)):
            raise read.InvalidError("正文批注内容或范围无效")
        db.execute("INSERT INTO _story_body_note(id,episode_id,body,quote,start,stop) VALUES (?,?,?,?,?,?)",
                   (note["id"], episode, note["body"], note["quote"], note["start"], note["stop"]))


def _apply_preview(db, path, body, jobs):
    job = jobs.maybe_get(body["jobId"])
    if not job or job.kind != "story_generate" or job.state != "succeeded":
        raise read.InvalidError("整理预览不存在，请重新分析")
    result = job.result or {}
    if (result.get("path") != str(path) or result.get("revision") != body["revision"]
            or job.args.get("writing", {}).get("episode") != body["episode"]
            or job.args["writing"].get("purpose") != "organize"):
        raise records.StaleError("整理预览已过期")
    selected = set(body["selected"])
    changes = {item["key"]: item for item in result["changes"]}
    if not selected.issubset(changes):
        raise read.InvalidError("请选择预览中的变更")
    refs = {}
    plan = result["plan"]
    # Accept indexes into the stored preview only, never client-provided values.
    edits = {}
    for key, fields in body.get("variants", {}).items():
        if key not in selected:
            continue
        for field, index in fields.items():
            options = changes[key].get("alternatives", {}).get(field, [])
            if type(index) is not int or not 0 <= index < len(options):
                raise read.InvalidError("请选择预览中的字段版本")
            edits.setdefault(key, {})[field] = options[index]
    story_generate._execute(db, plan, edits=edits, selected=selected, episode=body["episode"], refs=refs)
    placements = {}
    for item in plan.get("placement", []):
        key = item["owner"]
        if key.startswith("@"):
            if key[1:] not in refs:
                continue
            table, node_id = refs[key[1:]]
            if table not in ("T3_2_scene", "T3_4_shot"):
                raise read.InvalidError("正文只能分配到场或镜")
            key = ("scene:" if table == "T3_2_scene" else "shot:") + str(node_id)
        placements[item["paragraph"]] = key
    return placements


def save(path, body, *, connections, jobs):
    path = Path(path).resolve()
    try:
        with jobs.write_guard(str(path), owner="writing"), data._open_write(path) as db, db.transaction():
            if body.get("action") == "create":
                result = _create(db, body)
            elif body.get("action") == "commit" and body.get("confirm") is True:
                if data.revision(db) != body["revision"]:
                    raise records.StaleError("故事库已更改，请刷新后重新整理")
                placements = _apply_preview(db, path, body, jobs) if body.get("jobId") else None
                _write_chapter(db, body, placements)
                result = {"episode": body["episode"]}
            else:
                raise read.InvalidError("请确认正文变更")
    except (KeyError, AttributeError, ValueError, TypeError, OverflowError, sqlite3.IntegrityError) as exc:
        raise read.InvalidError(f"无法保存，请检查正文归属和所选关联：{exc}") from exc
    connections.invalidate(path)
    return result
