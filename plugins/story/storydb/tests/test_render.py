"""render：逐集正文、文件、滚动前情、回写字数。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from storydb import ArrangeOptions, FakeLLM, RenderOptions, arrange, build_story, render
from storydb.db import open_db
from storydb.errors import RenderError
from storydb.render.text import count_units
from tests.test_build import SOURCE, responses


def _arrange_llm() -> FakeLLM:
    return FakeLLM(
        {
            "arrange.plan": [
                {
                    "draft": {"title": "两集版", "logline": "出发", "form": "script"},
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


class RenderTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "story.txt"
        self.source.write_text(SOURCE, encoding="utf-8")
        self.db_path = self.root / "story.db"
        build_story(self.source, self.db_path, llm=FakeLLM(responses()))
        arrange(self.db_path, "改成两集短剧", llm=_arrange_llm(), options=ArrangeOptions(max_workers=1))
        with open_db(self.db_path, readonly=True) as db:
            self.scenes = [
                dict(row)
                for row in db.execute(
                    "SELECT s.id, s.episode_id, s.ordinal FROM T3_2_scene s JOIN T3_1_episode e ON e.id=s.episode_id "
                    "WHERE e.draft_id=2 ORDER BY s.episode_id, s.ordinal"
                )
            ]

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_render_two_episodes_and_continuity(self) -> None:
        first = [row["id"] for row in self.scenes if row["episode_id"] == 2]
        second = [row["id"] for row in self.scenes if row["episode_id"] == 3]
        self.assertEqual(len(first), 1)
        self.assertEqual(len(second), 1)
        summary1 = "张三和李四在房间里商量后决定立刻出发，带着对前路的担心。"
        summary2 = "两人走出房间上路，晨光里开始面对未知的旅途和危险。"
        llm = FakeLLM(
            {
                "render.episode": [
                    {
                        "scenes": [{"scene_id": first[0], "text": "内 房间 夜\n张三推门进来。"}],
                        "episode_summary": summary1,
                    },
                    {
                        "scenes": [{"scene_id": second[0], "text": "外 路 晨\n两人走上大路。"}],
                        "episode_summary": summary2,
                    },
                ]
            }
        )
        with patch("storydb.serve.observe.emit_phase") as phases:
            result = render(
                self.db_path,
                [2],
                "写成两集短剧，保留悬念",
                self.root / "out",
                llm=llm,
                options=RenderOptions(seam_check=False),
            )
        self.assertEqual([call.kwargs.get("done") for call in phases.call_args_list], [None, 1, 2])
        self.assertEqual(len(result.drafts), 1)
        draft = result.drafts[0]
        self.assertEqual(draft.draft_id, 2)
        self.assertEqual(draft.status, "ok")
        self.assertEqual(len(draft.episodes), 2)
        self.assertEqual(draft.total_words, sum(ep.words for ep in draft.episodes))

        out = self.root / "out" / "draft-0002"
        self.assertTrue((out / "ep-01.md").exists())
        self.assertTrue((out / "ep-02.md").exists())
        text1 = (out / "ep-01.md").read_text(encoding="utf-8")
        text2 = (out / "ep-02.md").read_text(encoding="utf-8")
        self.assertIn("张三推门进来", text1)
        self.assertIn("两人走上大路", text2)
        self.assertNotIn("两人走上大路", text1)

        manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["status"], "ok")
        self.assertEqual(manifest["draft_id"], 2)
        self.assertEqual(len(manifest["episodes"]), 2)
        self.assertEqual(manifest["usage"]["calls"], 2)

        requests = llm.requests_for("render.episode")
        self.assertEqual(len(requests), 2)
        second_payload = json.loads(requests[1].messages[-1]["content"])
        self.assertIn(summary1, second_payload["story_so_far"])
        self.assertIn("张三推门进来", second_payload["previous_tail"])

        with open_db(self.db_path, readonly=True) as db:
            rows = {
                int(row["id"]): int(row["word_count"])
                for row in db.execute("SELECT s.id, s.word_count FROM T3_2_scene s JOIN T3_1_episode e ON e.id=s.episode_id WHERE e.draft_id=2")
            }
            self.assertEqual(rows[first[0]], count_units("内 房间 夜\n张三推门进来。"))
            self.assertEqual(rows[second[0]], count_units("外 路 晨\n两人走上大路。"))
            episode_words = db.execute(
                "SELECT SUM(word_count) FROM T3_1_episode WHERE draft_id=2"
            ).fetchone()[0]
            draft_words = db.execute(
                "SELECT word_count FROM T3_5_draft WHERE id=2"
            ).fetchone()[0]
            self.assertEqual(episode_words, draft.total_words)
            self.assertEqual(draft_words, draft.total_words)

    def test_seam_check_rewrites_duplicate_opening(self) -> None:
        first = [row["id"] for row in self.scenes if row["episode_id"] == 2]
        second = [row["id"] for row in self.scenes if row["episode_id"] == 3]
        rewritten = "外 路 晨\n两人已经上路，风从背后吹来。"
        llm = FakeLLM(
            {
                "render.episode": [
                    {
                        "scenes": [{"scene_id": first[0], "text": "内 房间 夜\n张三推门进来。"}],
                        "episode_summary": "张三和李四在房间里商量后决定立刻出发，带着对前路的担心。",
                    },
                    {
                        "scenes": [{"scene_id": second[0], "text": "外 路 晨\n两人走上大路。"}],
                        "episode_summary": "两人走出房间上路，晨光里开始面对未知的旅途和危险。",
                    },
                ],
                "render.seam": [
                    {
                        "duplicate": True,
                        "rewritten_text": rewritten,
                        "reason": "开头重复了上一集结尾的门口环境",
                    }
                ],
            }
        )
        result = render(
            self.db_path,
            [2],
            "写成两集短剧",
            self.root / "out",
            llm=llm,
        )
        self.assertEqual(result.drafts[0].total_words, sum(
            ep.words for ep in result.drafts[0].episodes
        ))
        out = self.root / "out" / "draft-0002"
        text2 = (out / "ep-02.md").read_text(encoding="utf-8")
        self.assertIn("两人已经上路", text2)
        self.assertNotIn("两人走上大路", text2)
        manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["seam_checks"][0]["status"], "rewritten")
        with open_db(self.db_path, readonly=True) as db:
            word = db.execute(
                "SELECT word_count FROM T3_2_scene WHERE id=?", (second[0],)
            ).fetchone()[0]
        self.assertEqual(word, count_units(rewritten))
        self.assertEqual(len(llm.requests_for("render.seam")), 1)


    def test_render_rejects_missing_scene(self) -> None:
        scene_id = self.scenes[0]["id"]
        llm = FakeLLM(
            {
                "render.episode": [
                    {
                        "scenes": [{"scene_id": scene_id + 999, "text": "错误场景"}],
                        "episode_summary": "这一集本来应该覆盖房间里的两个人，但输出用了错误的场景编号。",
                    }
                ]
            }
        )
        with self.assertRaises(RenderError):
            render(
                self.db_path,
                [2],
                "短剧",
                self.root / "bad",
                llm=llm,
                options=RenderOptions(fail_fast=True, max_repair_attempts=0),
            )

    def test_existing_dir_requires_overwrite(self) -> None:
        out = self.root / "out"
        (out / "draft-0002").mkdir(parents=True)
        with self.assertRaises(RenderError):
            render(self.db_path, [2], "短剧", out, llm=FakeLLM({}))


if __name__ == "__main__":
    unittest.main()
