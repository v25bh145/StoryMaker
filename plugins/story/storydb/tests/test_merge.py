"""video_add_episode 的合并路径（不跑视频）用合成库覆盖。"""
from __future__ import annotations

import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path

from storydb.db.database import open_db
from storydb.errors import MergeError
from storydb.merge.plans import TimelineLayer, TimelinePlan
from storydb.merge.service import _merge_beats, _merge_into, _merge_timelines, add_episode
from storydb.types import AddEpisodeOptions, MergeResult, VideoBuildResult


def _meta(conn):
    conn.execute(
        "INSERT INTO T0_1_meta (id, title, kind, language) VALUES (1, '测试', 'script', 'zh')"
    )


def _draft(conn, *, title="测试剧"):
    conn.execute(
        "INSERT INTO T3_5_draft (id, title, form, word_count) VALUES (1, ?, 'script', 0)",
        (title,),
    )


def _episode(conn, no, *, title):
    cursor = conn.execute(
        "INSERT INTO T3_1_episode (no, title, draft_id, word_count) VALUES (?, ?, 1, 0)",
        (no, title),
    )
    return int(cursor.lastrowid)


def _scene(conn, episode_id, ordinal, slugline):
    cursor = conn.execute(
        "INSERT INTO T3_2_scene (episode_id, ordinal, slugline, int_ext)"
        " VALUES (?, ?, ?, '内')",
        (episode_id, ordinal, slugline),
    )
    return int(cursor.lastrowid)


def _shot(conn, scene_id, ordinal, start, end):
    conn.execute(
        "INSERT INTO T3_4_shot (scene_id, ordinal, start_ms, end_ms, time_ms)"
        " VALUES (?, ?, ?, ?, ?)",
        (scene_id, ordinal, start, end, end - start),
    )


class MergeServiceTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.target = self.root / "target.db"
        self.new = self.root / "new.db"
        with open_db(self.target, create=True) as db:
            conn = db.connection
            _meta(conn)
            _draft(conn)
            old_episode = _episode(conn, 1, title="第一集")
            old_scene = _scene(conn, old_episode, 1, "仓库 夜")
            _shot(conn, old_scene, 1, 0, 1000)
            conn.execute(
                "INSERT INTO T1_2_entity (id, kind, name, description, importance, original)"
                " VALUES (1, 'character', '阿明', '旧描述', 3, 1)"
            )
            conn.execute(
                "INSERT INTO T1_2_entity (id, kind, name, description, importance, original)"
                " VALUES (2, 'location', '仓库', '旧地点', 2, 1)"
            )
            conn.execute(
                "INSERT INTO T1_3_alias (target_entity_id, from_entity_id, type, alias)"
                " VALUES (1, NULL, 'nickname', '小明')"
            )
            conn.execute(
                "UPDATE T1_4_character_profile SET role='主角', identity='拳手' WHERE entity_id=1"
            )
            conn.execute(
                "INSERT INTO T2_1_beat (id, timeline_id, ordinal, title, emotion, tension)"
                " VALUES (1, NULL, 1, '旧拍', 0, 3)"
            )
            conn.execute(
                "INSERT INTO T2_2_beat_entity (beat_id, entity_id, role) VALUES (1, 1, 'actor')"
            )
            conn.execute(
                "INSERT INTO T3_3_scene_beat (scene_id, beat_id) VALUES (?, 1)",
                (old_scene,),
            )
            conn.commit()

        with open_db(self.new, create=True) as db:
            conn = db.connection
            _meta(conn)
            _draft(conn)
            new_episode = _episode(conn, 2, title="第二集")
            new_scene = _scene(conn, new_episode, 1, "拳馆 日")
            _shot(conn, new_scene, 1, 0, 2000)
            conn.execute(
                "INSERT INTO T1_2_entity (id, kind, name, description, importance, original)"
                " VALUES (1, 'character', '阿明', '新描述，更完整', 4, 1)"
            )
            conn.execute(
                "INSERT INTO T1_2_entity (id, kind, name, description, importance, original)"
                " VALUES (2, 'character', '小美', '新角色', 2, 1)"
            )
            conn.execute(
                "INSERT INTO T1_3_alias (target_entity_id, from_entity_id, type, alias)"
                " VALUES (1, NULL, 'title', '明哥')"
            )
            conn.execute(
                "UPDATE T1_4_character_profile SET role='主角', want='赢下比赛' WHERE entity_id=1"
            )
            conn.execute(
                "INSERT INTO T2_1_beat (id, timeline_id, ordinal, title, emotion, tension)"
                " VALUES (1, NULL, 1, '新拍', 2, 5)"
            )
            conn.execute(
                "INSERT INTO T2_2_beat_entity (beat_id, entity_id, role) VALUES (1, 1, 'actor')"
            )
            conn.execute(
                "INSERT INTO T3_3_scene_beat (scene_id, beat_id) VALUES (?, 1)",
                (new_scene,),
            )
            conn.commit()

    def tearDown(self):
        self._tmp.cleanup()

    def test_merge_entities_beats_and_episode(self):
        work = self.root / "work.db"
        shutil.copyfile(self.target, work)
        plans = self.root / "plans"
        plans.mkdir()
        build = VideoBuildResult(
            db_path=self.new,
            draft_id=1,
            episode_id=1,
            scenes=1,
            shots=1,
            beats=1,
            entities=2,
            cues=0,
            cue_source="",
            warnings=(),
            artifacts={},
            elapsed_sec=0.1,
        )
        result = _merge_into(
            work=work,
            new=self.new,
            target=self.target,
            draft_id=1,
            episode_no=2,
            draft_title="测试剧",
            draft_logline=None,
            draft_premise=None,
            draft_theme_line=None,
            plans_dir=plans,
            llm=None,
            prompts=None,
            options=AddEpisodeOptions(),
            build_result=build,
            started=0.0,
        )
        self.assertIsInstance(result, MergeResult)
        self.assertEqual(result.entity_map[1], 1)
        self.assertIn(result.entity_map[2], (2, 3))

        with open_db(self.target, readonly=True) as db:
            conn = db.connection
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM T3_1_episode").fetchone()[0], 2)
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM T3_1_episode WHERE no=2").fetchone()[0], 1
            )
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM T3_3_scene_beat").fetchone()[0], 2
            )
            self.assertEqual(
                conn.execute("SELECT MAX(ordinal) FROM T2_1_beat").fetchone()[0], 2
            )
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM T1_3_alias").fetchone()[0], 2
            )
            self.assertEqual(
                conn.execute("SELECT original FROM T1_2_entity WHERE name='小美'").fetchone()[0],
                1,
            )
            self.assertEqual(
                conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='T3_3_shot_beat'"
                ).fetchone(),
                None,
            )
            self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])


