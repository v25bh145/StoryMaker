"""Persist editorial clip timing while leaving imported story facts intact."""
from __future__ import annotations

import sqlite3
from pathlib import Path

from . import data, read, records

TABLE = "T3_7_track_clip"
DDL = f"""CREATE TABLE IF NOT EXISTS {TABLE} (
    id INTEGER PRIMARY KEY,
    episode_id INTEGER NOT NULL REFERENCES T3_1_episode(id) ON DELETE CASCADE,
    scene_id INTEGER REFERENCES T3_2_scene(id) ON DELETE CASCADE,
    beat_id INTEGER REFERENCES T2_1_beat(id) ON DELETE CASCADE,
    start_ms INTEGER NOT NULL CHECK(start_ms >= 0),
    end_ms INTEGER NOT NULL CHECK(end_ms > start_ms),
    CHECK((scene_id IS NULL) <> (beat_id IS NULL)),
    UNIQUE(episode_id, scene_id),
    UNIQUE(episode_id, beat_id)
) STRICT"""


def _contains(db, episode, kind, node_id):
    table = data.NODE_TYPES[kind]["table"]
    row = records._row_by_id(db, table, node_id)
    if not row:
        return False
    if kind == "scene":
        return row["episode_id"] == episode
    if kind == "shot":
        scene = records._row_by_id(db, data.NODE_TYPES["scene"]["table"], row["scene_id"])
        return scene is not None and scene["episode_id"] == episode
    return True


def _span(start, end):
    if type(start) is not int or type(end) is not int or start < 0 or end <= start or end > 10**10:
        raise read.InvalidError("片段结束时间必须大于起始时间")
    return {"start": start, "end": end}


def _read_spans(db, episode):
    exists = db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (TABLE,)).fetchone()
    if not exists:
        return {}
    return {
        (f"scene:{row['scene_id']}" if row["scene_id"] is not None else f"beat:{row['beat_id']}"):
        {"start": row["start_ms"], "end": row["end_ms"]}
        for row in db.execute(f"SELECT * FROM {TABLE} WHERE episode_id = ?", (episode,))
    }


def clip_spans(db, episode):
    return {"spans": _read_spans(db, episode)}


def place_clip(db, episode, kind, node_id, span):
    if kind not in ("beat", "scene") or type(episode) is not int or not _contains(db, episode, kind, node_id):
        raise read.InvalidError("片段不属于此章节")
    values = _span(span.get("start"), span.get("end"))
    key = f"{kind}_id"
    db.execute(DDL)
    db.execute(f"""INSERT INTO {TABLE}(episode_id, {key}, start_ms, end_ms) VALUES (?, ?, ?, ?)
                   ON CONFLICT(episode_id, {key}) DO UPDATE SET start_ms = excluded.start_ms, end_ms = excluded.end_ms""",
               (episode, node_id, values["start"], values["end"]))


def save_spans(path, episode, changes, *, connections, jobs):
    if not isinstance(changes, list) or not changes or len(changes) > 10000:
        raise read.InvalidError("请选择要保存的片段")
    path = Path(path).resolve()
    guard = jobs.write_guard(str(path), owner="timeline") if jobs is not None else data._null_guard()
    try:
        with guard, data._open_write(path) as db, db.transaction():
            existing = _read_spans(db, episode)
            seen = set()
            for change in changes:
                if not isinstance(change, dict):
                    raise read.InvalidError("片段格式无效")
                kind, node_id = change.get("type"), change.get("id")
                if kind not in ("beat", "scene", "shot") or type(node_id) is not int or not _contains(db, episode, kind, node_id):
                    raise records.StaleError("片段已被移动或删除")
                key = f"{kind}:{node_id}"
                if key in seen:
                    raise read.InvalidError("同一个片段重复提交")
                seen.add(key)
                span = _span(change.get("start"), change.get("end"))
                if kind == "shot":
                    row = records._row_by_id(db, "T3_4_shot", node_id)
                    old = {"start": row["start_ms"], "end": row["end_ms"]}
                    if old != change.get("base"):
                        raise records.StaleError("镜头时间已被其他窗口修改")
                    db.execute("UPDATE T3_4_shot SET start_ms = ?, end_ms = ?, time_ms = ? WHERE id = ?",
                               (span["start"], span["end"], span["end"] - span["start"], node_id))
                else:
                    if existing.get(key) != change.get("base"):
                        raise records.StaleError("片段时间已被其他窗口修改")
                    place_clip(db, episode, kind, node_id, span)
        connections.invalidate(path)
        return {"count": len(changes)}
    except sqlite3.IntegrityError as exc:
        raise records._integrity_error(exc) from exc
