"""serve 的状态文件与单实例锁。"""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from storydb.serve import state as state_module
from storydb.serve.state import ServeState


class StateFileTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.state_dir = Path(self._tmp.name)

    def _state(self, **overrides) -> ServeState:
        base = dict(pid=os.getpid(), port=12345, token="t0ken", version="0.3.0", schema=23, started_at="2026-01-01T00:00:00+00:00")
        base.update(overrides)
        return ServeState(**base)

    def test_write_then_read_roundtrip_and_mode_is_0600(self) -> None:
        path = state_module.write_state(self.state_dir, self._state())
        self.assertEqual(path.name, "serve.json")
        self.assertEqual(path.stat().st_mode & 0o777, 0o600, "token 等同本机权限，文件必须只有本人可读")
        self.assertEqual(state_module.read_state(self.state_dir), self._state())

    def test_read_missing_or_corrupt_returns_none(self) -> None:
        self.assertIsNone(state_module.read_state(self.state_dir))
        (self.state_dir / "serve.json").write_text("{not json", encoding="utf-8")
        self.assertIsNone(state_module.read_state(self.state_dir))
        (self.state_dir / "serve.json").write_text('{"pid": 1}', encoding="utf-8")
        self.assertIsNone(state_module.read_state(self.state_dir))

    def test_remove_state_clears_lock_too(self) -> None:
        state_module.write_state(self.state_dir, self._state())
        state_module.acquire_lock(self.state_dir)
        state_module.remove_state(self.state_dir)
        self.assertFalse((self.state_dir / "serve.json").exists())
        self.assertFalse((self.state_dir / "serve.lock").exists())

    def test_lock_blocks_live_owner_and_takes_over_dead_one(self) -> None:
        state_module.acquire_lock(self.state_dir, pid=os.getpid())
        with self.assertRaises(state_module.AlreadyRunning):
            state_module.acquire_lock(self.state_dir, pid=os.getpid() + 1)

        state_module.remove_state(self.state_dir)
        (self.state_dir / "serve.lock").write_text("0", encoding="utf-8")
        state_module.acquire_lock(self.state_dir)  # pid 0 = 已死，接管
        self.assertEqual((self.state_dir / "serve.lock").read_text(encoding="utf-8"), str(os.getpid()))

    def test_probe_reports_none_for_dead_port(self) -> None:
        self.assertIsNone(state_module.probe(1, "t0ken"))  # 1 号端口没人监听
        self.assertFalse(state_module.pid_alive(0))
        self.assertTrue(state_module.pid_alive(os.getpid()))


if __name__ == "__main__":
    unittest.main()