if __name__ == "__main__":
    unittest.main()


class AddEpisodePreflightTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.target = self.root / "target.db"
        self.source = self.root / "ep.mp4"
        self.source.write_bytes(b"not a real video")
        with open_db(self.target, create=True) as db:
            conn = db.connection
            _meta(conn)
            _draft(conn)
            _episode(conn, 1, title="第一集")
            conn.commit()

    def tearDown(self):
        self._tmp.cleanup()

    def test_duplicate_episode_no_is_rejected_before_pipeline(self):
        options = AddEpisodeOptions(episode_no=1)
        with self.assertRaises(MergeError):
            add_episode(self.source, self.target, 1, llm=object(), options=options)

    def test_missing_draft_is_rejected(self):
        with self.assertRaises(MergeError):
            add_episode(self.source, self.target, 99, llm=object())

    def test_non_script_draft_is_rejected(self):
        with open_db(self.target) as db:
            db.execute("UPDATE T3_5_draft SET form='novel' WHERE id=1")
            db.commit()
        with self.assertRaises(MergeError):
            add_episode(self.source, self.target, 1, llm=object())

    def test_v21_target_is_rejected(self):
        with open_db(self.target) as db:
            db.execute("PRAGMA user_version = 21")
            db.commit()
        with self.assertRaises(MergeError):
            add_episode(self.source, self.target, 1, llm=object())


class LifecycleConflictTest(unittest.TestCase):
    def test_duplicate_foreshadow_paid_is_reported(self):
        from storydb.merge.service import _merge_foreshadow_beats

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            old = root / "old.db"
            new = root / "new.db"
            for path, desc in ((old, "旧"), (new, "新")):
                with open_db(path, create=True) as db:
                    conn = db.connection
                    conn.execute(
                        "INSERT INTO T2_1_beat (id, ordinal, title, emotion, tension)"
                        " VALUES (1, 1, ?, 0, 3)",
                        (f"{desc}1",),
                    )
                    conn.execute(
                        "INSERT INTO T2_1_beat (id, ordinal, title, emotion, tension)"
                        " VALUES (2, 2, ?, 0, 3)",
                        (f"{desc}2",),
                    )
                    conn.execute(
                        "INSERT INTO T2_4_foreshadow (id, subject, kind, importance)"
                        " VALUES (1, '玉佩', 'mystery', 3)"
                    )
                    conn.execute(
                        "INSERT INTO T2_8_foreshadow_beat (foreshadow_id, beat_id, status)"
                        " VALUES (1, 1, 'planted')"
                    )
                    conn.execute(
                        "INSERT INTO T2_8_foreshadow_beat (foreshadow_id, beat_id, status)"
                        " VALUES (1, 2, 'paid')"
                    )
                    conn.commit()
            conflicts: list[str] = []
            with open_db(old) as a, open_db(new) as b:
                _merge_foreshadow_beats(
                    a.connection, b.connection, {1: 1}, {1: 1, 2: 2}, conflicts=conflicts
                )
            self.assertTrue(any("paid" in item for item in conflicts), conflicts)


