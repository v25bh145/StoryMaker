"""Generate SQLite fixtures from fictional data for StoryDB and desktop tests."""

from __future__ import annotations

import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from tests.helpers import new_db


def _shots(connection: sqlite3.Connection, scene: int, count: int, offset_ms: int) -> None:
    connection.executemany(
        "INSERT INTO T3_4_shot (scene_id, ordinal, start_ms, end_ms, time_ms, shot_size, description)"
        " VALUES (?, ?, ?, ?, ?, '中景', ?)",
        ((scene, index + 1, offset_ms + index * 2000, offset_ms + index * 2000 + 1800,
          1800, f"第 {scene} 场的镜头 {index + 1}") for index in range(count)),
    )


def write_story(path: Path) -> Path:
    with closing(new_db(path)) as db, db:
        db.executescript("""
            INSERT INTO T0_1_meta (title, kind, language) VALUES ('灯塔来信', 'script', 'zh');
            INSERT INTO T1_1_timeline (id, name, kind, ordinal) VALUES (1, '主线', 'main', 0);
            INSERT INTO T1_2_entity (id, kind, name, description, importance) VALUES
              (1, 'character', '叶小舟', '负责记录潮汐的年轻观察员。', 5),
              (2, 'character', '方明', '负责灯塔值班的管理员。', 4),
              (3, 'location', '北岸灯塔', '海湾入口的灯塔。', 3),
              (4, 'character', '灯塔外', '待复核的地点。', 1),
              (5, 'character', '值班屋', '待复核的地点。', 1),
              (6, 'character', '观测站门口', '待复核的地点。', 1),
              (7, 'character', '顾帆', NULL, 3);
            INSERT INTO T1_7_relation (id, from_entity_id, to_entity_id, kind, directed)
              VALUES (1, 1, 2, '搭档', 0);
            INSERT INTO T1_3_alias (id, target_entity_id, from_entity_id, type, alias)
              VALUES (1, 1, NULL, 'nickname', '小舟');
            INSERT INTO T1_9_plotline (id, name, kind) VALUES (1, '来信', 'main');
            INSERT INTO T1_10_theme (id, name, statement) VALUES (1, '守望', '倾听能化解误会。');
            INSERT INTO T3_5_draft (id, title, form) VALUES (1, '灯塔来信', 'script');
        """)
        db.executemany(
            "INSERT INTO T1_2_entity (id, kind, name, description) VALUES (?, 'item', ?, '测试道具。')",
            ((i, f"道具 {i}") for i in range(8, 53)),
        )
        db.executemany(
            "INSERT INTO T1_8_world_rule (id, name, statement) VALUES (?, ?, '值班后更新记录。')",
            ((i, f"灯塔守则 {i}") for i in range(1, 11)),
        )
        # Exercise graph loading with more than 500 nodes while keeping the shot track manageable.
        db.executemany(
            "INSERT INTO T1_3_alias (target_entity_id, type, alias) VALUES (?, 'nickname', ?)",
            ((8 + i % 45, f"物品别称 {i}") for i in range(100)),
        )
        for i in range(1, 21):
            title = "潮汐异常" if i == 19 else f"观测记事 {i}"
            summary = "叶小舟发现潮位与旧表格不符，于是带着记录向管理员确认。" if i == 19 else "观察员整理记录。"
            db.execute(
                "INSERT INTO T2_1_beat (id, timeline_id, ordinal, title, summary, function_tag, emotion, tension,"
                " story_time_order, location_entity_id, pov_entity_id) VALUES (?, 1, ?, ?, ?, ?, 0, 4, ?, 3, 7)",
                (i, i, title, summary, "铺垫" if i % 2 else "转折", i),
            )
            db.execute("INSERT INTO T2_2_beat_entity (beat_id, entity_id, role) VALUES (?, 7, 'actor')", (i,))
        db.executescript("""
            INSERT INTO T2_3_beat_edge (from_beat_id, to_beat_id, kind) VALUES (1, 2, 'causes');
            INSERT INTO T2_11_beat_plotline (beat_id, plotline_id) VALUES (1, 1);
            INSERT INTO T2_4_foreshadow (id, subject, kind) VALUES (1, '未署名的信', 'mystery');
            INSERT INTO T2_8_foreshadow_beat (foreshadow_id, beat_id, status) VALUES (1, 1, 'planted');
            INSERT INTO T2_5_fact (id, statement, kind, reader_reveal_beat_id, about_entity_id)
              VALUES (1, '信件没有署名', 'event', 2, 7);
            INSERT INTO T2_6_knowledge (id, fact_id, entity_id, state, since_beat_id)
              VALUES (1, 1, 7, 'knows', 2);
            INSERT INTO T2_9_relation_beat (relation_id, beat_id, status) VALUES (1, 2, 'start');
            INSERT INTO T2_10_alias_beat (alias_id, beat_id, status) VALUES (1, 1, 'start');
        """)
        db.executemany(
            "INSERT INTO T2_7_state_change (id, entity_id, beat_id, field, old_value, new_value)"
            " VALUES (?, 7, ?, 'status', '待查', '已核对')",
            ((i, i) for i in range(1, 14)),
        )
        for episode in range(1, 6):
            db.execute("INSERT INTO T3_1_episode (id, no, title, draft_id) VALUES (?, ?, ?, 1)",
                       (episode, episode, f"第 {episode} 集"))
            offset = 2000
            for ordinal in (1, 2):
                scene = (episode - 1) * 2 + ordinal
                db.execute(
                    "INSERT INTO T3_2_scene (id, episode_id, ordinal, slugline, int_ext, location_entity_id,"
                    " time_of_day, duration_sec) VALUES (?, ?, ?, ?, '内', 3, '日', 100)",
                    (scene, episode, ordinal, f"灯塔·场景 {scene}"),
                )
                db.executemany("INSERT INTO T3_3_scene_beat (scene_id, beat_id) VALUES (?, ?)",
                               ((scene, scene * 2 - 1), (scene, scene * 2)))
                count = 35 if scene <= 5 else 34
                _shots(db, scene, count, offset)
                offset += count * 2000
    return path


