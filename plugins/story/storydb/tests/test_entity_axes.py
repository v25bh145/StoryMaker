import unittest

from storydb.video.models import BeatSpan, CharacterMention, SceneSpan, Shot, ShotEvidence
from storydb.video.pipeline import _augment_entity_graph
from storydb.video.semantics import CHARACTER_FIELDS, LOCATION_FIELDS, format_character, format_location


class AxisFormatTest(unittest.TestCase):
    def test_character_keeps_all_labels_and_empty_values(self):
        appearance, emotion = format_character(
            {"容貌": "圆脸", "体型": ""}, {"神态": "惊恐", "心理": ""}
        )
        self.assertEqual(appearance.split("｜"), [f"{field}：{'' if field != '容貌' else '圆脸'}" for field in CHARACTER_FIELDS])
        self.assertEqual(emotion, "神态：惊恐｜心理：")

    def test_location_keeps_all_12_labels_and_maps_roughness_alias(self):
        appearance, emotion = format_location({"颜色": "土黄", "粗糙": "墙面粗糙"}, {"氛围": "压抑"})
        self.assertIn("颜色：土黄", appearance)
        self.assertIn("粗糙程度：墙面粗糙", appearance)
        self.assertEqual(len(appearance.split("｜")), len(LOCATION_FIELDS))
        self.assertEqual(emotion, "氛围：压抑")


class AugmentAxesTest(unittest.TestCase):
    def test_augment_fills_axes_from_visual_evidence(self):
        graph = {
            "entities": [
                {"key": "e1", "kind": "character", "name": "春草", "description": "", "profile": {}, "aliases": []},
                {"key": "e2", "kind": "location", "name": "磨坊", "description": "", "profile": {}, "aliases": []},
            ],
            "relations": [],
            "beat_entities": [
                {"beat": "b0", "entity": "e1", "role": "actor", "appearance": {"容貌": "圆脸"}, "emotion": {"神态": "", "心理": ""}},
                {"beat": "b0", "entity": "e2", "role": "location", "appearance": {"颜色": "土黄"}, "emotion": {"氛围": ""}},
            ],
        }
        beats = [BeatSpan(0, 0, 0, location_name="磨坊")]
        scenes = [SceneSpan(0, 0, 0, location_name="磨坊")]
        shots = [Shot(0, 0, 1000)]
        evidences = {
            0: ShotEvidence(
                characters=(CharacterMention("春草", {"体型": "偏瘦", "衣着": "粗布"}, "强撑"),),
                location_name="磨坊",
                raw={"location": {"颜色": "土黄", "材质": "土坯", "粗糙": "墙面粗糙"}},
            )
        }
        _augment_entity_graph(graph, beats, scenes, shots, evidences, [])
        by_key = {item["entity"]: item for item in graph["beat_entities"]}
        self.assertIn("容貌：圆脸", by_key["e1"]["appearance"])
        self.assertIn("体型：偏瘦", by_key["e1"]["appearance"])
        self.assertIn("神态：强撑", by_key["e1"]["emotion"])
        self.assertIn("材质：土坯", by_key["e2"]["appearance"])
        self.assertIn("粗糙程度：墙面粗糙", by_key["e2"]["appearance"])
        self.assertTrue(by_key["e2"]["emotion"].startswith("氛围："))


if __name__ == "__main__":
    unittest.main()
