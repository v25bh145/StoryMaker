"""render 单集：只写指定集、追加分镜表、manifest 合并。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from storydb import ArrangeOptions, FakeLLM, RenderOptions, arrange, build_story, render
from storydb.db import open_db
from tests.test_build import SOURCE, responses


def _shot() -> dict:
    return {
        "duration_ms": 5000,
        "shot_size": "特写",
        "camera_pos": "画面中，齐眼，单人，正对",
        "camera_mov": "定",
        "camera_zoom": "全景深",
        "camera_angle": "平",
        "effect": "无",
        "description": "张三的手按在门框上，指节发白。",
    }


def _arrange_llm() -> FakeLLM:
    plan = {
        "draft": {"title": "单集渲染", "logline": "出发", "form": "script"},
        "episodes": [
            {
                "title": "第一集",
                "logline": "两人决定出发。",
                "hook": "张三推门，看见李四在烧信。",
                "reversal": "张三以为李四在等他，实际李四在销毁证据。",
                "cliffhanger": "门外响起三下敲击。",
                "duration_sec": 120,
                "beat_ordinals": [1, 2],
            },
            {
                "title": "第二集",
                "logline": "两人上路。",
                "hook": "追兵逼近。",
                "reversal": "追兵其实是李四的人。",
                "cliffhanger": "城门在望，李四拔出刀。",
                "duration_sec": 120,
                "beat_ordinals": [3],
            },
        ],
    }
    scenes = [
        {
            "slugline": "内 房间 夜",
            "int_ext": "内",
            "time_of_day": "夜",
            "location": "房间",
            "pov": "张三",
            "summary": "张三推门，看见李四烧信。",
            "beat_ordinals": [1],
        },
        {
            "slugline": "内 房间 夜",
            "int_ext": "内",
            "time_of_day": "夜",
            "location": "房间",
            "pov": "张三",
            "summary": "李四把信藏进袖口。",
            "beat_ordinals": [2],
        },
        {
            "slugline": "外 路 晨",
            "int_ext": "外",
            "time_of_day": "晨",
            "location": "房间",
            "pov": "张三",
            "summary": "两人上路。",
            "beat_ordinals": [3],
        },
    ]
    shots = [
        {
            "scenes": [
                {"scene_ordinal": 1, "shots": [_shot() for _ in range(12)]},
                {"scene_ordinal": 2, "shots": [_shot() for _ in range(12)]},
            ]
        },
        {"scenes": [{"scene_ordinal": 1, "shots": [_shot() for _ in range(24)]}]},
    ]
    def scene_for_request(request):
        payload = json.loads(request.messages[1]["content"])
        return scenes[payload["remaining_beats"][0]["ordinal"] - 1]

    def shots_for_request(request):
        payload = json.loads(request.messages[1]["content"])
        return shots[payload["episode"]["no"] - 1]

    return FakeLLM(
        {
            "arrange.plan": [plan],
            "arrange.scene": [scene_for_request] * len(scenes),
            "arrange.shot": [shots_for_request] * len(shots),
        }
    )


class RenderSingleTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "story.txt"
        self.source.write_text(SOURCE, encoding="utf-8")
        self.db_path = self.root / "story.db"
        build_story(self.source, self.db_path, llm=FakeLLM(responses()))
        arrange(
            self.db_path,
            "改成两集竖屏短剧",
            llm=_arrange_llm(),
            options=ArrangeOptions(mode="video", episode_count=2),
        )
        with open_db(self.db_path, readonly=True) as db:
            self.scenes = {
                int(row["no"]): [
                    {
                        **dict(s),
                        "shots": [
                            dict(shot) for shot in db.execute(
                                "SELECT ordinal FROM T3_4_shot WHERE scene_id = ? ORDER BY ordinal",
                                (s["id"],),
                            )
                        ],
                    }
                    for s in db.execute(
                        "SELECT s.id, s.ordinal FROM T3_2_scene s "
                        "JOIN T3_1_episode e ON e.id = s.episode_id "
                        "WHERE e.draft_id = 2 AND e.no = ? ORDER BY s.ordinal",
                        (row["no"],),
                    )
                ]
                for row in db.execute("SELECT no FROM T3_1_episode WHERE draft_id = 2")
            }

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _render_one(self, no: int, text: str, summary: str) -> FakeLLM:
        scenes = []
        for scene in self.scenes[no]:
            body = "\n".join(
                f"[{scene['ordinal']}-{shot['ordinal']}]\n{text}"
                for shot in scene["shots"]
            )
            scenes.append({"scene_id": scene["id"], "text": body})
        llm = FakeLLM(
            {
                "render.episode": [
                    {
                        "scenes": scenes,
                        "episode_summary": summary,
                    }
                ]
            }
        )
        render(
            self.db_path,
            [2],
            "写第 %d 集短剧" % no,
            self.root / "out",
            llm=llm,
            options=RenderOptions(episode_nos=(no,), seam_check=False),
        )
        return llm

    def test_single_episode_storyboard_and_manifest_merge(self) -> None:
        llm = self._render_one(2, "外 路 晨\n两人走上大路。", "两人走出房间上路，晨光里开始面对未知的旅途和危险。")
        out = self.root / "out" / "draft-0002"
        self.assertFalse((out / "ep-01.md").exists())
        text = (out / "ep-02.md").read_text(encoding="utf-8")
        self.assertIn("# 第2集 第二集", text)
        self.assertIn("## 分镜表", text)
        self.assertIn("| 1 | 1 | 5.0s | 特写 |", text)
        self.assertIn("[1-1]", text)
        self.assertIn("[1-24]", text)
        self.assertEqual(sum(1 for line in text.splitlines() if line.startswith("| 1 |")), 24)

        manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
        self.assertFalse(manifest["complete"])
        self.assertEqual(manifest["requested_episodes"], [2])
        self.assertEqual([item["no"] for item in manifest["episodes"]], [2])
        self.assertIn("两人走出房间", manifest["episodes"][0]["summary"])
        payload = json.loads(llm.requests_for("render.episode")[0].messages[-1]["content"])
        self.assertIn("第1集", payload["story_so_far"])
        self.assertEqual(payload["episode"]["duration_sec"], 120)
        self.assertEqual(payload["episode"]["reversal"], "追兵其实是李四的人。")
        first_scene = payload["episode"]["scenes"][0]
        self.assertEqual(first_scene["shots"][0]["label"], "1-1")
        self.assertIn("beat_entities", first_scene)

        self._render_one(1, "内 房间 夜\n张三推门进来。", "张三在房间里见到李四，两人决定立刻出发。")
        self.assertTrue((out / "ep-01.md").exists())
        manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
        self.assertTrue(manifest["complete"])
        self.assertEqual(manifest["requested_episodes"], [1])
        self.assertEqual(sorted(item["no"] for item in manifest["episodes"]), [1, 2])
        self.assertEqual(
            manifest["total_words"],
            sum(int(item["words"]) for item in manifest["episodes"]),
        )


    def test_missing_shot_labels_fails(self) -> None:
        scenes = [
            {"scene_id": scene["id"], "text": "张三推门进来，李四抬头。"}
            for scene in self.scenes[1]
        ]
        llm = FakeLLM(
            {
                "render.episode": [
                    {
                        "scenes": scenes,
                        "episode_summary": "张三在房间里见到李四，两人决定立刻出发，去城外找证据。",
                    }
                ]
            }
        )
        result = render(
            self.db_path,
            [2],
            "写第 1 集短剧",
            self.root / "out",
            llm=llm,
            options=RenderOptions(
                episode_nos=(1,),
                seam_check=False,
                max_repair_attempts=0,
            ),
        )
        self.assertEqual(result.drafts[0].status, "failed")
        self.assertIn("镜头标号", result.drafts[0].error or "")


if __name__ == "__main__":
    unittest.main()
