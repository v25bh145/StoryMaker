"""作业表：SSE 进度、取消、写锁、日志隔离、崩溃恢复、断线续传。"""
from __future__ import annotations

import json
import os
import select
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Iterable

from storydb.serve.app import create_app
from storydb.serve.jobs import JobManager

TOKEN = "test-token"
REPO = Path(__file__).resolve().parents[1]


class _Server:
    def __init__(self, app) -> None:
        import uvicorn

        config = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="critical", access_log=False, lifespan="on")
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    def __enter__(self) -> "_Server":
        self.thread.start()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not self.server.started:
            time.sleep(0.02)
        if not self.server.started:
            raise RuntimeError("uvicorn 没起来")
        self.port = int(self.server.servers[0].sockets[0].getsockname()[1])
        return self

    def __exit__(self, *exc) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=10)

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _request(self, path: str, *, method: str = "GET", payload: dict | None = None, stream: bool = False):
        data = None if payload is None else json.dumps(payload).encode("utf-8")
        request = urllib.request.Request(self.base + path, data=data, method=method)
        request.add_header("Authorization", f"Bearer {TOKEN}")
        if stream:
            request.add_header("Accept", "text/event-stream")
        elif data is not None:
            request.add_header("Content-Type", "application/json")
        return request

    def get(self, path: str) -> tuple[int, Any]:
        try:
            with urllib.request.urlopen(self._request(path), timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode("utf-8"))

    def post(self, path: str) -> tuple[int, Any]:
        try:
            with urllib.request.urlopen(self._request(path, method="POST", payload={}), timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode("utf-8"))

    def submit(self, db_path: str, args: dict | None = None, kind: str = "fake") -> tuple[int, Any]:
        try:
            request = self._request("/api/jobs", method="POST", payload={"kind": kind, "dbPath": db_path, "args": args or {}})
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode("utf-8"))

    def job(self, job_id: str) -> dict:
        _, payload = self.get(f"/api/jobs/{job_id}")
        return payload["job"]

    def wait_state(self, job_id: str, states: Iterable[str], *, timeout: float = 5.0) -> dict:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            job = self.job(job_id)
            if job["state"] in set(states):
                return job
            time.sleep(0.02)
        raise AssertionError(f"作业 {job_id} 没在 {timeout}s 内进入 {states}，当前 {job['state']}")


class _EventClient:
    """按行读 SSE，记 id，供断线续传测试用。"""

    def __init__(self, base: str, job_id: str, *, last_event_id: int | None = None):
        self.base = base
        self.job_id = job_id
        self.last_event_id = last_event_id
        self.response = None

    def __enter__(self) -> "_EventClient":
        request = urllib.request.Request(f"{self.base}/api/events?jobId={self.job_id}")
        request.add_header("Authorization", f"Bearer {TOKEN}")
        request.add_header("Accept", "text/event-stream")
        if self.last_event_id is not None:
            request.add_header("Last-Event-ID", str(self.last_event_id))
        self.response = urllib.request.urlopen(request, timeout=15)
        return self

    def __exit__(self, *exc) -> None:
        if self.response is not None:
            self.response.close()

    def read(self, count: int | None = None, *, until: Callable[[list[dict]], bool] | None = None) -> list[dict]:
        events: list[dict] = []
        current: dict[str, Any] = {}
        while True:
            line = self.response.readline()
            if not line:
                break
            text = line.decode("utf-8").rstrip("\r\n")
            if text.startswith("id: "):
                current["id"] = int(text[4:])
                self.last_event_id = current["id"]
            elif text.startswith("event: "):
                current["event"] = text[7:].strip()
            elif text.startswith("data: "):
                current["data"] = json.loads(text[6:])
            elif text == "":
                if "data" in current:
                    events.append(current)
                    current = {}
                if count is not None and len(events) >= count:
                    break
                if until is not None and until(events):
                    break
            elif text.startswith(":"):
                continue
        return events


class _NoJobClient(_EventClient):
    """不带 jobId 的全局流。"""

    def __init__(self, base: str):
        super().__init__(base, "")
        self.job_id = ""

    def __enter__(self) -> "_NoJobClient":
        request = urllib.request.Request(f"{self.base}/api/events")
        request.add_header("Authorization", f"Bearer {TOKEN}")
        request.add_header("Accept", "text/event-stream")
        self.response = urllib.request.urlopen(request, timeout=15)
        return self


def _read_line(stream, timeout: float) -> str:
    ready, _, _ = select.select([stream], [], [], timeout)
    if not ready:
        raise AssertionError("等待 daemon 输出超时")
    return stream.readline()


class ServeJobsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._state = tempfile.TemporaryDirectory()
        self.addCleanup(self._state.cleanup)
        self.state_dir = Path(self._state.name)
        self._project = tempfile.TemporaryDirectory()
        self.addCleanup(self._project.cleanup)
        self.project = Path(self._project.name)
        self.db = str(self.project / "story.db")

    def _app(self, **kwargs):
        manager = kwargs.pop("manager", None) or JobManager(self.state_dir, max_workers=kwargs.pop("max_workers", 2))
        self.addCleanup(manager.shutdown)
        return create_app(token=TOKEN, state_dir=self.state_dir, jobs=manager, **kwargs)

    # ---------------------------------------------------------------- 1
    def test_fake_job_streams_phase_and_call_events(self) -> None:
        with _Server(self._app()) as server:
            status, payload = server.submit(self.db, {"steps": 3, "sleep": 0.05})
            self.assertEqual(status, 202, payload)
            job_id = payload["job"]["id"]
            with _EventClient(server.base, job_id) as client:
                events = client.read(until=lambda items: items[-1]["data"].get("type") in {"finished", "cancelled", "error"})
            kinds = [item["data"]["type"] for item in events]
            self.assertIn("phase", kinds)
            self.assertIn("call", kinds)
            seqs = [item["id"] for item in events]
            self.assertEqual(seqs, sorted(seqs), "seq 必须单调")
            # 事件先落 jsonl、记录后翻终态：等一小会，别把进程内的时序当契约。
            server.wait_state(job_id, {"succeeded"}, timeout=2.0)

    # ---------------------------------------------------------------- 1b
    def test_progress_callback_reports_state_activity_and_steps(self) -> None:
        updates: list[dict] = []
        manager = JobManager(self.state_dir, on_progress=updates.append)
        with _Server(self._app(manager=manager)) as server:
            _, payload = server.submit(self.db, {"steps": 3})
            job_id = payload["job"]["id"]
            server.wait_state(job_id, {"succeeded"})
        self.assertEqual(updates[0]["state"], "queued")
        self.assertTrue(all(update["jobId"] == job_id for update in updates))
        step = next(update for update in updates if update["progress"].get("done") == 2)
        self.assertEqual(step["state"], "running")
        self.assertEqual(step["activity"], "fake")
        self.assertEqual(step["progress"]["total"], 3)
        self.assertEqual(updates[-1]["state"], "succeeded")
        self.assertEqual(updates[-1]["progress"]["percent"], 100)

    def test_all_jobs_stream_pushes_live_events_without_job_id(self) -> None:
        """UI 只开一条连接：不带 jobId 也要能拿到后提交作业的 started/phase/call。"""
        with _Server(self._app()) as server:
            client = _NoJobClient(server.base)
            with client:
                first = client.read(1, until=lambda items: True)
                self.assertEqual(first[0]["data"]["type"], "snapshot")
                self.assertEqual(first[0]["data"]["jobs"], [])

                _, payload = server.submit(self.db, {"steps": 3, "sleep": 0.05})
                job_id = payload["job"]["id"]
                events = client.read(until=lambda items: items[-1]["data"].get("type") in {"finished", "cancelled", "error"})

            kinds = [item["data"]["type"] for item in events]
            self.assertIn("queued", kinds, "后提交的作业要从 0 开始推，否则 UI 永远停在排队中")
            self.assertIn("started", kinds)
            self.assertIn("phase", kinds)
            self.assertIn("call", kinds)
            self.assertEqual({item["data"]["jobId"] for item in events}, {job_id})
            server.wait_state(job_id, {"succeeded"}, timeout=2.0)

    # ---------------------------------------------------------------- 2
    def test_cancel_stops_worker_within_two_seconds(self) -> None:
        with _Server(self._app()) as server:
            _, payload = server.submit(self.db, {"steps": 200, "sleep": 0.05})
            job_id = payload["job"]["id"]
            running = server.wait_state(job_id, {"running"})
            pid = running["pid"]
            self.assertIsInstance(pid, int)

            status, payload = server.post(f"/api/jobs/{job_id}/cancel")
            self.assertEqual(status, 202, payload)
            job = server.wait_state(job_id, {"cancelled"}, timeout=2.0)
            self.assertIsNone(job["pid"])
            self.assertEqual(subprocess.run(["ps", "-o", "pid=", "-p", str(pid)], capture_output=True, text=True).stdout.strip(), "")

            events = [json.loads(line) for line in (self.state_dir / "jobs" / f"{job_id}.jsonl").read_text().splitlines()]
            self.assertIn(events[-1]["type"], {"cancelled", "finished"})

    # ---------------------------------------------------------------- 3
    def test_second_writer_on_same_db_is_busy(self) -> None:
        manager = JobManager(self.state_dir, max_workers=2)
        self.addCleanup(manager.shutdown)
        app = create_app(token=TOKEN, state_dir=self.state_dir, jobs=manager)
        with _Server(app) as server:
            _, first = server.submit(self.db, {"steps": 100, "sleep": 0.02})
            _, other = server.submit(str(self.project / "other.db"), {"steps": 100, "sleep": 0.02})
            status, payload = server.submit(self.db, {"steps": 1})
            self.assertEqual(status, 409, payload)
            self.assertEqual(payload["error"]["code"], "E_JOB_BUSY")
            self.assertEqual(payload["error"]["details"]["jobId"], first["job"]["id"])
            self.assertEqual(server.job(first["job"]["id"])["state"], "running")
            self.assertEqual(server.job(other["job"]["id"])["state"], "running", "不同库必须能并行")
            server.post(f"/api/jobs/{first['job']['id']}/cancel")
            server.post(f"/api/jobs/{other['job']['id']}/cancel")

    # ---------------------------------------------------------------- 4
    def test_noise_print_does_not_break_protocol(self) -> None:
        with _Server(self._app()) as server:
            _, payload = server.submit(self.db, {"steps": 1, "noise": True})
            job_id = payload["job"]["id"]
            job = server.wait_state(job_id, {"succeeded"})
            self.assertEqual(job["result"], {"steps": 1})
            log = (self.state_dir / "jobs" / f"{job_id}.log").read_text()
            self.assertIn("noise from fake worker", log)

    # ---------------------------------------------------------------- 5
    def test_restart_marks_residual_jobs_interrupted_and_sweeps_tmp(self) -> None:
        state_dir = str(self.state_dir)
        env = os.environ.copy()
        env["PYTHONPATH"] = str(REPO / "src") + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        env["PYTHONUNBUFFERED"] = "1"

        def start() -> tuple[subprocess.Popen, dict]:
            proc = subprocess.Popen(
                [sys.executable, "-m", "storydb.serve", "--state-dir", state_dir],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
            while True:
                info = json.loads(_read_line(proc.stdout, 20))
                if info.get("event") == "ready":
                    break
                assert info.get("event") in {"recovered", "reused"}, info
            info["token"] = json.loads((Path(state_dir) / "serve.json").read_text())["token"]
            return proc, info

        first, info = start()
        try:
            request = urllib.request.Request(
                f"http://127.0.0.1:{info['port']}/api/jobs",
                data=json.dumps({"kind": "fake", "dbPath": self.db, "args": {"steps": 500, "sleep": 0.05}}).encode(),
                method="POST",
            )
            request.add_header("Authorization", f"Bearer {info['token']}")
            request.add_header("Content-Type", "application/json")
            with urllib.request.urlopen(request, timeout=5) as response:
                job_id = json.loads(response.read().decode())["job"]["id"]
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if json.loads((self.state_dir / "jobs" / f"{job_id}.json").read_text())["state"] == "running":
                    break
                time.sleep(0.05)
            leftover = self.project / f".{Path(self.db).name}.left.tmp"
            leftover.write_text("crash residue")
            first.send_signal(signal.SIGKILL)
            first.wait(timeout=5)
        finally:
            if first.poll() is None:  # pragma: no cover
                first.kill()

        second, info2 = start()
        try:
            request = urllib.request.Request(f"http://127.0.0.1:{info2['port']}/api/jobs/{job_id}")
            request.add_header("Authorization", f"Bearer {info2['token']}")
            with urllib.request.urlopen(request, timeout=5) as response:
                job = json.loads(response.read().decode())["job"]
            self.assertEqual(job["state"], "failed")
            self.assertIs(job["interrupted"], True)
            self.assertEqual(job["error"]["code"], "E_INTERRUPTED")
            self.assertFalse(leftover.exists(), "重启时必须扫掉项目目录里的 .tmp")
        finally:
            second.stdin.close()
            second.wait(timeout=10)

    # ---------------------------------------------------------------- 6
    def test_last_event_id_resumes_without_duplicates(self) -> None:
        with _Server(self._app()) as server:
            _, payload = server.submit(self.db, {"steps": 6, "sleep": 0.05})
            job_id = payload["job"]["id"]
            with _EventClient(server.base, job_id) as client:
                first = client.read(3)
                last_id = client.last_event_id
            with _EventClient(server.base, job_id, last_event_id=last_id) as client:
                rest = client.read(until=lambda items: items[-1]["data"].get("type") in {"finished", "cancelled", "error"})
            seqs = [item["id"] for item in first + rest]
            self.assertEqual(seqs, sorted(set(seqs)), "续传不重发")
            self.assertEqual(seqs, list(range(seqs[0], seqs[0] + len(seqs))), "续传不丢中间事件")


if __name__ == "__main__":
    unittest.main()
