"""build_story / build_prototype 的 v20 离线垂直切片。"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from storydb import BuildOptions, FakeLLM, build_prototype, build_story
from storydb.db import open_db

SOURCE = """第一章 开始

张三走进房间。李四在等他。两人决定出发。
"""


def responses() -> dict[str, list[dict]]:
    parse = {
        "entities": [
            {
                "key": "e1",
                "kind": "character",
                "name": "张三",
                "description": "主人公",
                "importance": 5,
                "role": "主角",
                "profile": {"identity": "青年", "appearance": "黑衣"},
                "aliases": [],
            },
            {
                "key": "e2",
                "kind": "character",
                "name": "李四",
                "description": "同伴",
                "importance": 4,
                "profile": {"identity": "旧友"},
                "aliases": [],
            },
            {
                "key": "e3",
                "kind": "location",
                "name": "房间",
                "description": "室内",
                "importance": 3,
                "profile": {"kind": "室内", "atmosphere": "安静"},
                "aliases": [],
            },
        ],
        "aliases": [
            {"entity": "e2", "alias": "小李", "type": "nickname", "from": "e1"}
        ],
        "relations": [
            {
                "key": "r1",
                "from": "e1",
                "to": "e2",
                "kind": "朋友",
                "label": "朋友",
                "directed": True,
                "strength": 4,
                "publicity": "public",
                "description": "两人是旧友",
            }
        ],
        "beats": [
            {
                "key": "b1",
                "title": "张三进屋",
                "summary": "张三走进房间。",
                "sentence_start": 1,
                "sentence_end": 1,
                "function_tag": "开场",
                "goal": "找人",
                "obstacle": "",
                "outcome": "见到李四",
                "value_from": "",
                "value_to": "",
                "story_time_text": "白天",
                "emotion": 1,
                "tension": 2,
                "slugline": "内 房间 日",
                "int_ext": "内",
                "time_of_day": "日",
                "location": "e3",
                "pov": "e1",
            },
            {
                "key": "b2",
                "title": "李四等待",
                "summary": "李四在等他。",
                "sentence_start": 2,
                "sentence_end": 2,
                "function_tag": "铺垫",
                "goal": "等待",
                "obstacle": "",
                "outcome": "见面",
                "value_from": "",
                "value_to": "",
                "story_time_text": "白天",
                "emotion": 0,
                "tension": 3,
                "slugline": "内 房间 日",
                "int_ext": "内",
                "time_of_day": "日",
                "location": "e3",
                "pov": "e2",
            },
            {
                "key": "b3",
                "title": "决定出发",
                "summary": "两人决定出发。",
                "sentence_start": 3,
                "sentence_end": 3,
                "function_tag": "转场",
                "goal": "出发",
                "obstacle": "危险",
                "outcome": "决定",
                "value_from": "",
                "value_to": "",
                "story_time_text": "白天",
                "emotion": 2,
                "tension": 5,
                "slugline": "内 房间 日",
                "int_ext": "内",
                "time_of_day": "日",
                "location": "e3",
                "pov": "e1",
            },
        ],
        "beat_entities": [
            {"beat": "b1", "entity": "e1", "role": "actor", "appearance": "黑衣", "emotion": "紧张"},
            {"beat": "b1", "entity": "e3", "role": "location", "appearance": "空房间", "emotion": ""},
            {"beat": "b2", "entity": "e2", "role": "actor", "appearance": "灰衣", "emotion": "平静"},
            {"beat": "b2", "entity": "e3", "role": "location", "appearance": "空房间", "emotion": ""},
            {"beat": "b3", "entity": "e1", "role": "actor", "appearance": "黑衣", "emotion": "坚定"},
            {"beat": "b3", "entity": "e2", "role": "witness", "appearance": "灰衣", "emotion": "平静"},
        ],
    }
    return {
        "extract.parse": [parse],
        "merge.entities": [
            {
                "clusters": [],
                "aliases": [],
                "relations": [
                    {"key": "r:p0:e1:p0:e2:1", "description": "两人是旧友"}
                ],
            }
        ],
        "judge.relation_alias": [
            {
                "relation_events": [
                    {
                        "relation": "r:p0:e1:p0:e2:1",
                        "beat": "p0:b1",
                        "status": "start",
                        "publicity": "public",
                        "description": "两人是旧友",
                    }
                ],
                "alias_events": [
                    {
                        "alias": "a:p0:e2:1",
                        "beat": "p0:b2",
                        "status": "start",
                        "description": "张三称李四为小李",
                    }
                ],
            }
        ],
        "judge.plotlines": [
            {
                "plotlines": [
                    {"key": "pl1", "name": "出发", "kind": "main", "description": "两人出发"}
                ],
                "beat_plotlines": [
                    {"beat": "p0:b1", "plotline": "pl1", "description": "相遇"},
                    {"beat": "p0:b2", "plotline": "pl1", "description": "等待"},
                    {"beat": "p0:b3", "plotline": "pl1", "description": "决定"},
                ],
                "themes": [
                    {"key": "th1", "name": "成长", "statement": "面对未知", "motif": "出发", "description": "成长主题"}
                ],
            }
        ],
        "judge.timeline": [
            {
                "timelines": [{"key": "t1", "name": "主线", "kind": "main", "description": "主线"}],
                "beats": [
                    {"beat": "p0:b1", "timeline": "t1", "story_time_text": "白天", "story_time_order": 1},
                    {"beat": "p0:b2", "timeline": "t1", "story_time_text": "白天", "story_time_order": 2},
                    {"beat": "p0:b3", "timeline": "t1", "story_time_text": "白天", "story_time_order": 3},
                ],
            }
        ],
        "judge.facts": [
            {
                "facts": [
                    {
                        "key": "f1",
                        "statement": "张三和李四是朋友",
                        "kind": "relationship",
                        "truth": True,
                        "about": "p0:e2",
                        "reveal_beat": "p0:b1",
                        "importance": 3,
                        "description": "两人是旧友",
                    }
                ],
                "knowledge": [
                    {
                        "fact": "f1",
                        "entity": "p0:e1",
                        "state": "knows",
                        "since_beat": "p0:b1",
                        "learned_from": "张三亲眼所见",
                        "description": "张三知道两人是旧友",
                    }
                ],
                "world_rules": [
                    {
                        "key": "w1",
                        "kind": "social",
                        "name": "同行规则",
                        "statement": "同行者互相照应",
                        "description": "这个世界里同行者默认互相照应",
                        "cost": "无",
                        "limits": "仅限同行",
                        "exceptions": "无",
                        "enforcement": "社会约定",
                    }
                ],
            }
        ],
        "judge.causality": [
            {
                "beat_edges": [
                    {"from": "p0:b1", "to": "p0:b2", "kind": "causes", "description": "见面"},
                    {"from": "p0:b2", "to": "p0:b3", "kind": "enables", "description": "决定"},
                ],
                "state_changes": [
                    {
                        "entity": "p0:e1",
                        "beat": "p0:b3",
                        "field": "status",
                        "old": "犹豫",
                        "new": "决定出发",
                        "cause": "李四催促",
                    }
                ],
            }
        ],
        "judge.foreshadow": [
            {
                "foreshadows": [
                    {
                        "key": "fs1",
                        "subject": "出发后的危险",
                        "kind": "mystery",
                        "importance": 2,
                        "payoff_expectation": "路上遭遇敌人",
                        "description": "出发后的危险伏笔",
                    }
                ],
                "foreshadow_events": [
                    {"foreshadow": "fs1", "beat": "p0:b1", "status": "planted", "description": "埋下"},
                    {"foreshadow": "fs1", "beat": "p0:b2", "status": "emphasized", "description": "再次强调：出发的危险"},
                    {"foreshadow": "fs1", "beat": "p0:b3", "status": "paid", "description": "回收"},
                ],
            }
        ],
        "judge.cast": [
            {
                "beat_entities": [
                    {"beat": "p0:b1", "entity": "p0:e1", "role": "actor", "appearance": "黑衣", "emotion": "紧张"},
                    {"beat": "p0:b1", "entity": "p0:e3", "role": "location", "appearance": "空房间", "emotion": ""},
                    {"beat": "p0:b2", "entity": "p0:e2", "role": "actor", "appearance": "灰衣", "emotion": "平静"},
                    {"beat": "p0:b2", "entity": "p0:e3", "role": "location", "appearance": "空房间", "emotion": ""},
                    {"beat": "p0:b3", "entity": "p0:e1", "role": "actor", "appearance": "黑衣", "emotion": "坚定"},
                    {"beat": "p0:b3", "entity": "p0:e2", "role": "witness", "appearance": "灰衣", "emotion": "平静"},
                ]
            }
        ],
        "judge.chapters": [
            {
                "drafts": [
                    {"volume_index": 0, "title": "测试故事", "logline": "两人出发", "premise": "两人决定出发", "theme_line": "面对未知", "form": "short_story"}
                ],
                "chapters": [
                    {"chapter_index": 0, "title": "开始", "logline": "两人出发", "hook": "张三进屋", "cliffhanger": "决定出发"}
                ],
            }
        ],
        "judge.scenes": [
            {
                "scenes": [
                    {
                        "beat": "p0:b1",
                        "slugline": "内 房间 日",
                        "int_ext": "内",
                        "time_of_day": "日",
                        "story_time_text": "白天",
                        "summary": "张三走进房间。",
                        "location": "p0:e3",
                        "pov": "p0:e1",
                        "bgm": "低音",
                    },
                    {
                        "beat": "p0:b2",
                        "slugline": "内 房间 日",
                        "int_ext": "内",
                        "time_of_day": "日",
                        "story_time_text": "白天",
                        "summary": "李四在等他。",
                        "location": "p0:e3",
                        "pov": "p0:e2",
                        "bgm": "低音",
                    },
                    {
                        "beat": "p0:b3",
                        "slugline": "内 房间 日",
                        "int_ext": "内",
                        "time_of_day": "日",
                        "story_time_text": "白天",
                        "summary": "两人决定出发。",
                        "location": "p0:e3",
                        "pov": "p0:e1",
                        "bgm": "低音",
                    },
                ]
            }
        ],
    }


class BuildTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "story.txt"
        self.source.write_text(SOURCE, encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_build_story_writes_prototype_and_faithful_t3(self) -> None:
        db_path = self.root / "story.db"
        result = build_story(self.source, db_path, llm=FakeLLM(responses()))
        self.assertEqual(result.mode, "story")
        self.assertEqual(result.counts.entities, 3)
        self.assertEqual(result.counts.beats, 3)
        self.assertEqual(result.counts.drafts, 1)
        self.assertEqual(result.counts.episodes, 1)
        self.assertEqual(result.counts.scenes, 3)
        self.assertEqual(len(result.draft_ids), 1)
        with open_db(db_path, readonly=True) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T2_2_beat_entity").fetchone()[0], 6)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T2_3_beat_edge").fetchone()[0], 2)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T2_8_foreshadow_beat").fetchone()[0], 3)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T2_9_relation_beat").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T2_10_alias_beat").fetchone()[0], 1)
            self.assertEqual(
                db.execute("SELECT reader_reveal_beat_id FROM T2_5_fact").fetchone()[0],
                1,
            )
            self.assertEqual(
                db.execute("SELECT learned_from FROM T2_6_knowledge").fetchone()[0],
                "张三亲眼所见",
            )
            self.assertEqual(
                db.execute("SELECT word_count FROM T3_5_draft").fetchone()[0],
                20,
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM T3_3_scene_beat").fetchone()[0],
                3,
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM T2_11_beat_plotline").fetchone()[0],
                3,
            )
            episode = db.execute(
                "SELECT logline, hook, cliffhanger FROM T3_1_episode"
            ).fetchone()
            self.assertTrue(all(episode))
            self.assertEqual(
                db.execute("SELECT SUM(word_count) FROM T3_2_scene").fetchone()[0],
                20,
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM T3_2_scene WHERE bgm = '低音'").fetchone()[0],
                3,
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM T3_3_scene_beat s JOIN T2_2_beat_entity e ON e.beat_id=s.beat_id").fetchone()[0],
                6,
            )
            appearance, emotion = db.execute(
                "SELECT appearance, emotion FROM T2_2_beat_entity WHERE role = 'actor' ORDER BY beat_id LIMIT 1"
            ).fetchone()
            self.assertEqual(appearance, "黑衣")
            self.assertEqual(emotion, "紧张")
            meanings = db.execute(
                "SELECT status, description FROM T2_8_foreshadow_beat ORDER BY beat_id"
            ).fetchall()
            self.assertEqual([row["status"] for row in meanings], ["planted", "emphasized", "paid"])
            self.assertNotIn("首次埋设", meanings[1]["description"])
            self.assertTrue(meanings[1]["description"].startswith("再次强调"))

    def test_min_beat_chars_coalesces_short_beats(self) -> None:
        db_path = self.root / "coalesced.db"
        result = build_story(
            self.source,
            db_path,
            llm=FakeLLM(responses()),
            options=BuildOptions(kind="novel", min_beat_chars=50),
        )
        self.assertEqual(result.counts.beats, 1)
        self.assertEqual(result.counts.scenes, 1)
        with open_db(db_path, readonly=True) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T2_1_beat").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T3_2_scene").fetchone()[0], 1)

    def test_build_prototype_has_no_t3(self) -> None:
        db_path = self.root / "proto.db"
        result = build_prototype(
            self.source,
            db_path,
            llm=FakeLLM(responses()),
            options=BuildOptions(kind="novel"),
        )
        self.assertEqual(result.mode, "prototype")
        self.assertEqual(result.counts.drafts, 0)
        self.assertEqual(result.counts.beats, 3)
        with open_db(db_path, readonly=True) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T3_5_draft").fetchone()[0], 0)


if __name__ == "__main__":
    unittest.main()


def test_parse_splits_on_length_and_repairs_out_of_range_evidence(tmp_path):
    import json

    from storydb.errors import LLMContextError
    from storydb.extract.pipeline_v2 import ExtractionPipeline
    from storydb.extract.runner import TaskRunner
    from storydb.prompts import PromptRegistry
    from storydb.source.read import read_source

    source = tmp_path / "story.txt"
    source.write_text(SOURCE, encoding="utf-8")
    book = read_source(source)
    example = responses()["extract.parse"][0]["beats"][0]
    requests = []

    def parse(request):
        payload = json.loads(request.messages[1]["content"])
        start, end = payload["sentence_start"], payload["sentence_end"]
        requests.append((start, end))
        if (start, end) == (1, 3):
            raise LLMContextError("provider context")
        beat = {**example, "sentence_start": start, "sentence_end": end}
        if start == 3 and len(request.messages) == 2:
            beat["sentence_end"] = 99
        return {"entities": [], "beats": [beat], "beat_entities": []}

    model = FakeLLM({"extract.parse": [parse] * 4, "extract.beat_merge": [{"merge": True}]})
    options = BuildOptions(max_workers=1)
    pipeline = ExtractionPipeline(book, TaskRunner(model, PromptRegistry(), options), options)
    pipeline._parse_partitions()
    assert requests == [(1, 3), (1, 2), (3, 3), (3, 3)]
    assert [(b.key, b.sentence_start, b.sentence_end) for b in pipeline.prototype.beats] == [
        ("p0:b1", 1, 2), ("p1:b1", 3, 3),
    ]
    pipeline._merge_beats()
    beat, = pipeline.prototype.beats
    assert (beat.sentence_start, beat.sentence_end) == (1, 3)
    assert pipeline.spans[beat.key].end == book.sentences[-1].end


def test_fact_normalizer_discards_unsupported_links_and_keeps_grounded_facts():
    from storydb.extract.pipeline_v2 import ExtractionPipeline

    data = {
        "facts": [{"key": "valid", "reveal_beat": "b1"}, {"key": "invented", "reveal_beat": "b9"}],
        "knowledge": [
            {"fact": "valid", "entity": "e1", "since_beat": "b1"},
            {"fact": "invented", "entity": "e1", "since_beat": "b1"},
            {"fact": "valid", "entity": "wrong", "since_beat": "b1"},
        ],
        "world_rules": [],
    }
    result = ExtractionPipeline._ground_facts({"beats": [{"key": "b1"}], "entities": [{"key": "e1"}]}, data)
    assert result == {"facts": data["facts"][:1], "knowledge": data["knowledge"][:1], "world_rules": []}