class DomainPromptTest(unittest.TestCase):
    def test_each_domain_has_its_own_prompt(self):
        from storydb.prompts import PromptRegistry

        registry = PromptRegistry()
        for domain in (
            "alias",
            "relation",
            "fact",
            "plotline",
            "theme",
            "foreshadow",
        ):
            prompt = registry.get(f"video.merge_{domain}")
            self.assertEqual(prompt.version, 1)
        self.assertEqual(registry.get("video.merge_timeline").version, 3)


class TimelineMergeTest(unittest.TestCase):
    def test_layers_merge_and_renumber(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            old = root / "old.db"
            new = root / "new.db"
            with open_db(old, create=True) as db:
                conn = db.connection
                conn.execute(
                    "INSERT INTO T1_1_timeline (id, name, kind, ordinal, description)"
                    " VALUES (1, '现在', 'main', 1, '旧现在')"
                )
                conn.execute(
                    "INSERT INTO T1_1_timeline (id, name, kind, ordinal, description)"
                    " VALUES (2, '前世', 'flashback', 2, '旧前世')"
                )
                conn.execute(
                    "INSERT INTO T2_1_beat (id, timeline_id, ordinal, title, emotion, tension)"
                    " VALUES (1, 1, 1, '旧现在拍', 0, 3)"
                )
                conn.execute(
                    "INSERT INTO T2_1_beat (id, timeline_id, ordinal, title, emotion, tension)"
                    " VALUES (2, 2, 2, '旧前世拍', 0, 3)"
                )
                conn.commit()
            with open_db(new, create=True) as db:
                conn = db.connection
                conn.execute(
                    "INSERT INTO T1_1_timeline (id, name, kind, ordinal, description)"
                    " VALUES (1, '现在线', 'main', 7, '新现在')"
                )
                conn.execute(
                    "INSERT INTO T1_1_timeline (id, name, kind, ordinal, description)"
                    " VALUES (2, '回忆', 'flashback', 9, '新回忆')"
                )
                conn.execute(
                    "INSERT INTO T2_1_beat (id, timeline_id, ordinal, title, emotion, tension)"
                    " VALUES (1, 1, 1, '新现在拍', 0, 3)"
                )
                conn.execute(
                    "INSERT INTO T2_1_beat (id, timeline_id, ordinal, title, emotion, tension)"
                    " VALUES (2, 2, 2, '新回忆拍', 0, 3)"
                )
                conn.commit()
            plan = TimelinePlan(
                layers=[
                    TimelineLayer(0, (("old", 2),), "前世"),
                    TimelineLayer(1, (("old", 1), ("new", 1)), "现在"),
                    TimelineLayer(2, (("new", 2),), "回忆"),
                ]
            )
            with open_db(old) as a, open_db(new) as b:
                mapping = _merge_timelines(a.connection, b.connection, plan)
                self.assertEqual(mapping, {1: 1, 2: 3})
                beats = _merge_beats(a.connection, b.connection, mapping, {})
                self.assertEqual(len(beats), 2)
                rows = [
                    tuple(row)
                    for row in a.connection.execute(
                        "SELECT id, name, ordinal, description FROM T1_1_timeline ORDER BY ordinal"
                    )
                ]
                self.assertEqual(
                    rows,
                    [
                        (2, "前世", 0, "旧前世"),
                        (1, "现在", 1, "旧现在 → 新现在"),
                        (3, "回忆", 2, "新回忆"),
                    ],
                )
                beat_timelines = {
                    int(row[0]): int(row[1])
                    for row in a.connection.execute(
                        "SELECT ordinal, timeline_id FROM T2_1_beat WHERE ordinal IN (3, 4)"
                    )
                }
                self.assertEqual(beat_timelines, {3: 1, 4: 3})

    def test_fallback_renumbers_global_ordinals(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            old = root / "old.db"
            new = root / "new.db"
            with open_db(old, create=True) as db:
                conn = db.connection
                for name in ("A", "B"):
                    conn.execute(
                        "INSERT INTO T1_1_timeline (name, kind, ordinal, description)"
                        " VALUES (?, 'main', 5, ?)",
                        (name, name),
                    )
                conn.commit()
            with open_db(new, create=True) as db:
                conn = db.connection
                conn.execute(
                    "INSERT INTO T1_1_timeline (name, kind, ordinal, description)"
                    " VALUES ('C', 'main', 9, 'C')"
                )
                conn.commit()
            with open_db(old) as a, open_db(new) as b:
                _merge_timelines(a.connection, b.connection, None)
                ordinals = [
                    int(row[0])
                    for row in a.connection.execute(
                        "SELECT ordinal FROM T1_1_timeline ORDER BY ordinal"
                    )
                ]
                self.assertEqual(ordinals, [0, 1, 2])
