"""schema + seed + 全部查询：全部必须跑通。"""
from __future__ import annotations

import pathlib
import sqlite3
import sys
import tempfile
import unittest

from tests.helpers import ROOT, new_db, seed_db


class SchemaTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db = pathlib.Path(self._tmp.name) / "t.db"

    def tearDown(self):
        self._tmp.cleanup()

    def test_tables_are_prefixed_by_layer(self):
        con = new_db(self.db)
        tables = [r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
            " AND name NOT LIKE 'sqlite_%'")]
        self.assertEqual(len(tables), 27)          # 27 张实体表
        for t in tables:
            self.assertRegex(t, r"^T[0-3]_\d+_")   # 层号 + 层内序号前缀

    def test_views_and_triggers(self):
        con = new_db(self.db)
        views = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='view'")}
        self.assertEqual(views, {"v_review_queue"})
        triggers = con.execute(
            "SELECT count(*) FROM sqlite_master WHERE type='trigger'").fetchone()[0]
        self.assertEqual(triggers, 28)

    def test_seed_counts(self):
        con = seed_db(self.db)
        n = lambda t: con.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
        self.assertEqual(n("T1_2_entity"), 10)
        self.assertEqual(n("T2_1_beat"), 12)
        self.assertEqual(n("T3_1_episode"), 5)
        self.assertEqual(n("T3_2_scene"), 10)
        self.assertEqual(n("T1_3_alias"), 9)
        self.assertEqual(n("T2_9_relation_beat"), 8)
        self.assertEqual(n("T2_10_alias_beat"), 12)
        self.assertEqual(n("T2_11_beat_plotline"), 13)
        self.assertEqual(con.execute(
            "SELECT count(*) FROM T2_11_beat_plotline WHERE beat_id=4").fetchone()[0], 2)
        self.assertEqual(n("T2_3_beat_edge"), 11)
        self.assertEqual(n("T2_4_foreshadow"), 3)
        self.assertEqual(n("T2_8_foreshadow_beat"), 5)
        self.assertEqual(n("T0_1_meta"), 1)

    def test_foreshadow_beat_requires_plant_and_order(self):
        con = seed_db(self.db)
        con.execute("INSERT INTO T2_4_foreshadow(subject) VALUES('测试伏笔')")
        fid = con.execute("SELECT last_insert_rowid()").fetchone()[0]
        # 没有埋设事件，不能直接回收
        with self.assertRaises(sqlite3.IntegrityError):
            con.execute("INSERT INTO T2_8_foreshadow_beat(foreshadow_id,status,beat_id) VALUES(?,?,?)", (fid, "paid", 2))
        con.execute("INSERT INTO T2_8_foreshadow_beat(foreshadow_id,status,beat_id) VALUES(?,?,?)", (fid, "planted", 5))
        # 回收不能早于/等于埋设
        with self.assertRaises(sqlite3.IntegrityError):
            con.execute("INSERT INTO T2_8_foreshadow_beat(foreshadow_id,status,beat_id) VALUES(?,?,?)", (fid, "paid", 5))
        con.execute("INSERT INTO T2_8_foreshadow_beat(foreshadow_id,status,beat_id) VALUES(?,?,?)", (fid, "paid", 6))
        # 一个伏笔只能有一个回收/反转
        with self.assertRaises(sqlite3.IntegrityError):
            con.execute("INSERT INTO T2_8_foreshadow_beat(foreshadow_id,status,beat_id) VALUES(?,?,?)", (fid, "subverted", 7))

    def test_profile_autocreated(self):
        con = new_db(self.db)
        con.execute("INSERT INTO T1_2_entity(kind,name) VALUES('character','阿甲')")
        self.assertEqual(con.execute("SELECT count(*) FROM T1_4_character_profile").fetchone()[0], 1)
        con.execute("INSERT INTO T1_2_entity(kind,name) VALUES('location','某城')")
        self.assertEqual(con.execute("SELECT count(*) FROM T1_5_location_profile").fetchone()[0], 1)

    def test_draft_has_title(self):
        con = new_db(self.db)
        cols = [r[1] for r in con.execute("PRAGMA table_info(T3_5_draft)")]
        self.assertIn("title", cols)

    def test_word_count_triggers(self):
        con = seed_db(self.db)
        row = con.execute("SELECT word_count FROM T3_5_draft").fetchone()
        scenes = con.execute("SELECT sum(word_count) FROM T3_2_scene").fetchone()[0]
        self.assertEqual(row[0], scenes)
        ep = con.execute("SELECT sum(word_count) FROM T3_1_episode").fetchone()[0]
        self.assertEqual(row[0], ep)

    def test_structured_comments_cover_every_table_and_column(self):
        """@table / @col 注释要覆盖每张表、每个字段；DDL 里的枚举要有释义。"""
        sys.path.insert(0, str(ROOT / "tools"))
        import schema_comments
        self.assertEqual(schema_comments.problems(), [])

    def test_draft_has_no_model_column(self):
        con = seed_db(self.db)
        cols = [r[1] for r in con.execute("PRAGMA table_info(T3_5_draft)")]
        self.assertNotIn("model", cols)
        tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        self.assertNotIn("T3_4_scene_entity", tables)
        self.assertNotIn("v_scene_cast", {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type = 'view'")})


    def test_foreshadow_subject_is_unique(self):
        con = seed_db(self.db)
        with self.assertRaises(sqlite3.IntegrityError):
            con.execute("INSERT INTO T2_4_foreshadow(subject,kind) VALUES('蓝色量尺','mystery')")

    def test_foreshadow_emphasized_event_and_description(self):
        con = seed_db(self.db)
        fid = con.execute("INSERT INTO T2_4_foreshadow(subject,kind) "
                          "VALUES('钟声','mystery')").lastrowid
        con.execute("INSERT INTO T2_8_foreshadow_beat"
                    "(foreshadow_id,status,beat_id,description) VALUES(?,?,?,?)",
                    (fid, "emphasized", 3, "再次点题强化"))
        self.assertEqual(con.execute(
            "SELECT description FROM T2_8_foreshadow_beat WHERE foreshadow_id=?", (fid,)
        ).fetchone()[0], "再次点题强化")
        rows = con.execute("SELECT issue,severity FROM v_review_queue "
                           "WHERE target_id=? AND source='foreshadow'", (fid,)).fetchall()
        self.assertIn(("emphasized_without_plant", "warn"), rows)

    def test_draft_logline(self):
        con = seed_db(self.db)
        con.execute("INSERT INTO T3_5_draft(title,logline,form) VALUES('卷1','一句话','novel')")
        self.assertEqual(con.execute(
            "SELECT logline FROM T3_5_draft ORDER BY id DESC LIMIT 1").fetchone()[0], "一句话")

if __name__ == "__main__":
    unittest.main()
