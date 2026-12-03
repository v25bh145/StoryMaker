"""`python -m storydb.serve` 的进程行为：ready、复用、优雅退出、父死自退。

这些用例真的起子进程，因为要验收的东西（端口分配、serve.json、stdin EOF、
单实例）都不在进程内可见。
"""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
TOKEN_KEYS = {"pid", "port", "token", "version", "schema", "startedAt"}


def _env() -> dict[str, str]:
    env = os.environ.copy()
    pythonpath = str(REPO / "src")
    env["PYTHONPATH"] = pythonpath + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env["PYTHONUNBUFFERED"] = "1"
    return env


class DaemonProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.state_dir = Path(self._tmp.name)
        self._spawned: list[subprocess.Popen] = []
        self.addCleanup(self._reap)

    def _reap(self) -> None:
        for proc in self._spawned:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    stream and stream.close()
                except Exception:
                    pass

    # ---------------------------------------------------------------- helpers
    def _spawn(self) -> subprocess.Popen:
        proc = subprocess.Popen(
            [sys.executable, "-m", "storydb.serve", "--port", "0", "--state-dir", str(self.state_dir)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=_env(),
            cwd=str(REPO),
        )
        self._spawned.append(proc)
        return proc

    def _wait_state(self, timeout: float = 20.0) -> dict:
        path = self.state_dir / "serve.json"
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if path.exists():
                try:
                    return json.loads(path.read_text(encoding="utf-8"))
                except ValueError:
                    pass
            time.sleep(0.02)
        raise AssertionError(f"serve.json 没出现；stderr={self._drain_stderr()}")

    def _drain_stderr(self) -> str:
        proc = self._spawned[-1]
        try:
            return (proc.stderr.read() or "")[-2000:] if proc.poll() is not None else ""
        except Exception:
            return ""

    def _get(self, port: int, path: str, token: str | None, *, method: str = "GET") -> tuple[int, bytes]:
        request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", method=method)
        if token is not None:
            request.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    # ---------------------------------------------------------------- 用例
    def test_ready_state_health_and_auth(self) -> None:
        self._spawn()
        state = self._wait_state()

        self.assertEqual(set(state), TOKEN_KEYS)
        self.assertEqual((self.state_dir / "serve.json").stat().st_mode & 0o777, 0o600)
        self.assertGreater(state["port"], 0)
        self.assertEqual(state["schema"], 25)

        status, body = self._get(state["port"], "/api/health", state["token"])
        self.assertEqual(status, 200)
        health = json.loads(body)
        for key in ("ok", "storydb", "schema", "python", "ffmpeg", "ffprobe", "features"):
            self.assertIn(key, health)
        self.assertEqual(health["schema"], 25)

        status, _ = self._get(state["port"], "/api/health", None)
        self.assertEqual(status, 403)
        status, _ = self._get(state["port"], "/mcp", None)
        self.assertEqual(status, 403)

    def test_stdin_eof_exits_within_a_second_and_cleans_state(self) -> None:
        proc = self._spawn()
        state = self._wait_state()
        self.assertTrue(_alive(state["pid"]))

        assert proc.stdin is not None
        proc.stdin.close()
        started = time.monotonic()
        proc.wait(timeout=5)
        self.assertLess(time.monotonic() - started, 1.5, "宿主死了之后不该拖到秒级")
        self.assertEqual(proc.returncode, 0)
        self.assertFalse((self.state_dir / "serve.json").exists(), "死进程不该留下 serve.json")
        self.assertFalse((self.state_dir / "serve.lock").exists())

    def test_closed_output_does_not_orphan_daemon_on_stdin_eof(self) -> None:
        proc = self._spawn()
        assert proc.stdout is not None and proc.stdin is not None
        proc.stdout.close()
        state = self._wait_state()
        status, _ = self._get(state["port"], "/api/health", state["token"])
        self.assertEqual(status, 200)

        proc.stdin.close()
        self.assertEqual(proc.wait(timeout=3), 0)
        self.assertFalse((self.state_dir / "serve.json").exists())
        self.assertFalse((self.state_dir / "serve.lock").exists())

    def test_second_process_reuses_the_running_one(self) -> None:
        first = self._spawn()
        state = self._wait_state()

        second = self._spawn()
        assert second.stdout is not None
        line = second.stdout.readline()
        second.wait(timeout=10)
        self.assertEqual(second.returncode, 0, second.stdout.read())
        self.assertIn("reused", line)
        self.assertEqual(json.loads(line)["pid"], state["pid"])
        self.assertIsNone(first.poll(), "第一个进程必须还活着")

    def test_shutdown_endpoint_stops_the_process(self) -> None:
        proc = self._spawn()
        state = self._wait_state()

        status, body = self._get(state["port"], "/api/shutdown", state["token"], method="POST")
        self.assertEqual(status, 202, body)
        proc.wait(timeout=10)
        self.assertEqual(proc.returncode, 0)

    def test_parent_sigkill_makes_daemon_exit(self) -> None:
        """父进程被 SIGKILL → 守护进程的 stdin 断 → 1s 内自退，不留孤儿。"""
        launcher = self.state_dir / "launcher.py"
        pid_file = self.state_dir / "daemon.pid"
        launcher.write_text(
            "import subprocess, sys, time\n"
            "proc = subprocess.Popen(\n"
            "    [sys.executable, '-m', 'storydb.serve', '--port', '0', '--state-dir', sys.argv[1]],\n"
            "    stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=dict(__import__('os').environ),\n"
            ")\n"
            "proc.stdout.readline()\n"
            "pid_file = __import__('pathlib').Path(sys.argv[2])\n"
            "tmp = pid_file.with_suffix('.tmp')\n"
            "tmp.write_text(str(proc.pid))\n"
            "tmp.replace(pid_file)\n"
            "time.sleep(120)\n",
            encoding="utf-8",
        )
        parent = subprocess.Popen([sys.executable, str(launcher), str(self.state_dir), str(pid_file)], env=_env(), cwd=str(REPO))
        self.addCleanup(lambda: parent.poll() is None and parent.kill())
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and not pid_file.exists():
            time.sleep(0.02)
        daemon_pid = int(pid_file.read_text(encoding="utf-8"))
        self.assertTrue(_alive(daemon_pid))

        parent.send_signal(signal.SIGKILL)
        parent.wait(timeout=10)

        started = time.monotonic()
        while time.monotonic() - started < 3.0 and _alive(daemon_pid):
            time.sleep(0.02)
        self.assertFalse(_alive(daemon_pid), "父进程被 SIGKILL 后守护进程必须自己退出")
        self.assertLess(time.monotonic() - started, 2.0)


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


if __name__ == "__main__":
    unittest.main()
