"""video：DP 聚场与 v21 镜头表的约束。"""
from __future__ import annotations

import sqlite3
import sys
import tempfile
import unittest

from storydb.video.segment import Boundary, dp_cut

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[1]))

from tests.helpers import new_db  # noqa: E402


class DpCutTest(unittest.TestCase):
    def test_weak_boundaries_merge_into_one_span(self):
        spans = dp_cut(10, [Boundary(strength=0.05) for _ in range(9)], penalty=0.34)
        self.assertEqual(len(spans), 1)
        self.assertEqual((spans[0].start, spans[0].end), (0, 9))

    def test_strong_boundaries_are_cut(self):
        spans = dp_cut(10, [Boundary(strength=0.9) for _ in range(9)], penalty=0.34)
        self.assertEqual(len(spans), 10)

    def test_mixed_boundaries_cut_only_at_strong_ones(self):
        boundaries = [Boundary(strength=0.1) for _ in range(9)]
        boundaries[4] = Boundary(strength=0.9)
        spans = dp_cut(10, boundaries, penalty=0.34)
        self.assertEqual([(s.start, s.end) for s in spans], [(0, 4), (5, 9)])

    def test_single_unit(self):
        self.assertEqual([(s.start, s.end) for s in dp_cut(1, [])], [(0, 0)])


class ShotSchemaTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db = __import__("pathlib").Path(self._tmp.name) / "t.db"
        self.con = new_db(self.db)

    def tearDown(self) -> None:
        self.con.close()
        self._tmp.cleanup()

    def _scene(self) -> tuple[int, int]:
        self.con.execute("INSERT INTO T3_5_draft (id, title, form) VALUES (1, 'd', 'script')")
        self.con.execute(
            "INSERT INTO T3_1_episode (id, no, draft_id) VALUES (1, 1, 1)"
        )
        self.con.execute(
            "INSERT INTO T3_2_scene (id, episode_id, ordinal) VALUES (1, 1, 1)"
        )
        return 1, 1

    def test_shot_duration_rolls_up_to_scene(self):
        scene_id, _ = self._scene()
        self.con.execute(
            "INSERT INTO T3_4_shot (scene_id, ordinal, start_ms, end_ms, time_ms)"
            " VALUES (?, 1, 0, 1500, 1500)",
            (scene_id,),
        )
        self.con.execute(
            "INSERT INTO T3_4_shot (scene_id, ordinal, start_ms, end_ms, time_ms)"
            " VALUES (?, 2, 1500, 4000, 2500)",
            (scene_id,),
        )
        duration = self.con.execute(
            "SELECT duration_sec FROM T3_2_scene WHERE id = ?", (scene_id,)
        ).fetchone()[0]
        self.assertEqual(duration, 4)

    def test_scene_beat_can_span_scenes(self):
        scene_id, draft_id = self._scene()
        self.con.execute(
            "INSERT INTO T3_2_scene (id, episode_id, ordinal) VALUES (2, 1, 2)"
        )
        self.con.execute("INSERT INTO T1_1_timeline (id, name) VALUES (1, 't')")
        self.con.execute(
            "INSERT INTO T2_1_beat (id, timeline_id, ordinal, title) VALUES (1, 1, 1, 'b1')"
        )
        self.con.execute(
            "INSERT INTO T3_3_scene_beat (scene_id, beat_id) VALUES (1, 1)"
        )
        self.con.execute(
            "INSERT INTO T3_3_scene_beat (scene_id, beat_id) VALUES (2, 1)"
        )
        self.assertEqual(
            self.con.execute("SELECT COUNT(*) FROM T3_3_scene_beat").fetchone()[0], 2
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.con.execute(
                "INSERT INTO T3_3_scene_beat (scene_id, beat_id) VALUES (1, 1)"
            )


class PrototypeBuildTest(unittest.TestCase):
    def test_graph_becomes_prototype_and_scene_plans(self):
        from storydb.extract.model import Entity
        from storydb.video.models import BeatSpan, SceneSpan
        from storydb.video.prototype import build_prototype, build_scene_plans

        graph = {
            "entities": [
                {
                    "key": "p0:e1",
                    "kind": "character",
                    "name": "小舟",
                    "description": "被卖掉的女儿",
                    "importance": 5,
                    "profile": {"want": "活命", "unknown": "drop"},
                    "aliases": [
                        {"alias": "闺女", "type": "kinship", "from": "小舟爹"},
                        {"alias": "自称闺女", "type": "kinship", "from": "小舟"},
                    ],
                },
                {
                    "key": "p0:e3",
                    "kind": "character",
                    "name": "小舟爹",
                    "description": "卖女的父亲",
                    "importance": 3,
                },
                {
                    "key": "p0:e2",
                    "kind": "location",
                    "name": "磨坊",
                    "description": "关人的磨坊",
                    "importance": 4,
                    "profile": {"kind": "作坊", "geography": "村口"},
                },
            ],
            "relations": [
                {"key": "r1", "from": "小舟爹", "to": "小舟", "kind": "亲属", "strength": 5, "description": "卖女"},
            ],
            "beat_entities": [
                {"beat": "b0", "entity": "p0:e1", "role": "actor", "appearance": "红衣", "emotion": "惊恐"},
                {"beat": "b0", "entity": "p0:e2", "role": "location", "appearance": "木墙"},
            ],
        }
        beats = [
            BeatSpan(0, 0, 0, "磨坊揭沙", "内 磨坊 夜", "内", "夜", "磨坊", "揭发掺沙", "小舟", None, {}),
            BeatSpan(1, 1, 1, "重生", "外 旧屋 夜", "外", "夜", "旧屋", "重生归来", "小舟", None, {}),
        ]
        scenes = [
            SceneSpan(0, 0, 0, "内 磨坊 夜", "内", "夜", "磨坊", "揭沙", "小舟", None, {}),
            SceneSpan(1, 1, 1, "外 旧屋 夜", "外", "夜", "旧屋", "重生", "小舟", None, {}),
        ]
        prototype = build_prototype(graph, beats, scenes, title="测试", batch_count=1)
        by_name = {entity.name: entity for entity in prototype.entities}
        self.assertEqual(by_name["小舟"].importance, 5)
        self.assertNotIn("unknown", by_name["小舟"].profile)
        self.assertEqual(by_name["磨坊"].kind, "location")
        self.assertEqual(len(prototype.aliases), 1)
        self.assertEqual(prototype.aliases[0].alias_type, "kinship")
        self.assertEqual(prototype.relations[0].from_key, by_name["小舟爹"].key)
        self.assertEqual([beat.key for beat in prototype.beats], ["b0", "b1"])
        plans = build_scene_plans(prototype, beats, scenes)
        self.assertEqual([plan.beat_key for plan in plans], ["b0", "b1"])
        self.assertEqual(plans[0].story_time_text, "夜")

    def test_state_change_keys_are_rendered_as_names(self):
        from storydb.extract.model import Beat, Entity, Meta, Prototype
        from storydb.extract.pipeline_v2 import ExtractionPipeline

        prototype = Prototype(
            meta=Meta(title="t", kind="script"),
            entities=[Entity(key="p0:e1", kind="character", name="小舟"), Entity(key="p0:e2", kind="location", name="磨坊")],
            beats=[Beat(key="b0", ordinal=1, title="b", summary="s")],
        )
        pipeline = object.__new__(ExtractionPipeline)
        pipeline.prototype = prototype
        pipeline._apply_causality(
            {"state_changes": [{"entity": "p0:e1", "beat": "b0", "field": "location", "old": "p0:e2", "new": "p0:e2", "cause": "x"}]}
        )
        change = prototype.state_changes[0]
        self.assertEqual(change.from_value, "磨坊")
        self.assertEqual(change.to_value, "磨坊")


class FinalizeVideoSchemaTest(unittest.TestCase):
    def test_scene_beat_survives_and_views_present(self):
        from storydb.db.database import create_db

        with tempfile.TemporaryDirectory() as tmp:
            path = __import__("pathlib").Path(tmp) / "v.db"
            db = create_db(path)
            try:
                names = {
                    row[0]
                    for row in db.connection.execute("SELECT name FROM sqlite_master WHERE type IN ('table','view')")
                }
                self.assertIn("T3_3_scene_beat", names)
                self.assertNotIn("T3_3_shot_beat", names)
                self.assertIn("v_review_queue", names)
                self.assertNotIn("v_scene_cast", names)
            finally:
                db.close()


def test_video_publish_keeps_previous_database_when_shot_write_fails(tmp_path, monkeypatch):
    import pytest

    from storydb.db import open_db
    from storydb.errors import PersistenceError
    from storydb.extract.model import Alias, Entity
    from storydb.types import VideoBuildOptions
    from storydb.video import pipeline
    from storydb.video.models import BeatSpan, SceneSpan, Shot, ShotEvidence

    path = tmp_path / "story.db"
    scenes = [SceneSpan(0, 0, 0, summary="等车")]
    beats = [BeatSpan(0, 0, 0, title="等车", summary="等车")]
    shots = [Shot(0, 0, 1000)]
    evidence = {0: ShotEvidence(description="站台")}
    options = VideoBuildOptions(overwrite=True)
    prototype, source, _ = pipeline._fallback_prototype({}, beats, scenes, "测试", options)
    prototype.entities.append(Entity(key="a", kind="character", name="主角"))
    prototype.aliases.append(Alias(key="bad", entity_key="a", alias="自己", alias_type="other", from_key="a"))
    args = (path, tmp_path / "source.mp4", shots, evidence, scenes, beats, prototype, source, options)
    result = pipeline._write_stage(*args)
    assert result["shots"] == 1
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT count(*) FROM T1_3_alias").fetchone()[0] == 0

    def fail_after_shot_insert(connection, **kwargs):
        assert connection.execute("SELECT count(*) FROM T3_4_shot").fetchone()[0] == 1
        raise sqlite3.IntegrityError("scene beat write failed")

    monkeypatch.setattr(pipeline, "write_scene_beats", fail_after_shot_insert)
    evidence[0] = ShotEvidence(description="改过的镜头")
    with pytest.raises(PersistenceError, match="scene beat write failed"):
        pipeline._write_stage(*args)
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT description FROM T3_4_shot").fetchone()[0] == "站台"
    assert not list(tmp_path.glob(".story.db.*"))


def test_single_shot_runs_scene_attribute_path(tmp_path):
    from storydb.types import VideoBuildOptions
    from storydb.video.models import Shot, ShotEvidence
    from storydb.video.pipeline import _scene_stage

    shots = [Shot(index=0, start_ms=0, end_ms=1000)]
    scenes = _scene_stage(shots, {0: ShotEvidence(description="窗外下雨")}, [], None, VideoBuildOptions(), work=tmp_path)
    assert [(scene.shot_start, scene.shot_end, scene.summary) for scene in scenes] == [(0, 0, "窗外下雨")]


def test_vision_stops_on_persistent_rate_limit_and_keeps_cached_evidence(tmp_path):
    import json
    from dataclasses import asdict
    from unittest.mock import patch

    import pytest

    from storydb.types import VideoBuildOptions
    from storydb.video.models import Shot, ShotEvidence
    from storydb.video.pipeline import _vision_stage
    from storydb.video.vlm import VLMRateLimitError

    class BusyVision:
        model = "vision-test"
        calls = []

        def shot_evidence(self, keyframe, **kwargs):
            self.calls.append(keyframe)
            raise VLMRateLimitError("429", details={"status": 429, "retry_after": 3, "provider_code": "1305"})

    cache = tmp_path / "shot-evidence"
    cache.mkdir()
    path = cache / "shot-0001.json"
    cached = ShotEvidence(description="有人经过站台", location_name="站台", raw={"location": {"time_of_day": "夜"}})
    path.write_text(json.dumps(asdict(cached)), encoding="utf-8")
    shots = [Shot(index, index * 1000, (index + 1) * 1000, str(index)) for index in range(61)]
    client = BusyVision()
    with patch("storydb.video.pipeline.time.sleep") as wait:
        with pytest.raises(VLMRateLimitError) as caught:
            _vision_stage(tmp_path, shots, [], VideoBuildOptions(max_workers=8), client=client)
    assert client.calls == ["1"] * 4
    assert [call.args[0] for call in wait.call_args_list] == [3, 4, 8]
    assert caught.value.details["cached_shots"] == 1
    assert caught.value.details["total_shots"] == 61
    assert len(list(cache.glob("*.json"))) == 1

    class RecoveredVision:
        def shot_evidence(self, keyframe, **kwargs):
            return ShotEvidence(description=f"镜头 {keyframe}")

    result = _vision_stage(tmp_path, shots[:2], [], VideoBuildOptions(), client=RecoveredVision())
    assert result[0] == cached
    assert result[1].description == "镜头 1"


def test_vision_throttles_after_a_rate_limited_batch(tmp_path):
    from collections import Counter
    from unittest.mock import patch

    from storydb.types import VideoBuildOptions
    from storydb.video.models import Shot, ShotEvidence
    from storydb.video.pipeline import _vision_stage
    from storydb.video.vlm import VLMRateLimitError

    class LimitedVision:
        calls = Counter()

        def shot_evidence(self, keyframe, **kwargs):
            self.calls[keyframe] += 1
            if keyframe == "2" and self.calls[keyframe] == 1:
                raise VLMRateLimitError("429", details={"status": 429})
            return ShotEvidence(description=keyframe)

    shots = [Shot(index, index * 1000, (index + 1) * 1000, str(index)) for index in range(8)]
    client = LimitedVision()
    with patch("storydb.video.pipeline.time.sleep") as wait:
        result = _vision_stage(tmp_path, shots, [], VideoBuildOptions(max_workers=4), client=client)
    assert {key: value.description for key, value in result.items()} == {index: str(index) for index in range(8)}
    assert client.calls == {str(index): 1 + (index == 2) for index in range(8)}
    wait.assert_called_once_with(2)


def test_scene_merge_splits_truncated_batches_and_preserves_global_indexes():
    import json

    from storydb.extract.runner import TaskRunner
    from storydb.llm import FakeLLM
    from storydb.llm.base import LLMResponse
    from storydb.prompts import PromptRegistry
    from storydb.types import VideoBuildOptions
    from storydb.video.segment import llm_merge

    seen = []

    def response(req):
        ids = [item["index"] for item in json.loads(req.messages[1]["content"])["items"]]
        seen.append(ids)
        if len(ids) == 4:
            return LLMResponse(text='{"merges":', finish_reason="length")
        return {"merges": [ids]}

    runner = TaskRunner(FakeLLM({"video.scene_merge": [response] * 3}), PromptRegistry(), VideoBuildOptions())
    assert llm_merge(runner, ["同一地点"] * 4, kind="scene", label="场") == [(0, 1), (2, 3)]
    assert seen == [[0, 1, 2, 3], [0, 1], [2, 3]]


def test_sparse_vision_preserves_timed_scenes_beats_and_dialogue(tmp_path):
    from storydb.types import VideoBuildOptions
    from storydb.video.models import Cue, Shot, ShotEvidence
    from storydb.video.pipeline import _beat_stage, _scene_stage

    shots = [Shot(index, index * 1000, (index + 1) * 1000) for index in range(72)]
    evidences = {shot.index: ShotEvidence() for shot in shots}
    cues = [Cue(200, 900, "站台还有人", speaker="甲")]
    options = VideoBuildOptions(skip_vlm=True, use_llm=False)
    scenes = _scene_stage(shots, evidences, cues, None, options, work=tmp_path)
    beats = _beat_stage(scenes, shots, evidences, None, options, work=tmp_path, cues=cues)
    assert [(scene.shot_start, scene.shot_end) for scene in scenes] == [(0, 29), (30, 59), (60, 71)]
    assert scenes[0].summary == "站台还有人"
    assert len(beats) >= 2
    assert beats[-1].scene_end == len(scenes) - 1
