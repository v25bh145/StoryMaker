"""公共入口：签名、re-export 与 T1 占位。"""
from __future__ import annotations

import inspect
import unittest

import storydb
from storydb import api
from storydb.api import _chapter_budget


class ApiTest(unittest.TestCase):
    def test_six_functions_are_exported(self):
        for name in (
            "build_prototype",
            "build_story",
            "arrange",
            "render",
            "abstract_template",
            "instantiate_template",
        ):
            self.assertTrue(callable(getattr(storydb, name)))

    def test_signatures_keep_dependency_injection_keywords(self):
        for name in (
            "build_prototype",
            "build_story",
            "arrange",
            "render",
            "abstract_template",
            "instantiate_template",
        ):
            signature = inspect.signature(getattr(api, name))
            self.assertIn("llm", signature.parameters)
            self.assertIn("prompts", signature.parameters)
            self.assertIn("options", signature.parameters)


class ChapterBudgetTest(unittest.TestCase):
    def test_clamps_to_structure_max_tokens_and_warns(self):
        effective, warning = _chapter_budget(12000, 8000)
        self.assertEqual(effective, 4800)
        self.assertIsNotNone(warning)
        assert warning is not None
        self.assertEqual(warning.code, "extract.chapter_budget_clamped")
        self.assertEqual(warning.context["max_tokens"], 8000)
        self.assertEqual(warning.context["configured_max_chapter_chars"], 12000)
        self.assertEqual(warning.context["effective_max_chapter_chars"], 4800)

    def test_clamps_even_when_configured_value_is_lower(self):
        effective, warning = _chapter_budget(6000, 8000)
        self.assertEqual(effective, 4800)
        self.assertIsNotNone(warning)

    def test_keeps_configured_value_without_max_tokens(self):
        self.assertEqual(_chapter_budget(12000, None), (12000, None))

    def test_keeps_configured_value_when_budget_is_larger(self):
        self.assertEqual(_chapter_budget(4000, 8000), (4000, None))


if __name__ == "__main__":
    unittest.main()
