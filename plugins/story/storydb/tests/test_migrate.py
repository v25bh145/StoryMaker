"""db：旧 v13–v21 schema 迁移到当前版本。"""
from __future__ import annotations

import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path

from storydb.db import SCHEMA_VERSION, open_db, schema_sql
from storydb.db.migrate import migrate_db
from tests.helpers import seed_db

from tests.story_fixtures import write_v15


class MigrateTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_v15_migrates_and_preserves_rows(self) -> None:
        path = write_v15(self.root / "schema-v15.db")
        migrate_db(path)
        with open_db(path, readonly=True) as db:
            self.assertEqual(db.schema_version(), SCHEMA_VERSION)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T1_4_character_profile").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T1_9_plotline").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T3_3_scene_beat").fetchone()[0], 1)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            cols = [row[1] for row in db.execute("PRAGMA table_info(T2_4_foreshadow)")]
            self.assertIn("importance", cols)
            self.assertNotIn("plant_strength", cols)
            self.assertEqual(
                db.execute("SELECT importance FROM T2_4_foreshadow WHERE id = 1").fetchone()[0], 5,
            )

    def test_v15_migration_is_idempotent(self) -> None:
        path = write_v15(self.root / "schema-v15.db")
        migrate_db(path)
        migrate_db(path)
        with open_db(path, readonly=True) as db:
            self.assertEqual(db.schema_version(), SCHEMA_VERSION)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T1_4_character_profile").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T3_3_scene_beat").fetchone()[0], 1)

    def test_v17_migrates_and_preserves_rows(self) -> None:
        # 示例库是 gitignored 的生成物，版本会随最近一次 build 变化；这里把它
        # 标成 v17 再迁移，只验证“旧版本号 + 当前表形状”能从迁移路径走通且行数不丢。
        seed = self.root / "seed.db"
        seed_db(seed).close()
        path = self.root / "v17.db"
        shutil.copy(seed, path)
        with sqlite3.connect(path) as connection:
            before = (
                connection.execute("SELECT COUNT(*) FROM T2_1_beat").fetchone()[0],
                connection.execute("SELECT COUNT(*) FROM T1_2_entity").fetchone()[0],
            )
            connection.execute("PRAGMA user_version = 17")
            connection.commit()
        migrate_db(path)
        with open_db(path, readonly=True) as db:
            self.assertEqual(db.schema_version(), SCHEMA_VERSION)
            after = (
                db.execute("SELECT COUNT(*) FROM T2_1_beat").fetchone()[0],
                db.execute("SELECT COUNT(*) FROM T1_2_entity").fetchone()[0],
            )
            self.assertEqual(after, before)

    def test_v22_preserves_shots(self) -> None:
        seed = self.root / "seed.db"
        seed_db(seed).close()
        path = self.root / "v22.db"
        shutil.copy2(seed, path)
        with sqlite3.connect(path) as connection:
            scene_id = connection.execute("SELECT id FROM T3_2_scene ORDER BY id LIMIT 1").fetchone()[0]
            connection.execute(
                """
                INSERT INTO T3_4_shot
                  (scene_id, ordinal, start_ms, end_ms, time_ms, shot_size,
                   camera_pos, camera_mov, camera_zoom, camera_angle, effect, description)
                VALUES (?, 1, 0, 3000, 3000, '特写', '画面中，齐眼', '定', '全景深', '平', '无', '测试镜头')
                """,
                (scene_id,),
            )
            connection.execute("PRAGMA user_version = 22")
            connection.commit()
        migrate_db(path)
        with open_db(path, readonly=True) as db:
            self.assertEqual(db.schema_version(), SCHEMA_VERSION)
            row = db.execute(
                "SELECT ordinal, start_ms, end_ms, shot_size, description FROM T3_4_shot"
            ).fetchone()
            self.assertEqual(tuple(row), (1, 0, 3000, "特写", "测试镜头"))

    def test_open_for_write_migrates_old_db(self) -> None:
        path = write_v15(self.root / "schema-v15.db")
        with open_db(path, migrate=True) as db:
            self.assertEqual(db.schema_version(), SCHEMA_VERSION)
        self.assertIn(f"PRAGMA user_version = {SCHEMA_VERSION}", schema_sql())


if __name__ == "__main__":
    unittest.main()
