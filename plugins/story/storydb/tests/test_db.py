"""db：schema 资源、创建/只读打开、事务。"""
from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path

from storydb.db import SCHEMA_VERSION, create_db, open_db, schema_sql
from storydb.errors import SchemaError

from tests.story_fixtures import write_v20


class SchemaResourceTest(unittest.TestCase):
    def test_schema_version(self):
        self.assertEqual(SCHEMA_VERSION, 25)
        self.assertIn("PRAGMA user_version = 25", schema_sql())


class StoryDBTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="storydb-db-"))
        self.path = self.tmp / "story.db"

    def test_create_and_readonly(self):
        db = create_db(self.path)
        self.assertEqual(db.schema_version(), 25)
        self.assertIn("T2_1_beat", db.table_names())
        self.assertIsNone(db.meta())
        db.close()

        readonly = open_db(self.path, readonly=True)
        self.assertTrue(readonly.readonly)
        with self.assertRaises(sqlite3.OperationalError):
            readonly.execute("INSERT INTO T0_1_meta(title, kind) VALUES ('x', 'novel')")
        readonly.close()

    def test_create_existing_fails_without_overwrite(self):
        create_db(self.path).close()
        with self.assertRaises(SchemaError):
            create_db(self.path)
        create_db(self.path, overwrite=True).close()

    def test_missing_db(self):
        with self.assertRaises(SchemaError):
            open_db(self.tmp / "missing.db")

    def test_transaction_commit_and_rollback(self):
        db = create_db(self.path)
        with db.transaction():
            db.execute("INSERT INTO T0_1_meta(title, kind) VALUES ('提交', 'novel')")
        self.assertEqual(db.meta()["title"], "提交")
        with self.assertRaises(RuntimeError):
            with db.transaction():
                db.execute("UPDATE T0_1_meta SET title='回滚' WHERE id=1")
                raise RuntimeError("boom")
        self.assertEqual(db.meta()["title"], "提交")
        db.close()

    def test_open_legacy_db_readonly(self):
        write_v20(self.path)
        db = open_db(self.path, readonly=True)
        self.assertEqual(db.schema_version(), 20)
        self.assertIn("T1_2_entity", db.table_names())
        db.close()


if __name__ == "__main__":
    unittest.main()
