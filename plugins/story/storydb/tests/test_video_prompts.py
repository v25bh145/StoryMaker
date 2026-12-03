from __future__ import annotations

import json
from pathlib import Path

from storydb.extract.journal import CallJournal
from storydb.extract.runner import TaskRunner
from storydb.llm import Attachment, FakeLLM
from storydb.prompts import PromptRegistry
from storydb.types import BuildOptions
from storydb.video.semantics import scene_attributes, shot_evidence


def _runner(tmp_path: Path, responses, *, reuse: bool = False) -> TaskRunner:
    options = BuildOptions(work_dir=tmp_path, reuse_cache=reuse)
    journal = CallJournal(tmp_path) if reuse else None
    return TaskRunner(FakeLLM(responses), PromptRegistry(), options, journal=journal)


def test_scene_attributes_batches_and_sets_index(tmp_path: Path) -> None:
    fake = FakeLLM(
        {
            "video.scene_attributes": [
                {"scenes": [{"index": 0, "slugline": "内 屋 夜", "int_ext": "内", "time_of_day": "夜",
                             "location": "屋", "pov": "", "summary": "a"}]},
                {"scenes": [{"slugline": "外 街 日", "int_ext": "外", "time_of_day": "日",
                             "location": "街", "pov": "", "summary": "b"}]},
            ]
        }
    )
    runner = TaskRunner(fake, PromptRegistry(), BuildOptions())
    result = scene_attributes(runner, [{"i": i} for i in range(21)], batch=20)
    assert len(fake.calls) == 2
    assert [item["index"] for item in result] == [0, 20]
    assert fake.calls[0].task == "video.scene_attributes"
    assert fake.calls[0].max_tokens == 4000


def test_shot_evidence_uses_attachment_and_redacts_journal(tmp_path: Path) -> None:
    keyframe = tmp_path / "shot.jpg"
    keyframe.write_bytes(b"\xff\xd8fake-jpeg\xff\xd9")
    fake = FakeLLM(
        {"video.shot_evidence": [
            {"description": "女子站在门口", "shot_size": "中景", "camera_angle": "平",
             "camera_mov": "定", "characters": []},
            {"description": "女子站在门口", "shot_size": "中景", "camera_angle": "平",
             "camera_mov": "定", "characters": []},
        ]}
    )
    runner = TaskRunner(
        fake,
        PromptRegistry(),
        BuildOptions(work_dir=tmp_path / "work", reuse_cache=True),
        journal=CallJournal(tmp_path / "work"),
    )
    evidence = shot_evidence(runner, keyframe, duration_ms=1200, dialogue="你来了")
    assert evidence.description == "女子站在门口"
    message = fake.calls[0].messages[-1]
    assert isinstance(message["content"], list)
    assert message["content"][0]["type"] == "text"
    assert message["content"][1]["type"] == "image_url"
    assert message["content"][1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
    assert fake.calls[0].max_tokens == 2000

    requests = list((tmp_path / "work" / "calls").rglob("request.json"))
    assert requests, "journal should store a request record"
    dump = json.dumps([json.loads(path.read_text()) for path in requests], ensure_ascii=False)
    assert "base64," not in dump
    assert "sha256:" in dump

    # 同一张图第二次命中 journal 缓存；换图才重新调用。
    shot_evidence(runner, keyframe, duration_ms=1200, dialogue="你来了")
    assert len(fake.calls) == 1
    keyframe.write_bytes(b"\xff\xd8different\xff\xd9")
    shot_evidence(runner, keyframe, duration_ms=1200, dialogue="你来了")
    assert len(fake.calls) == 2
