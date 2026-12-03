from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from starlette.testclient import TestClient

from storydb.serve.app import create_app
from storydb.serve.jobs import JobManager

TOKEN = "t"


class JobLogsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.state = Path(self._tmp.name)
        self.jobs = JobManager(self.state, max_workers=1)
        self.addCleanup(self.jobs.shutdown)
        self.job = self.jobs.submit("fake", str(self.state / "fake.db"), {})
        self.app = create_app(token=TOKEN, state_dir=self.state, jobs=self.jobs)
        self.client = TestClient(self.app, headers={"Authorization": f"Bearer {TOKEN}"})

    def test_health_v2(self):
        response = self.client.get("/api/health")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["apiVersion"], 2)
        self.assertEqual(body["schemaVersion"], 25)
        for feature in ("schema", "rows", "records", "graph", "search", "probe", "deletePlan", "jobLogs", "stats"):
            self.assertIn(feature, body["features"])

    def test_logs_tail_and_limits(self):
        path = self.jobs.log_path(self.job.id)
        path.write_text("\n".join(f"line {i}" for i in range(1, 61)) + "\n", encoding="utf-8")
        response = self.client.get(f"/api/jobs/{self.job.id}/logs?tail=50")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["lines"], 50)
        self.assertTrue(body["text"].startswith("line 11"))
        self.assertTrue(body["truncated"])
        clamped = self.client.get(f"/api/jobs/{self.job.id}/logs?tail=5000")
        self.assertEqual(clamped.status_code, 200)
        self.assertEqual(clamped.json()["lines"], 60)

    def test_logs_errors(self):
        self.assertEqual(self.client.get("/api/jobs/not-an-id/logs").status_code, 400)
        self.assertEqual(self.client.get("/api/jobs/aaaaaaaaaaaa/logs").status_code, 404)
        path = self.jobs.log_path(self.job.id)
        path.write_text("hello", encoding="utf-8")
        path.unlink()
        self.assertEqual(self.client.get(f"/api/jobs/{self.job.id}/logs").status_code, 404)

    def test_logs_truncate_one_megabyte(self):
        path = self.jobs.log_path(self.job.id)
        path.write_text(("x" * 1023 + "\n") * 1200, encoding="utf-8")
        response = self.client.get(f"/api/jobs/{self.job.id}/logs?tail=10")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertTrue(body["truncated"])
        self.assertLessEqual(len(body["text"].encode("utf-8")), 1024 * 1024)
        self.assertEqual(body["lines"], 10)

    def test_detail_and_list(self):
        self.jobs.log_path(self.job.id).write_text("a\nb\n", encoding="utf-8")
        detail = self.client.get(f"/api/jobs/{self.job.id}").json()["job"]
        self.assertEqual(detail["provider"], "story")
        self.assertTrue(detail["logAvailable"])
        listing = self.client.get("/api/jobs?limit=1&offset=0&q=fake").json()
        self.assertEqual(listing["total"], 1)
        self.assertEqual(listing["jobs"][0]["provider"], "story")
        self.assertEqual(self.client.get("/api/jobs?limit=201").status_code, 400)


if __name__ == "__main__":
    unittest.main()
