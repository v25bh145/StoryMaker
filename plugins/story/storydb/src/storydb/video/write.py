"""非 LLM 写入：镜头、镜头→拍映射，以及场边界的兜底解析。"""
from __future__ import annotations

import sqlite3
from typing import Mapping, Sequence

from .models import SceneSpan, Shot, ShotEvidence


def write_shots(
    connection: sqlite3.Connection,
    *,
    scene_ids: Sequence[int],
    scenes: Sequence[SceneSpan],
    shots: Sequence[Shot],
    evidences: Mapping[int, ShotEvidence],
) -> dict[int, list[int]]:
    """返回 scene 序号 → shot id 列表。"""
    by_scene: dict[int, list[int]] = {}
    for scene_index, scene in enumerate(scenes):
        scene_id = scene_ids[scene_index]
        ids: list[int] = []
        for ordinal, shot_index in enumerate(range(scene.shot_start, scene.shot_end + 1), start=1):
            shot = shots[shot_index]
            evidence = evidences.get(shot_index) or ShotEvidence()
            cursor = connection.execute(
                """
                INSERT INTO T3_4_shot
                  (scene_id, ordinal, start_ms, end_ms, time_ms, shot_size, camera_pos,
                   camera_mov, camera_zoom, camera_angle, effect, description)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    scene_id,
                    ordinal,
                    shot.start_ms,
                    shot.end_ms,
                    shot.duration_ms,
                    evidence.shot_size,
                    evidence.camera_pos,
                    evidence.camera_mov,
                    evidence.camera_zoom,
                    evidence.camera_angle,
                    evidence.effect,
                    evidence.description or None,
                ),
            )
            ids.append(int(cursor.lastrowid))
        by_scene[scene_index] = ids
    return by_scene


def write_scene_beats(
    connection: sqlite3.Connection,
    *,
    scene_ids: Sequence[int],
    scene_to_beat: Mapping[int, int],
) -> int:
    """把场→拍映射写成 T3_3_scene_beat；返回写入行数。"""
    count = 0
    for scene_index, beat_id in scene_to_beat.items():
        if scene_index < 0 or scene_index >= len(scene_ids):
            continue
        connection.execute(
            "INSERT OR IGNORE INTO T3_3_scene_beat (scene_id, beat_id) VALUES (?, ?)",
            (scene_ids[scene_index], beat_id),
        )
        count += 1
    return count


def build_scene_spans(raw: Sequence[Mapping[str, Any]], *, shot_count: int) -> list[SceneSpan]:
    spans: list[SceneSpan] = []
    for index, item in enumerate(raw):
        if not isinstance(item, Mapping):
            continue
        start = int(item.get("shot_start", 0))
        end = int(item.get("shot_end", start))
        start = max(0, min(shot_count - 1, start))
        end = max(start, min(shot_count - 1, end))
        spans.append(
            SceneSpan(
                index=index,
                shot_start=start,
                shot_end=end,
                slugline=str(item.get("slugline") or ""),
                int_ext=str(item.get("int_ext") or "") or None,
                time_of_day=str(item.get("time_of_day") or "") or None,
                location_name=str(item.get("location") or ""),
                summary=str(item.get("summary") or ""),
                pov=str(item.get("pov") or ""),
                bgm=str(item.get("bgm") or ""),
                raw=dict(item),
            )
        )
    return spans
