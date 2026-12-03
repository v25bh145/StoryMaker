"""arrange 视频模式：T3_4_shot 落库、时长拟合、报告。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from storydb import ArrangeOptions, FakeLLM, arrange, build_story
from storydb.db import open_db
from storydb.errors import ArrangementValidationError
from tests.test_build import SOURCE, responses


def _shot() -> dict:
    return {
        "duration_ms": 4000,
        "shot_size": "特写",
        "camera_pos": "画面中，齐眼，单人，正对",
        "camera_mov": "定",
        "camera_zoom": "全景深",
        "camera_angle": "平",
        "effect": "无",
        "description": "张三的手按在门框上，指节发白；门缝里透进冷光。",
    }


def _plan() -> dict:
    return {
        "draft": {"title": "视频版", "logline": "出发前夜", "form": "script"},
        "episodes": [
            {
                "title": "第一集",
                "logline": "张三发现李四隐瞒了追兵的事。",
                "hook": "张三推开门，看见李四正在烧一封带血的信。",
                "reversal": "张三以为李四在等他，实际李四在销毁通敌证据。",
                "cliffhanger": "门外响起三下敲击，李四把信塞进灶膛。",
                "duration_sec": 120,
                "beat_ordinals": [1, 2, 3],
            }
        ],
    }


class ArrangeVideoTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "story.txt"
        self.source.write_text(SOURCE, encoding="utf-8")
        self.db_path = self.root / "story.db"
        build_story(self.source, self.db_path, llm=FakeLLM(responses()))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_video_arrange_writes_shots_and_fits_scene_duration(self) -> None:
        report = self.root / "report.json"
        llm = FakeLLM(
            {
                "arrange.plan": [_plan()],
                "arrange.scene": [
                    {
                        "slugline": "内 房间 夜",
                        "int_ext": "内",
                        "time_of_day": "夜",
                        "location": "房间",
                        "pov": "张三",
                        "summary": "张三推门，看见李四烧信。",
                        "continuity_notes": ["火还未熄", "张三没有看清信件"],
                        "beat_ordinals": [1],
                    },
                    {
                        "slugline": "内 房间 夜",
                        "int_ext": "内",
                        "time_of_day": "夜",
                        "location": "房间",
                        "pov": "张三",
                        "summary": "李四把带血的信按进火里。",
                        "beat_ordinals": [2],
                    },
                    {
                        "slugline": "内 房间 夜",
                        "int_ext": "内",
                        "time_of_day": "夜",
                        "location": "房间",
                        "pov": "张三",
                        "summary": "敲门声响起，李四藏信。",
                        "beat_ordinals": [3],
                    },
                ],
                "arrange.shot": [
                    {
                        "scenes": [
                            {"scene_ordinal": 1, "shots": [_shot() for _ in range(8)]},
                            {"scene_ordinal": 2, "shots": [_shot() for _ in range(8)]},
                            {"scene_ordinal": 3, "shots": [_shot() for _ in range(8)]},
                        ]
                    }
                ],
            }
        )
        result = arrange(
            self.db_path,
            "改成 1 集竖屏短剧，每集 2 分钟",
            llm=llm,
            options=ArrangeOptions(
                mode="video",
                episode_count=1,
                report_path=report,
            ),
        )
        self.assertEqual(result.draft_id, 2)
        self.assertEqual(result.episode_count, 1)
        self.assertEqual(result.scene_count, 3)
        self.assertEqual(result.shot_count, 24)

        payload = json.loads(report.read_text(encoding="utf-8"))
        self.assertEqual(payload["mode"], "video")
        self.assertEqual(payload["shot_count"], 24)
        self.assertEqual(payload["episodes"][0]["scenes"][0]["continuity_notes"], "火还未熄；张三没有看清信件")
        self.assertEqual(payload["episodes"][0]["reversal"], _plan()["episodes"][0]["reversal"])
        self.assertEqual(payload["episodes"][0]["scenes"][0]["duration_sec"], 40)
        self.assertEqual(len(payload["episodes"][0]["scenes"][0]["shots"]), 8)

        with open_db(self.db_path, readonly=True) as db:
            shots = db.execute(
                "SELECT ordinal, start_ms, end_ms, time_ms, shot_size FROM T3_4_shot ORDER BY start_ms, ordinal"
            ).fetchall()
            self.assertEqual(len(shots), 24)
            self.assertEqual(shots[0]["start_ms"], 0)
            self.assertEqual(shots[-1]["end_ms"], 120_000)
            self.assertEqual([row["time_ms"] for row in shots], [5000] * 24)
            self.assertTrue(all(row["shot_size"] == "特写" for row in shots))
            scenes = db.execute(
                "SELECT s.ordinal, s.duration_sec FROM T3_2_scene s JOIN T3_1_episode e ON e.id=s.episode_id WHERE e.draft_id = 2 ORDER BY s.ordinal"
            ).fetchall()
            self.assertEqual([row["duration_sec"] for row in scenes], [40, 40, 40])
            episode = db.execute(
                "SELECT duration_sec FROM T3_1_episode WHERE draft_id = 2"
            ).fetchone()
            self.assertEqual(episode["duration_sec"], 120)
            draft = db.execute("SELECT duration_sec FROM T3_5_draft WHERE id = 2").fetchone()
            self.assertEqual(draft["duration_sec"], 120)

    def test_video_arrange_rejects_episode_count_mismatch(self) -> None:
        plan = _plan()
        plan["episodes"] = [
            {
                **_plan()["episodes"][0],
                "beat_ordinals": [1, 2],
            },
            {
                "title": "第二集",
                "logline": "第二集",
                "hook": "钩子",
                "reversal": "反转",
                "cliffhanger": "卡点",
                "duration_sec": 120,
                "beat_ordinals": [3],
            },
        ]
        llm = FakeLLM({"arrange.plan": [plan]})
        with self.assertRaises(ArrangementValidationError) as ctx:
            arrange(
                self.db_path,
                "改成 1 集竖屏短剧",
                llm=llm,
                options=ArrangeOptions(
                    mode="video",
                    episode_count=1,
                    max_repair_attempts=0,
                ),
            )
        self.assertIn("集数必须是", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()


def test_single_long_scene_recovers_from_truncation_by_splitting(tmp_path):
    from storydb.api import build_text_prototype
    from storydb.arrangement.load import load_snapshot
    from storydb.arrangement.service import PlanEpisode, _collect_shots
    from storydb.extract.runner import TaskRunner
    from storydb.llm.base import LLMResponse
    from storydb.prompts import PromptRegistry
    source = tmp_path / "story.txt"
    source.write_text(SOURCE, encoding="utf-8")
    path = tmp_path / "story.db"
    build_text_prototype(source, path, llm=FakeLLM(responses()))
    snapshot = load_snapshot(path)
    segments = []

    def shots(request):
        payload = json.loads(request.messages[1]["content"])
        scene = payload["scenes"][0]
        segment = payload.get("scene_segment")
        if not segment:
            return LLMResponse(text='{"scenes":', finish_reason="length")
        segments.append(segment)
        return {"scenes": [{"scene_ordinal": 1, "shots": [_shot()] * scene["min_shots"]}]}

    opts = ArrangeOptions(mode="video", shot_batch_scenes=1)
    runner = TaskRunner(FakeLLM({"arrange.shot": [shots] * 3}), PromptRegistry(), opts)
    episode = PlanEpisode(no=1, title="测试", logline=None, hook=None, cliffhanger=None,
                          duration_sec=35, beat_ordinals=[], reason=None)
    result = _collect_shots(snapshot, episode, [{"duration_sec": 35, "slugline": "外 站台 日"}], "", runner, opts)
    assert [(item["start_sec"], item["end_sec"]) for item in segments] == [(0, 17), (17, 35)]
    assert segments[1]["previous_shot"] == _shot()["description"]
    fitted = result[0]["shots"]
    assert [item["ordinal"] for item in fitted] == list(range(1, 9))
    assert fitted[0]["start_ms"] == 0 and fitted[-1]["end_ms"] == 35_000
    assert fitted[3]["end_ms"] == 17_000
    assert all(left["end_ms"] == right["start_ms"] for left, right in zip(fitted, fitted[1:]))
