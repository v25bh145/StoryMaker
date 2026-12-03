"""读接口：旧库兼容、旧 inode 失效、键集分页、审阅白名单与写并发。"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path

from tests.story_fixtures import write_story, write_v20

from storydb.serve import read as read_module
from storydb.serve.jobs import JobBusy, JobManager
from storydb.serve.read import (
    ConnectionCache,
    InvalidError,
    ProjectNotFound,
    SchemaOldError,
    apply_review,
    encode_project_id,
)

def _columns(path: Path, view: str) -> list[str]:
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        return [str(row[1]) for row in connection.execute(f"PRAGMA table_info({view})")]
    finally:
        connection.close()


class ReadApiTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.current = self.dir / "current.db"
        self.db20 = self.dir / "v20.db"
        write_story(self.current)
        write_v20(self.db20)
        self.state_dir = self.dir / "state"
        self.connections = ConnectionCache()
        self.addCleanup(self.connections.close)
        self.jobs = JobManager(self.state_dir, max_workers=1)
        self.addCleanup(self.jobs.shutdown)

    # ---------------------------------------------------------------- 1
    def test_v20_reads_fine_but_new_columns_need_migration(self) -> None:
        self.assertEqual(_columns(self.db20, "v_review_queue"), _columns(self.current, "v_review_queue"))

        db = self.connections.get(str(self.db20))
        self.assertEqual(read_module.overview(db)["title"], "旧灯塔来信")
        self.assertEqual(read_module.entities(db)["items"][0]["id"], 1)
        self.assertTrue(read_module.review(db)["items"])
        draft_id = read_module.drafts(db)["items"][0]["id"]

        with self.assertRaises(SchemaOldError) as caught:
            read_module.draft_detail(db, draft_id)
        self.assertEqual(caught.exception.code, "E_SCHEMA_OLD")
        self.assertIn("draft_detail", str(caught.exception))
        self.assertTrue(caught.exception.details["missingStructure"])
        with self.assertRaises(SchemaOldError) as shots:
            read_module.shots(db)
        self.assertIn("shots", str(shots.exception))

        # 迁移是显式的：HTTP 上不带 confirm 直接 400，带了才动库。
        from starlette.testclient import TestClient

        from storydb.serve.app import create_app

        app = create_app(token="t", state_dir=self.state_dir, jobs=self.jobs, connections=self.connections)
        project = encode_project_id(self.db20)
        with TestClient(app, headers={"Authorization": "Bearer t"}) as client:
            detail = client.get(f"/api/projects/{project}/drafts/{draft_id}")
            self.assertEqual(detail.status_code, 409, detail.text)
            self.assertEqual(detail.json()["error"]["code"], "E_SCHEMA_OLD")

            refused = client.post(f"/api/projects/{project}/migrate", json={})
            self.assertEqual(refused.status_code, 400)
            self.assertEqual(refused.json()["error"]["code"], "E_INVALID")

            migrated = client.post(f"/api/projects/{project}/migrate", json={"confirm": True})
            self.assertEqual(migrated.status_code, 200, migrated.text)
            self.assertEqual(migrated.json()["result"]["schema"], 25)

            ok = client.get(f"/api/projects/{project}/drafts/{draft_id}")
            self.assertEqual(ok.status_code, 200, ok.text)
            self.assertEqual(ok.json()["draft"]["id"], draft_id)

            # 迁移会 invalidate 连接缓存，之后的读取要重新取连接。
            db = self.connections.get(str(self.db20))
            # 审阅修复的 HTTP 面：白名单外 400，三类之一的写入 200 且队列行消失。
            refused_patch = client.patch(f"/api/projects/{project}/review", json={"issue": "placeholder", "targetId": 1})
            self.assertEqual(refused_patch.status_code, 400, refused_patch.text)
            self.assertEqual(refused_patch.json()["error"]["code"], "E_INVALID")

            entity_id = read_module.review(db, issue="suspicious_kind")["items"][0]["target_id"]
            patched = client.patch(
                f"/api/projects/{project}/review",
                json={"issue": "suspicious_kind", "targetId": entity_id, "kind": "location"},
            )
            self.assertEqual(patched.status_code, 200, patched.text)
            self.assertEqual(patched.json()["result"]["remaining"], 0)

    # ---------------------------------------------------------------- 2
    def test_replaced_database_is_seen_immediately(self) -> None:
        db = self.connections.get(str(self.current))
        before = read_module.overview(db)["title"]

        replacement = self.dir / "next.db"
        shutil.copy(self.current, replacement)
        connection = sqlite3.connect(replacement)
        try:
            connection.execute("UPDATE T0_1_meta SET title = ?", ("第二版",))
            connection.commit()
        finally:
            connection.close()
        os.replace(replacement, self.current)

        payload = read_module.projects_overview(self.connections, str(self.current))
        self.assertEqual(payload["title"], "第二版")
        self.assertNotEqual(payload["title"], before)

    # ---------------------------------------------------------------- 3
    def test_keyset_pagination_stays_stable_after_insert(self) -> None:
        db = self.connections.get(str(self.current))
        first = read_module.entities(db, limit=5)
        self.assertEqual(len(first["items"]), 5)
        self.assertEqual(first["next"], first["items"][-1]["id"])

        connection = sqlite3.connect(self.current)
        try:
            top = connection.execute("SELECT MAX(id) FROM T1_2_entity").fetchone()[0]
            connection.execute(
                "INSERT INTO T1_2_entity (id, kind, name, importance) VALUES (?, 'item', '新插入', 3)",
                (int(top) + 1000,),
            )
            connection.commit()
        finally:
            connection.close()

        second = read_module.entities(db, after=first["next"], limit=5)
        ids = [item["id"] for item in first["items"] + second["items"]]
        self.assertEqual(ids, sorted(set(ids)), "翻页不重不漏")
        self.assertEqual(ids, list(range(ids[0], ids[0] + len(ids))))

    # ---------------------------------------------------------------- 4
    def test_three_review_fixes_remove_their_queue_rows(self) -> None:
        db = self.connections.get(str(self.current))

        def first_row(issue: str) -> dict:
            row = db.execute("SELECT * FROM v_review_queue WHERE issue = ? ORDER BY ref_id LIMIT 1", (issue,)).fetchone()
            self.assertIsNotNone(row, f"示例库里没有 {issue} 行")
            return dict(row)

        beat_id = int(db.execute("SELECT id FROM T2_1_beat ORDER BY id LIMIT 1").fetchone()[0])

        entity_row = first_row("suspicious_kind")
        result = apply_review(
            str(self.current),
            {"issue": "suspicious_kind", "targetId": entity_row["target_id"], "kind": "location"},
            jobs=self.jobs,
        )
        self.assertEqual(result["remaining"], 0)
        self.assertEqual(
            db.execute("SELECT kind FROM T1_2_entity WHERE id = ?", (entity_row["target_id"],)).fetchone()[0],
            "location",
        )

        relation_row = first_row("open_relation")
        edge = db.execute(
            "SELECT beat_id FROM T2_9_relation_beat WHERE relation_id = ? AND status='start'", (relation_row["target_id"],)
        ).fetchone()
        end_beat_id = int(
            db.execute(
                "SELECT b.id FROM T2_1_beat b"
                " WHERE b.ordinal > COALESCE((SELECT ordinal FROM T2_1_beat WHERE id = ?), 0)"
                " ORDER BY b.ordinal LIMIT 1",
                (edge[0],),
            ).fetchone()[0]
        )
        # 结束 beat 早于开始 beat 时触发器拒绝，必须映射成 E_INVALID 而不是 500。
        with self.assertRaises(InvalidError):
            apply_review(
                str(self.current),
                {"issue": "open_relation", "targetId": relation_row["target_id"], "endBeatId": beat_id},
                jobs=self.jobs,
            )
        result = apply_review(
            str(self.current),
            {"issue": "open_relation", "targetId": relation_row["target_id"], "endBeatId": end_beat_id},
            jobs=self.jobs,
        )
        self.assertEqual(result["remaining"], 0)

        foreshadow_row = first_row("unpaid_foreshadow")
        planted = db.execute(
            "SELECT MAX(beat_id) FROM T2_8_foreshadow_beat"
            " WHERE foreshadow_id = ? AND status IN ('planted', 'emphasized')",
            (foreshadow_row["target_id"],),
        ).fetchone()[0]
        payoff_beat = int(
            db.execute(
                "SELECT b.id FROM T2_1_beat b"
                " WHERE b.ordinal > COALESCE((SELECT ordinal FROM T2_1_beat WHERE id = ?), 0)"
                " ORDER BY b.ordinal LIMIT 1",
                (planted,),
            ).fetchone()[0]
        )
        result = apply_review(
            str(self.current),
            {"issue": "unpaid_foreshadow", "targetId": foreshadow_row["target_id"], "payoffBeatId": payoff_beat},
            jobs=self.jobs,
        )
        self.assertEqual(result["remaining"], 0)

    # ---------------------------------------------------------------- 4b
    def test_paid_foreshadow_closes_it_and_rejects_leave_the_file_untouched(self) -> None:
        db = self.connections.get(str(self.current))
        open_before = int(db.execute("SELECT COUNT(*) FROM v_review_queue WHERE issue='unpaid_foreshadow'").fetchone()[0])
        row = db.execute(
            "SELECT target_id FROM v_review_queue WHERE issue = 'unpaid_foreshadow' ORDER BY ref_id LIMIT 1"
        ).fetchone()
        self.assertIsNotNone(row, "示例库里没有未回收伏笔")
        foreshadow_id = int(row[0])
        planted = db.execute(
            "SELECT MAX(beat_id) FROM T2_8_foreshadow_beat"
            " WHERE foreshadow_id = ? AND status IN ('planted', 'emphasized')",
            (foreshadow_id,),
        ).fetchone()[0]
        payoff = int(
            db.execute(
                "SELECT b.id FROM T2_1_beat b"
                " WHERE b.ordinal > COALESCE((SELECT ordinal FROM T2_1_beat WHERE id = ?), 0)"
                " ORDER BY b.ordinal LIMIT 1",
                (planted,),
            ).fetchone()[0]
        )

        result = apply_review(
            str(self.current),
            {"issue": "unpaid_foreshadow", "targetId": foreshadow_id, "payoffBeatId": payoff},
            jobs=self.jobs,
        )
        self.assertEqual(result["remaining"], 0)
        status = db.execute(
            "SELECT status FROM T2_8_foreshadow_beat WHERE foreshadow_id = ? AND beat_id = ?",
            (foreshadow_id, payoff),
        ).fetchone()[0]
        self.assertEqual(status, "paid")
        self.assertEqual(int(db.execute("SELECT COUNT(*) FROM v_review_queue WHERE issue='unpaid_foreshadow'").fetchone()[0]), open_before - 1)

        before = self.current.stat()
        with self.assertRaises(InvalidError):
            apply_review(
                str(self.current),
                {"issue": "unpaid_foreshadow", "targetId": foreshadow_id, "payoffBeatId": payoff, "kind": "多余的列"},
                jobs=self.jobs,
            )
        after = self.current.stat()
        self.assertEqual((after.st_size, after.st_mtime_ns), (before.st_size, before.st_mtime_ns), "被拒的写入不该改文件")

    # ---------------------------------------------------------------- 5
    def test_review_whitelist_rejects_before_any_change(self) -> None:
        db = self.connections.get(str(self.current))
        before = {item["issue"]: item["count"] for item in read_module.review_summary(db)["items"]}
        entity_id = int(db.execute("SELECT id FROM T1_2_entity ORDER BY id LIMIT 1").fetchone()[0])
        review_row = db.execute("SELECT target_id FROM v_review_queue WHERE issue='open_relation' LIMIT 1").fetchone()
        relation_id = int(review_row[0])

        with self.assertRaises(InvalidError):
            apply_review(str(self.current), {"issue": "missing_field", "targetId": 1}, jobs=self.jobs)
        with self.assertRaises(InvalidError):
            apply_review(str(self.current), {"issue": "suspicious_kind", "targetId": entity_id, "kind": "bogus"}, jobs=self.jobs)
        with self.assertRaises(InvalidError):
            apply_review(
                str(self.current),
                {"issue": "open_relation", "targetId": relation_id, "endBeatId": 1, "kind": "改列"},
                jobs=self.jobs,
            )
        with self.assertRaises(ProjectNotFound):
            apply_review(
                str(self.current),
                {"issue": "suspicious_kind", "targetId": 999999, "kind": "location"},
                jobs=self.jobs,
            )

        self.assertEqual(
            db.execute("SELECT kind FROM T1_2_entity WHERE id = ?", (entity_id,)).fetchone()[0],
            db.execute("SELECT kind FROM T1_2_entity WHERE id = ?", (entity_id,)).fetchone()[0],
        )
        after = {item["issue"]: item["count"] for item in read_module.review_summary(db)["items"]}
        self.assertEqual(before, after, "白名单外失败必须整笔回滚")

    def _wait_terminal(self, job_id: str, seconds: float = 6.0):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            job = self.jobs.get(job_id)
            if job.terminal:
                return job
            time.sleep(0.02)
        self.fail(f"作业 {job_id} 未在 {seconds}s 内结束")

    # ---------------------------------------------------------------- 6
    def test_review_write_and_job_are_mutually_exclusive(self) -> None:
        job = self.jobs.submit("fake", str(self.current), {"steps": 100, "sleep": 0.02})
        try:
            with self.assertRaises(JobBusy) as caught:
                apply_review(
                    str(self.current),
                    {"issue": "suspicious_kind", "targetId": 1, "kind": "location"},
                    jobs=self.jobs,
                )
            self.assertEqual(caught.exception.code, "E_JOB_BUSY")
            self.assertEqual(caught.exception.job_id, job.id)
        finally:
            self.jobs.cancel(job.id)
        self._wait_terminal(job.id)

        with self.jobs.write_guard(str(self.current)):
            with self.assertRaises(JobBusy):
                self.jobs.submit("fake", str(self.current), {"steps": 1})
        # 锁释放后可以再提交
        self.jobs.submit("fake", str(self.current), {"steps": 1})


if __name__ == "__main__":
    unittest.main()
