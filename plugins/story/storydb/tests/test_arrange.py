"""arrange：多 draft、全局分集、逐场、报告。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from storydb import ArrangeOptions, FakeLLM, arrange, build_story
from storydb.arrangement.load import EntityInfo, PrototypeSnapshot, SnapshotBeat
from storydb.arrangement.service import _normalize_scene
from storydb.errors import ArrangementValidationError
from storydb.db import open_db
from tests.test_build import SOURCE, responses


class ArrangeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "story.txt"
        self.source.write_text(SOURCE, encoding="utf-8")
        self.db_path = self.root / "story.db"
        build_story(self.source, self.db_path, llm=FakeLLM(responses()))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_arrange_appends_second_draft_and_report(self) -> None:
        report = self.root / "report.json"
        llm = FakeLLM(
            {
                "arrange.plan": [
                    {
                        "draft": {"title": "三集版", "logline": "出发", "form": "script"},
                        "episodes": [
                            {"title": "第一集", "logline": "两人决定出发。", "hook": "出发", "cliffhanger": "路上出现追兵。", "beat_ordinals": [1, 2]},
                            {"title": "第二集", "logline": "两人继续赶路。", "hook": "追兵逼近", "cliffhanger": "抵达城门。", "beat_ordinals": [3]},
                        ],
                    }
                ],
                "arrange.scene": [
                    {
                        "slugline": "内 房间 夜",
                        "int_ext": "内",
                        "time_of_day": "夜",
                        "location": "张三",
                        "pov": "张三",
                        "summary": "两人在房间里决定出发。",
                        "beat_ordinals": [1, 2],
                    },
                    {
                        "slugline": "外 路 晨",
                        "int_ext": "外",
                        "time_of_day": "晨",
                        "summary": "两人上路。",
                        "beat_ordinals": [3],
                    },
                ],
            }
        )
        with patch("storydb.serve.observe.emit_phase") as phases:
            result = arrange(
                self.db_path,
                "改成三集短剧",
                llm=llm,
                options=ArrangeOptions(report_path=report, max_workers=1),
            )
        self.assertEqual([call.kwargs.get("done") for call in phases.call_args_list], [None, None, 1, 2, 3])
        self.assertEqual(result.draft_id, 2)
        self.assertEqual(result.episode_count, 2)
        self.assertEqual(result.scene_count, 2)
        self.assertEqual(result.assigned_beats, 3)
        self.assertEqual(result.dropped_beats, ())
        self.assertTrue(report.exists())
        payload = json.loads(report.read_text(encoding="utf-8"))
        self.assertEqual(payload["draft_id"], 2)
        self.assertNotIn("suggestions", payload)
        self.assertNotIn("continuity_notes", payload)

        with open_db(self.db_path, readonly=True) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T3_5_draft").fetchone()[0], 2)
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM T3_3_scene_beat").fetchone()[0], 6
            )
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T3_3_scene_beat sb JOIN T3_2_scene s ON s.id=sb.scene_id JOIN T3_1_episode e ON e.id=s.episode_id WHERE e.draft_id = 2"
                ).fetchone()[0],
                3,
            )
            rows = db.execute(
                "SELECT s.int_ext, s.time_of_day FROM T3_2_scene s JOIN T3_1_episode e ON e.id=s.episode_id WHERE e.draft_id = 2 ORDER BY s.ordinal"
            ).fetchall()
            self.assertEqual([(row["int_ext"], row["time_of_day"]) for row in rows],
                             [("内", "夜"), ("外", "晨")])


class SceneNormalizeTest(unittest.TestCase):
    def _snapshot(self) -> tuple[PrototypeSnapshot, SnapshotBeat]:
        entity = EntityInfo(id=7, kind="location", name="车站")
        beat = SnapshotBeat(
            id=11,
            ordinal=1,
            title="到站",
            summary="他走出车站。",
            location_id=7,
            pov_id=7,
        )
        return (
            PrototypeSnapshot(
                db_path=Path(":memory:"),
                meta={},
                beats=(beat,),
                entities={7: entity},
            ),
            beat,
        )

    def test_scene_fields_are_taken_from_llm(self) -> None:
        snapshot, beat = self._snapshot()
        scene = _normalize_scene(
            snapshot,
            {1: beat},
            {
                "beat_ordinals": [1],
                "slugline": "内 车站 夜",
                "int_ext": "内",
                "time_of_day": "夜",
                "location": "车站",
                "pov": "车站",
                "summary": "到站",
            },
        )
        self.assertEqual(scene["location_id"], 7)
        self.assertEqual(scene["pov_id"], 7)
        self.assertEqual(scene["slugline"], "内 车站 夜")
        self.assertEqual(scene["int_ext"], "内")
        self.assertEqual(scene["time_of_day"], "夜")

    def test_missing_scene_fields_raise(self) -> None:
        snapshot, beat = self._snapshot()
        with self.assertRaises(ArrangementValidationError):
            _normalize_scene(
                snapshot,
                {1: beat},
                {"beat_ordinals": [1], "summary": "到站", "int_ext": "内", "time_of_day": "夜"},
            )



if __name__ == "__main__":
    unittest.main()
