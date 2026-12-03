"""v19 新增字段必须真正落库。"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from storydb import FakeLLM, build_story
from storydb.db import open_db
from tests.test_build import SOURCE, responses


class QualityFieldsTest(unittest.TestCase):
    def test_new_fields_reach_database(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "story.txt"
            source.write_text(SOURCE, encoding="utf-8")
            db_path = root / "story.db"
            build_story(source, db_path, llm=FakeLLM(responses()))

            with open_db(db_path, readonly=True) as db:
                timeline = db.execute(
                    "SELECT name, kind, description FROM T1_1_timeline ORDER BY id"
                ).fetchone()
                self.assertEqual(timeline["name"], "主线")
                self.assertEqual(timeline["kind"], "main")
                self.assertEqual(timeline["description"], "主线")

                alias = db.execute(
                    "SELECT alias, type FROM T1_3_alias ORDER BY id LIMIT 1"
                ).fetchone()
                self.assertEqual(alias["alias"], "小李")
                self.assertEqual(alias["type"], "nickname")

                character = db.execute(
                    "SELECT role, identity, appearance FROM T1_4_character_profile"
                    " JOIN T1_2_entity ON T1_2_entity.id = T1_4_character_profile.entity_id"
                    " WHERE T1_2_entity.name = '张三'"
                ).fetchone()
                self.assertEqual(character["role"], "主角")
                self.assertEqual(character["identity"], "青年")
                self.assertEqual(character["appearance"], "黑衣")

                location = db.execute(
                    "SELECT p.kind AS location_kind, p.atmosphere FROM T1_5_location_profile p"
                    " JOIN T1_2_entity e ON e.id = p.entity_id"
                    " WHERE e.name = '房间'"
                ).fetchone()
                self.assertEqual(location["location_kind"], "室内")
                self.assertEqual(location["atmosphere"], "安静")

                relation = db.execute(
                    "SELECT kind, label, strength, description FROM T1_7_relation ORDER BY id LIMIT 1"
                ).fetchone()
                self.assertEqual(relation["kind"], "朋友")
                self.assertEqual(relation["label"], "朋友")
                self.assertEqual(relation["description"], "两人是旧友")

                rule = db.execute(
                    "SELECT name, statement, description FROM T1_8_world_rule ORDER BY id LIMIT 1"
                ).fetchone()
                self.assertEqual(rule["name"], "同行规则")
                self.assertTrue(rule["statement"])
                self.assertTrue(rule["description"])

                edge = db.execute(
                    "SELECT COUNT(*) FROM T2_3_beat_edge WHERE description IS NULL OR description=''"
                ).fetchone()[0]
                self.assertEqual(edge, 0)

                fact = db.execute(
                    "SELECT COUNT(*) FROM T2_5_fact WHERE description IS NULL OR description=''"
                ).fetchone()[0]
                self.assertEqual(fact, 0)
                knowledge = db.execute(
                    "SELECT COUNT(*) FROM T2_6_knowledge WHERE description IS NULL OR description=''"
                ).fetchone()[0]
                self.assertEqual(knowledge, 0)

                scene = db.execute(
                    "SELECT bgm, word_count FROM T3_2_scene ORDER BY id LIMIT 1"
                ).fetchone()
                self.assertEqual(scene["bgm"], "低音")
                self.assertGreater(scene["word_count"], 0)

                beat_entity = db.execute(
                    "SELECT role, appearance, emotion FROM T2_2_beat_entity"
                    " WHERE role = 'actor' ORDER BY beat_id LIMIT 1"
                ).fetchone()
                self.assertEqual(beat_entity["appearance"], "黑衣")
                self.assertEqual(beat_entity["emotion"], "紧张")

                cast = db.execute("SELECT COUNT(*) FROM T3_3_scene_beat s JOIN T2_2_beat_entity e ON e.beat_id=s.beat_id").fetchone()[0]
                self.assertEqual(cast, 6)


if __name__ == "__main__":
    unittest.main()
