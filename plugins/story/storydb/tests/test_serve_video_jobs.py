"""视频作业：参数映射、结果裁剪、worker 环境与固定 cwd。"""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from storydb.serve import jobs as jobs_module
from storydb.serve import runners
from storydb.serve.jobs import JobManager
from storydb.types import VideoBuildOptions


class _StubResult:
    def __init__(self, payload: dict[str, Any]) -> None:
        self._payload = payload

    def to_dict(self) -> dict[str, Any]:
        return dict(self._payload)


class VideoRunnerTest(unittest.TestCase):
    def test_build_video_maps_args_and_trims_result(self) -> None:
        captured: dict[str, Any] = {}

        def fake_build(source: Path, db_path: Path | None, *, options: VideoBuildOptions, llm, vlm) -> _StubResult:
            captured.update(source=source, db_path=db_path, options=options)
            return _StubResult(
                {
                    "db_path": "/tmp/a.db",
                    "draft_id": 3,
                    "episode_id": 2,
                    "scenes": 12,
                    "shots": 48,
                    "beats": 40,
                    "entities": 9,
                    "cues": 30,
                    "cue_source": "subtitle",
                    "warnings": [],
                    "usage": {"calls": 7},
                    "elapsed_sec": 12.5,
                    "prompt_versions": {"extract": 1},
                    "artifacts": {"work_dir": "/tmp/work"},
                }
            )

        with mock.patch.object(runners, "build_video_story", side_effect=fake_build):
            payload = runners.run_build_video(
                {
                    "id": "j1",
                    "db_path": "/tmp/a.db",
                    "args": {
                        "source": "/tmp/clip.mp4",
                        "db_path": "/tmp/a.db",
                        "draft_title": "第一集",
                        "episode_no": 2,
                        "skip_ocr": True,
                        "skip_vlm": True,
                        "work_dir": "/tmp/work",
                    },
                }
            )

        self.assertEqual(captured["source"], Path("/tmp/clip.mp4"))
        self.assertEqual(captured["db_path"], Path("/tmp/a.db"))
        options = captured["options"]
        self.assertIsInstance(options, VideoBuildOptions)
        self.assertEqual(options.draft_title, "第一集")
        self.assertEqual(options.episode_no, 2)
        self.assertTrue(options.skip_ocr)
        self.assertTrue(options.skip_vlm)
        self.assertTrue(options.work_dir and str(options.work_dir).endswith("/tmp/work"))

        self.assertEqual(payload["scenes"], 12)
        self.assertEqual(payload["shots"], 48)
        self.assertEqual(payload["cue_source"], "subtitle")
        self.assertNotIn("prompt_versions", payload, "内部字段不该出到协议面")
        self.assertNotIn("artifacts", payload)
        self.assertEqual(payload["usage"]["calls"], 7)

    def test_video_add_episode_keeps_applied_counts(self) -> None:
        def fake_add(source: Path, db_path: Path, draft_id: int, *, options, llm, vlm) -> _StubResult:
            return _StubResult(
                {
                    "db_path": "/tmp/a.db",
                    "draft_id": draft_id,
                    "episode_id": 9,
                    "episode_no": 3,
                    "new_db_path": "/tmp/a.db",
                    "applied": {"T3_2_scene": 12, "T3_4_shot": 48},
                    "conflicts": [],
                    "validation": {"schema": "ok"},
                    "warnings": [],
                    "usage": {"calls": 3},
                    "elapsed_sec": 4.0,
                    "id_maps": {"T3_2_scene": {"1": 2}},
                }
            )

        with mock.patch.object(runners, "video_add_episode", side_effect=fake_add):
            payload = runners.run_video_add_episode(
                {"id": "j2", "db_path": "/tmp/a.db", "args": {"source": "/tmp/ep2.mp4", "db_path": "/tmp/a.db", "draft_id": 1}}
            )

        self.assertEqual(payload["applied"], {"T3_2_scene": 12, "T3_4_shot": 48})
        self.assertEqual(payload["episode_no"], 3)
        self.assertNotIn("id_maps", payload, "逐行 id 映射不进协议面")


class WorkerEnvironmentTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.state = Path(self._tmp.name)
        self.manager = JobManager(self.state, max_workers=1)

    def test_env_extra_is_injected_into_worker(self) -> None:
        job = jobs_module.Job(id="j1", kind="fake", db_path="", args={})
        self.manager._env_extra["j1"] = {"GLM_API_KEY": "k"}
        env = self.manager._worker_env(job)
        self.assertEqual(env["GLM_API_KEY"], "k")
        self.assertEqual(env["STORYDB_STATE_DIR"], str(self.state))
        self.assertIn("src", env["PYTHONPATH"])

    def test_worker_runs_in_state_dir_not_project_dir(self) -> None:
        project = Path(self._tmp.name) / "project"
        project.mkdir()
        job = jobs_module.Job(id="j2", kind="fake", db_path=str(project / "a.db"), args={})
        self.manager._jobs["j2"] = job
        with mock.patch.object(self.manager, "_write_record"), mock.patch.object(self.manager, "_append"), mock.patch.object(
            self.manager, "log_path", return_value=self.state / "j2.log"
        ), mock.patch("subprocess.Popen") as popen:
            proc = mock.Mock()
            proc.pid = 4321
            popen.return_value = proc
            with mock.patch.object(self.manager, "_drain"):
                self.manager._start(job)
        args, kwargs = popen.call_args
        self.assertEqual(kwargs["cwd"], str(self.state))
        self.assertTrue(kwargs["env"]["PYTHONPATH"].endswith(os.sep + "src") or "src" in kwargs["env"]["PYTHONPATH"])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
