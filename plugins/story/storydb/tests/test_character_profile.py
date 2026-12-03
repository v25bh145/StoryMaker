from __future__ import annotations

import unittest
from pathlib import Path

from storydb.extract.pipeline import ExtractionPipeline
from storydb.source.model import SourceBook
from storydb.types import BuildOptions


class CharacterProfileMergeTest(unittest.TestCase):
    def setUp(self) -> None:
        source = SourceBook(
            path=Path("story.txt"),
            title="测试故事",
            author=None,
            text="",
            volumes=(),
        )
        self.pipeline = ExtractionPipeline(
            source=source,
            runner=None,  # type: ignore[arg-type]
            options=BuildOptions(),
        )

    def merge(self, **profile: str):
        return self.pipeline._ensure_entity(
            kind="character",
            name="角色甲",
            description=None,
            importance=3,
            role=None,
            profile=profile,
            aliases=[],
        )

    def test_identity_and_occupation_keep_stage_history(self) -> None:
        entity = self.merge(
            identity="小学生",
            occupation="学生",
            arc_start="害怕失去",
            arc_end="害怕失去",
        )
        self.merge(
            identity="中学生",
            occupation="学生",
            arc_end="开始独立",
        )
        self.merge(
            identity="公司职员",
            occupation="公司职员",
            arc_end="接受分离",
        )

        self.assertEqual(entity.profile["identity"], "小学生 → 中学生 → 公司职员")
        self.assertEqual(entity.profile["occupation"], "学生 → 公司职员")
        self.assertEqual(entity.profile["arc_start"], "害怕失去")
        self.assertEqual(entity.profile["arc_end"], "接受分离")

    def test_stage_chain_keeps_encounter_order_without_filtering(self) -> None:
        chain = self.pipeline._stage_chain([
            "小学生",
            "明里回忆中的男孩",
            "公司职员",
        ])
        self.assertEqual(chain, "小学生 → 明里回忆中的男孩 → 公司职员")

    def test_same_stage_is_not_duplicated(self) -> None:
        entity = self.merge(identity="小学生", occupation="学生")
        self.merge(identity="小学生", occupation="学生")
        self.assertEqual(entity.profile["identity"], "小学生")
        self.assertEqual(entity.profile["occupation"], "学生")


if __name__ == "__main__":
    unittest.main()
