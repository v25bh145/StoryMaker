"""MCP 面：11 个 async 工具、等待语义、裁剪、结构化错误、事件循环不被堵。"""
from __future__ import annotations

import asyncio
import inspect
import json
import tempfile
import time
import unittest
from pathlib import Path

import httpx
from mcp.shared.memory import create_connected_server_and_client_session as connect

from tests.story_fixtures import write_story

from storydb.serve.jobs import JobManager
from storydb.serve.mcp_app import MAX_WAIT_SECONDS, create_server
from storydb.serve.read import ConnectionCache
from storydb.serve.runners import trim_result


EXPECTED_TOOLS = {
    "build_text",
    "build_video",
    "video_add_episode",
    "arrange",
    "render",
    "template",
    "job_status",
    "job_cancel",
    "jobs",
    "overview",
    "review_queue",
}
JOB_TOOLS = {"build_text", "build_video", "video_add_episode", "arrange", "render", "template"}


def _payload(result) -> dict:
    return json.loads(result.content[0].text)


class McpFaceTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.db = self.dir / "current.db"
        write_story(self.db)
        self.jobs = JobManager(self.dir / "state", max_workers=2)
        self.connections = ConnectionCache()
        self.server = create_server(jobs=self.jobs, connections=self.connections)

    async def asyncTearDown(self) -> None:
        self.jobs.shutdown()
        self.connections.close()

    def _wait_running(self, job_id: str, timeout: float = 5.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.jobs.get(job_id).state == "running":
                return
            time.sleep(0.02)
        self.fail(f"作业 {job_id} 没在 {timeout}s 内开始")

    def _wait_terminal(self, job_id: str, timeout: float = 6.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            job = self.jobs.get(job_id)
            if job.terminal:
                return job
            time.sleep(0.02)
        self.fail(f"作业 {job_id} 没在 {timeout}s 内结束")

    # ---------------------------------------------------------------- 1
    async def test_tools_list_has_exactly_eleven_async_tools(self) -> None:
        async with connect(self.server) as session:
            listed = await session.list_tools()
        names = {tool.name for tool in listed.tools}
        self.assertEqual(names, EXPECTED_TOOLS)
        self.assertFalse([name for name in names if name.startswith("story_")])
        tools = self.server._tool_manager._tools
        self.assertEqual(set(tools), EXPECTED_TOOLS)
        for name, tool in tools.items():
            self.assertTrue(tool.is_async, f"{name} 必须是 async def")
            self.assertTrue(inspect.iscoroutinefunction(tool.fn), name)
        for name in JOB_TOOLS:
            schema = tools[name].parameters
            self.assertIn("wait_seconds", schema["properties"], name)

    # ---------------------------------------------------------------- 2
    async def test_health_answers_fast_while_a_job_runs(self) -> None:
        from starlette.applications import Starlette

        from storydb.serve.auth import BearerAuth
        from storydb.serve.http import build_routes
        from storydb.serve.http_read import build_project_routes

        app = Starlette(
            routes=[
                *build_routes(
                    token="t",
                    state_dir=self.dir / "state",
                    health=lambda: {"ok": True},
                    jobs=self.jobs,
                    on_shutdown=lambda: None,
                ),
                *build_project_routes(connections=self.connections, jobs=self.jobs),
            ]
        )
        guarded = BearerAuth(app, "t")
        job = self.jobs.submit("fake", str(self.db), {"steps": 400, "sleep": 0.02})
        self._wait_running(job.id)
        transport = httpx.ASGITransport(app=guarded)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://t", headers={"Authorization": "Bearer t"}
        ) as client:
            for _ in range(10):
                response = await client.get("/api/health")
                self.assertEqual(response.status_code, 200)
                self.assertEqual(self.jobs.get(job.id).state, "running")
        self.jobs.cancel(job.id)

    # ---------------------------------------------------------------- 3
    async def test_wait_seconds_zero_returns_job_id_immediately(self) -> None:
        async with connect(self.server) as session:
            started = time.monotonic()
            payload = _payload(
                await session.call_tool(
                    "build_text",
                    {"source": str(self.dir / "missing.txt"), "db_path": str(self.dir / "new.db"), "wait_seconds": 0},
                )
            )
            elapsed = time.monotonic() - started
        self.assertTrue(payload["ok"], payload)
        self.assertTrue(payload["jobId"])
        self.assertLess(elapsed, 1.0)
        self.jobs.cancel(payload["jobId"])
        self._wait_terminal(payload["jobId"])

    async def test_wait_seconds_caps_at_45_and_stops_waiting(self) -> None:
        async with connect(self.server) as session:
            refused = _payload(
                await session.call_tool(
                    "build_text",
                    {"source": "x.txt", "db_path": str(self.dir / "x.db"), "wait_seconds": 60},
                )
            )
        self.assertFalse(refused["ok"])
        self.assertEqual(refused["error"]["code"], "E_INVALID")
        self.assertEqual(refused["error"]["details"]["max"], MAX_WAIT_SECONDS)
        from storydb.serve.mcp_app import _wait_seconds

        self.assertEqual(_wait_seconds(MAX_WAIT_SECONDS), MAX_WAIT_SECONDS)

        # 作业没跑完、wait 到点也要返回 jobId，不抛错。
        job = self.jobs.submit("fake", str(self.db), {"steps": 200, "sleep": 0.02})
        self._wait_running(job.id)
        started = time.monotonic()
        settled = await self.jobs.settle(job.id, 1)
        self.assertAlmostEqual(time.monotonic() - started, 1.0, delta=0.4)
        self.assertEqual(settled.id, job.id)
        self.assertEqual(settled.state, "running")
        self.jobs.cancel(job.id)

    # ---------------------------------------------------------------- 4
    def test_trim_result_drops_prompt_versions_and_artifacts(self) -> None:
        raw = {
            "db_path": "x.db",
            "mode": "story",
            "counts": {"beats": 3},
            "draft_ids": (1, 2),
            "warnings": [{"code": f"w{index}", "message": "m"} for index in range(8)],
            "usage": {"calls": 3},
            "prompt_versions": {"extract": 5},
            "artifacts": {"storyboard": "a.png"},
            "elapsed_sec": 1.5,
            "cache_hits": 2,
            "cache_misses": 1,
        }
        trimmed = trim_result("build_text", raw)
        self.assertEqual(
            set(trimmed),
            {"db_path", "mode", "counts", "draft_ids", "warnings", "usage", "elapsed_sec", "cache_hits", "cache_misses"},
        )
        self.assertNotIn("prompt_versions", trimmed)
        self.assertNotIn("artifacts", trimmed)
        self.assertEqual(len(trimmed["warnings"]), 5)

        rendered = trim_result(
            "render",
            {
                "out_dir": "out",
                "warnings": [],
                "drafts": [
                    {
                        "draft_id": 1,
                        "status": "ok",
                        "total_words": 900,
                        "episodes": [{"no": 1, "title": "a", "words": 900}],
                    }
                ],
            },
        )
        self.assertEqual(rendered["drafts"], [{"draft_id": 1, "status": "ok", "total_words": 900, "episodes": 1}])

    # ---------------------------------------------------------------- 5
    async def test_unknown_ids_return_structured_errors(self) -> None:
        async with connect(self.server) as session:
            status = _payload(await session.call_tool("job_status", {"job_id": "nope"}))
            cancel = _payload(await session.call_tool("job_cancel", {"job_id": "nope"}))
            listing = _payload(await session.call_tool("jobs", {"limit": 5}))
        for payload in (status, cancel):
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["error"]["code"], "E_JOB_NOT_FOUND")
        self.assertTrue(listing["ok"])
        self.assertIsInstance(listing["items"], list)

    async def test_read_tools_use_the_example_database(self) -> None:
        async with connect(self.server) as session:
            overview = _payload(await session.call_tool("overview", {"db_path": str(self.db)}))
            queue = _payload(
                await session.call_tool(
                    "review_queue", {"db_path": str(self.db), "issue": "suspicious_kind", "limit": 3}
                )
            )
            missing = _payload(await session.call_tool("overview", {"db_path": str(self.dir / "none.db")}))
        self.assertTrue(overview["ok"], overview)
        self.assertIn("title", overview)
        self.assertTrue(queue["ok"], queue)
        self.assertEqual(len(queue["items"]), 3)
        self.assertFalse(missing["ok"])
        self.assertEqual(missing["error"]["code"], "E_NOT_FOUND")


class SettleTest(unittest.IsolatedAsyncioTestCase):
    """`_settle` 的等待语义单独测，避免把 45s 的等待写进用例。"""

    async def test_settle_returns_at_deadline_with_job_id(self) -> None:
        from storydb.serve import jobs as jobs_module

        async def scenario() -> tuple[str, float]:
            tmp = Path(tempfile.mkdtemp())
            manager = jobs_module.JobManager(tmp, max_workers=1)
            db = tmp / "x.db"
            db.write_text("x")
            job = manager.submit("fake", str(db), {"steps": 200, "sleep": 0.02})
            try:
                started = time.monotonic()
                settled = await manager.settle(job.id, 1)
                return settled.state, time.monotonic() - started
            finally:
                manager.cancel(job.id)
                manager.shutdown()

        state, elapsed = await scenario()
        self.assertEqual(state, "running")
        self.assertLess(elapsed, 1.8)


if __name__ == "__main__":
    unittest.main()
