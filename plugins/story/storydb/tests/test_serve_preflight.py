"""Model configuration comes from each request and stays out of job records."""
import json
from unittest import mock

from starlette.applications import Starlette
from starlette.testclient import TestClient

from storydb.model_api import WORKER_MODELS
from storydb.serve import preflight
from storydb.serve.http import build_routes
from storydb.serve.jobs import JobManager


def submit(tmp_path, kind="build_video", **body):
    jobs = JobManager(tmp_path, max_workers=1)
    routes = build_routes(token="t", state_dir=tmp_path, jobs=jobs)
    sentinel = mock.Mock()
    sentinel.as_dict.return_value = {"id": "job1"}
    with mock.patch.object(jobs, "submit", return_value=sentinel) as recorded:
        with TestClient(Starlette(routes=routes)) as client:
            response = client.post("/api/jobs", json={"kind": kind, "dbPath": str(tmp_path / "a.db"), **body})
    return response, recorded


def test_build_video_ignores_legacy_credentials(monkeypatch, tmp_path):
    key_file = tmp_path / ".config" / "storydb" / "glm.key"
    key_file.parent.mkdir(parents=True)
    key_file.write_text("legacy", encoding="utf-8")
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("GLM_API_KEY", "legacy")
    response, recorded = submit(tmp_path)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "E_VLM_KEY"
    assert response.json()["error"]["details"]["hint"]
    recorded.assert_not_called()


def test_video_preflight_still_requires_ffmpeg(tmp_path):
    with mock.patch.object(preflight, "ffmpeg_path", return_value=None):
        response, recorded = submit(tmp_path, args={"skip_vlm": True})
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "E_FFMPEG_MISSING"
    recorded.assert_not_called()


def test_explicit_config_is_forwarded_outside_job_args(tmp_path):
    models = {"vlm": {"baseUrl": "https://example.test/v1", "apiKey": "fake-secret", "model": "vision"}}
    with mock.patch.object(preflight, "ffmpeg_path", return_value="/fake/ffmpeg"):
        response, recorded = submit(tmp_path, models=models)
    assert response.status_code == 202
    assert "fake-secret" not in response.text
    assert recorded.call_args.args[2] == {}
    assert json.loads(recorded.call_args.kwargs["env_extra"][WORKER_MODELS]) == models


def test_rejects_invalid_model_config_before_submit(tmp_path):
    response, recorded = submit(tmp_path, kind="story_generate", models={"llm": {"baseUrl": "file:///tmp/model"}})
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "E_CONFIG"
    recorded.assert_not_called()