def write_v20(path: Path) -> Path:
    schema = Path(__file__).with_name("fixtures") / "schema-v20.sql"
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript(schema.read_text(encoding="utf-8"))
        db.executescript("""
            INSERT INTO T0_1_meta (title, kind, language) VALUES ('旧灯塔来信', 'script', 'zh');
            INSERT INTO T1_2_entity (id, kind, name) VALUES (1, 'character', '灯塔外');
            INSERT INTO T3_5_draft (id, form) VALUES (1, 'script');
            INSERT INTO T3_1_episode (no, title, draft_id) VALUES (1, '旧章节', 1);
        """)
    return path


def write_v15(path: Path) -> Path:
    # The v15 columns relevant to the migration, seeded with one linked story.
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("""
            PRAGMA user_version = 15;
            CREATE TABLE T1_2_entity (id INTEGER PRIMARY KEY, kind TEXT, name TEXT);
            CREATE TABLE T1_4_character_profile (entity_id INTEGER PRIMARY KEY, occupation TEXT);
            CREATE TABLE T1_9_plotline (id INTEGER PRIMARY KEY, name TEXT);
            CREATE TABLE T2_1_beat (id INTEGER PRIMARY KEY, ordinal INTEGER, title TEXT);
            CREATE TABLE T2_4_foreshadow (id INTEGER PRIMARY KEY, subject TEXT, kind TEXT, plant_strength INTEGER);
            CREATE TABLE T3_5_draft (id INTEGER PRIMARY KEY, form TEXT);
            CREATE TABLE T3_1_episode (id INTEGER PRIMARY KEY, no INTEGER, draft_id INTEGER);
            CREATE TABLE T3_2_scene (id INTEGER PRIMARY KEY, episode_id INTEGER, ordinal INTEGER);
            CREATE TABLE T3_3_scene_beat (scene_id INTEGER, draft_id INTEGER, beat_id INTEGER);
            INSERT INTO T1_2_entity VALUES (1, 'character', '叶小舟');
            INSERT INTO T1_4_character_profile VALUES (1, '观察员');
            INSERT INTO T1_9_plotline VALUES (1, '来信');
            INSERT INTO T2_1_beat VALUES (1, 1, '收到信件');
            INSERT INTO T2_4_foreshadow VALUES (1, '未署名的信', 'mystery', 3);
            INSERT INTO T3_5_draft VALUES (1, 'script');
            INSERT INTO T3_1_episode VALUES (1, 1, 1);
            INSERT INTO T3_2_scene VALUES (1, 1, 1);
            INSERT INTO T3_3_scene_beat VALUES (1, 1, 1);
        """)
    return path


def write_shot_pagination_story(path: Path) -> Path:
    with closing(new_db(path)) as db, db:
        db.executescript("""
            INSERT INTO T0_1_meta (title, kind, language) VALUES ('灯塔分镜', 'script', 'zh');
            INSERT INTO T3_5_draft (id, title, form) VALUES (1, '无镜头', 'script'), (2, '分镜稿', 'script');
            INSERT INTO T3_1_episode (id, no, title, draft_id) VALUES
              (1, 1, '原稿', 1), (2, 1, '观测', 2), (3, 2, '回信', 2);
            INSERT INTO T3_2_scene (id, episode_id, ordinal, slugline) VALUES
              (1, 1, 1, '灯塔'), (2, 2, 1, '值班室'), (3, 3, 1, '海岸');
        """)
        _shots(db, 2, 255, 0)
        _shots(db, 3, 255, 0)
    return path


if __name__ == "__main__":
    directory = Path(sys.argv[1])
    write_story(directory / "story.db")
    write_v20(directory / "story-v20.db")
    write_shot_pagination_story(directory / "story-shots.db")
