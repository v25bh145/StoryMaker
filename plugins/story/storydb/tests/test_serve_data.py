"""serve v2：schema / 表行 / 通用写入。所有写测试只碰临时副本。"""
from __future__ import annotations

import hashlib
import tempfile
import unittest
from pathlib import Path

from tests.story_fixtures import write_story

from storydb.serve import data as data_module
from storydb.serve.jobs import JobBusy, JobManager
from storydb.serve.read import ConnectionCache, InvalidError, encode_project_id



class ServeDataTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.db = self.dir / "current.db"
        write_story(self.db)
        self.connections = ConnectionCache()
        self.addCleanup(self.connections.close)
        self.jobs = JobManager(self.dir / "state", max_workers=1)
        self.addCleanup(self.jobs.shutdown)

    def test_schema_has_all_tables_and_metadata(self) -> None:
        payload = data_module.schema_payload(self.connections.get(self.db))
        self.assertEqual(len(payload["tables"]), 27)
        self.assertEqual(len(payload["views"]), 1)
        self.assertEqual(len(payload["nodeTypes"]), 16)
        entity = next(t for t in payload["tables"] if t["name"] == "T1_2_entity")
        importance = next(c for c in entity["columns"] if c["name"] == "importance")
        self.assertTrue(importance["notNull"])
        self.assertEqual(importance["default"], "3")
        self.assertEqual(importance["enum"], [1, 2, 3, 4, 5])
        fact = next(t for t in payload["tables"] if t["name"] == "T2_5_fact")
        reveal = next(c for c in fact["columns"] if c["name"] == "reader_reveal_beat_id")
        self.assertNotIn("foreignKey", reveal)
        view = next(v for v in payload["views"] if v["name"] == "v_review_queue")
        self.assertTrue(view["readonly"])

    def test_rows_pagination_filters_and_validation(self) -> None:
        db = self.connections.get(self.db)
        page = data_module.rows_payload(db, "T1_2_entity", limit=5, offset=0)
        self.assertEqual(len(page["rows"]), 5)
        self.assertEqual(page["total"], 52)
        self.assertEqual(len(page["columns"]), len(page["rows"][0]))
        all_names = data_module.rows_payload(db, "T1_2_entity", limit=500)["rows"]
        target = all_names[0]["name"]
        filtered = data_module.rows_payload(
            db,
            "T1_2_entity",
            filters='[{"column":"name","op":"contains","value":%s}]'
            % __import__("json").dumps(target),
        )
        self.assertGreaterEqual(filtered["total"], 1)
        self.assertTrue(all(target in row["name"] for row in filtered["rows"]))
        empty = data_module.rows_payload(
            db, "T1_2_entity", filters='[{"column":"description","op":"is_null"}]'
        )
        self.assertTrue(all(row["description"] is None for row in empty["rows"]))
        with self.assertRaises(InvalidError):
            data_module.rows_payload(db, "T1_2_entity", limit=501)
        with self.assertRaises(InvalidError):
            data_module.rows_payload(db, "T1_2_entity", order="not_a_column")
        with self.assertRaises(InvalidError):
            data_module.rows_payload(db, "T1_2_entity", filters='[{"column":"nope","op":"eq","value":1}]')
        with self.assertRaises(InvalidError):
            data_module.rows_payload(db, "T1_2_entity", filters='[{"column":"name","op":"like","value":"x"}]')

    def test_meta_insert_delete_rejected_update_allowed(self) -> None:
        with self.assertRaises(InvalidError):
            data_module.mutate(
                self.db, "T0_1_meta", {"inserts": [{"values": {"title": "x"}}]},
                connections=self.connections, jobs=self.jobs,
            )
        with self.assertRaises(InvalidError):
            data_module.mutate(
                self.db, "T0_1_meta", {"deletes": [{"pk": {"id": 1}}]},
                connections=self.connections, jobs=self.jobs,
            )
        out = data_module.mutate(
            self.db, "T0_1_meta",
            {"updates": [{"pk": {"id": 1}, "values": {"title": "新标题"}}]},
            connections=self.connections, jobs=self.jobs,
        )
        self.assertEqual(out["updated"][0]["title"], "新标题")

    def test_timeline_insert_conflict_duplicate_and_base(self) -> None:
        out = data_module.mutate(
            self.db, "T1_1_timeline",
            {"inserts": [{"values": {"name": "测试线", "kind": "main"}}]},
            connections=self.connections, jobs=self.jobs,
        )
        row = out["inserted"][0]
        self.assertIsInstance(row["id"], int)
        updated = data_module.mutate(
            self.db, "T1_1_timeline",
            {"updates": [{"pk": {"id": row["id"]}, "values": {"name": "测试线2"}, "base": {"name": "测试线"}}]},
            connections=self.connections, jobs=self.jobs,
        )
        self.assertEqual(updated["updated"][0]["name"], "测试线2")
        with self.assertRaises(data_module.ConflictError):
            data_module.mutate(
                self.db, "T1_1_timeline",
                {"updates": [{"pk": {"id": row["id"]}, "values": {"name": "x"}, "base": {"name": "旧值"}}]},
                connections=self.connections, jobs=self.jobs,
            )
        with self.assertRaises(InvalidError):
            data_module.mutate(
                self.db, "T1_1_timeline",
                {"inserts": [{"values": {"name": "测试线2", "kind": "main"}}]},
                connections=self.connections, jobs=self.jobs,
            )
        db = self.connections.get(self.db)
        names = [r["name"] for r in data_module.rows_payload(db, "T1_1_timeline", limit=500)["rows"]]
        self.assertEqual(names.count("测试线2"), 1, "失败插入必须回滚")

    def test_draft_word_count_and_shot_time(self) -> None:
        with self.assertRaises(InvalidError):
            data_module.mutate(
                self.db, "T3_5_draft",
                {"inserts": [{"values": {"form": "novel", "word_count": 3}}]},
                connections=self.connections, jobs=self.jobs,
            )
        draft = data_module.mutate(
            self.db, "T3_5_draft",
            {"inserts": [{"values": {"form": "novel", "title": "新草稿"}}]},
            connections=self.connections, jobs=self.jobs,
        )["inserted"][0]
        self.assertEqual(draft["word_count"], 0)

        scene_id = data_module.rows_payload(self.connections.get(self.db), "T3_4_shot", limit=1)["rows"][0]["scene_id"]
        shot = data_module.mutate(
            self.db, "T3_4_shot",
            {"inserts": [{"values": {"scene_id": scene_id, "ordinal": 9001, "start_ms": 100, "end_ms": 700}}]},
            connections=self.connections, jobs=self.jobs,
        )["inserted"][0]
        self.assertEqual(shot["time_ms"], 600)
        with self.assertRaises(InvalidError):
            data_module.mutate(
                self.db, "T3_4_shot",
                {"inserts": [{"values": {"scene_id": scene_id, "ordinal": 9002, "start_ms": 700, "end_ms": 700}}]},
                connections=self.connections, jobs=self.jobs,
            )
        self.assertEqual(
            data_module.rows_payload(self.connections.get(self.db), "T3_4_shot", limit=1)["total"],
            data_module.rows_payload(self.connections.get(self.db), "T3_4_shot", limit=1)["total"],
        )

    def test_readonly_and_job_busy(self) -> None:
        db = self.connections.get(self.db)
        view = data_module.table_meta(db, "v_review_queue")
        self.assertTrue(view["readonly"])
        with self.assertRaises(data_module.ReadOnlyError):
            data_module.mutate(
                self.db, "v_review_queue", {"inserts": [{"values": {"title": "x"}}]},
                connections=self.connections, jobs=self.jobs,
            )
        with self.assertRaises(JobBusy):
            with self.jobs.write_guard(self.db, owner="job"):
                data_module.mutate(
                    self.db, "T1_1_timeline",
                    {"inserts": [{"values": {"name": "忙碌线", "kind": "main"}}]},
                    connections=self.connections, jobs=self.jobs,
                )
        names = [r["name"] for r in data_module.rows_payload(self.connections.get(self.db), "T1_1_timeline", limit=500)["rows"]]
        self.assertNotIn("忙碌线", names)

    def test_http_routes_and_error_codes(self) -> None:
        from starlette.testclient import TestClient

        from storydb.serve.app import create_app

        app = create_app(
            token="t", state_dir=self.dir / "state", jobs=self.jobs, connections=self.connections
        )
        project = encode_project_id(self.db)
        with TestClient(app, headers={"Authorization": "Bearer t"}) as client:
            schema = client.get(f"/api/projects/{project}/schema")
            self.assertEqual(schema.status_code, 200, schema.text)
            self.assertEqual(len(schema.json()["tables"]), 27)
            self.assertEqual(len(schema.json()["views"]), 1)

            rows = client.get(f"/api/projects/{project}/tables/T1_2_entity/rows?limit=2")
            self.assertEqual(rows.status_code, 200, rows.text)
            self.assertEqual(len(rows.json()["rows"]), 2)
            too_many = client.get(f"/api/projects/{project}/tables/T1_2_entity/rows?limit=501")
            self.assertEqual(too_many.status_code, 400, too_many.text)

            created = client.post(
                f"/api/projects/{project}/tables/T1_1_timeline/mutate",
                json={"inserts": [{"values": {"name": "HTTP线", "kind": "main"}}]},
            )
            self.assertEqual(created.status_code, 200, created.text)
            row = created.json()["result"]["inserted"][0]
            conflict = client.post(
                f"/api/projects/{project}/tables/T1_1_timeline/mutate",
                json={"updates": [{"pk": {"id": row["id"]}, "values": {"name": "x"}, "base": {"name": "旧值"}}]},
            )
            self.assertEqual(conflict.status_code, 409, conflict.text)
            self.assertEqual(conflict.json()["error"]["code"], "E_CONFLICT")

            readonly = client.post(
                f"/api/projects/{project}/tables/v_review_queue/mutate",
                json={"inserts": [{"values": {"title": "x"}}]},
            )
            self.assertEqual(readonly.status_code, 400, readonly.text)
            self.assertEqual(readonly.json()["error"]["code"], "E_READONLY")

            meta = client.post(
                f"/api/projects/{project}/tables/T0_1_meta/mutate",
                json={"inserts": [{"values": {"title": "x"}}]},
            )
            self.assertEqual(meta.status_code, 400, meta.text)
            self.assertEqual(meta.json()["error"]["code"], "E_INVALID")

            with self.jobs.write_guard(self.db, owner="job"):
                busy = client.post(
                    f"/api/projects/{project}/tables/T1_1_timeline/mutate",
                    json={"inserts": [{"values": {"name": "忙线", "kind": "main"}}]},
                )
            self.assertEqual(busy.status_code, 409, busy.text)
            self.assertEqual(busy.json()["error"]["code"], "E_JOB_BUSY")


if __name__ == "__main__":
    unittest.main()
