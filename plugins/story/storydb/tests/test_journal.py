"""LLM 调用日志与增量缓存。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from storydb import build_story
from storydb.errors import LLMOutputError
from storydb.llm.fake import FakeLLM
from storydb.types import BuildOptions
from tests.test_build import SOURCE, responses


class JournalTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.source = self.root / "source.txt"
        self.source.write_text(SOURCE, encoding="utf-8")
        self.db = self.root / "story.db"
        self.work = self.root / "work"

    def _build(self, llm: FakeLLM, **overrides) -> object:
        options = BuildOptions(overwrite=True, work_dir=self.work, **overrides)
        return build_story(self.source, self.db, llm=llm, options=options)

    def test_second_build_is_served_from_cache(self) -> None:
        first = self._build(FakeLLM(responses()))
        self.assertEqual(first.usage.calls, 11)
        self.assertEqual(first.cache_misses, 11)
        self.assertEqual(first.cache_hits, 0)

        second = self._build(FakeLLM({}))
        self.assertEqual(second.usage.calls, 0)
        self.assertEqual(second.cache_hits, 11)
        self.assertEqual(second.cache_misses, 0)
        self.assertEqual(second.counts.beats, first.counts.beats)
        self.assertTrue((self.work / "result.json").is_file())
        self.assertTrue((self.work / "manifest.json").is_file())

    def test_no_reuse_cache_still_calls_the_model(self) -> None:
        self._build(FakeLLM(responses()))
        second = self._build(FakeLLM(responses()), reuse_cache=False)
        self.assertEqual(second.usage.calls, 11)
        self.assertEqual(second.cache_hits, 0)

    def test_retest_task_only_calls_that_task(self) -> None:
        self._build(FakeLLM(responses()))
        parse_output = responses()["extract.parse"][0]
        llm = FakeLLM({"extract.parse": [parse_output]})

        result = self._build(llm, retest_task="extract.parse")

        self.assertEqual([request.task for request in llm.calls], ["extract.parse"])
        self.assertEqual(result.cache_hits, 10)
        self.assertEqual(result.cache_misses, 1)

    def test_retest_scope_limits_the_forced_call(self) -> None:
        self._build(FakeLLM(responses()))
        parse_output = responses()["extract.parse"][0]
        llm = FakeLLM({"extract.parse": [parse_output]})

        result = self._build(
            llm,
            retest_task="extract.parse",
            retest_scope="extract.parse partition=0 chapter=0",
        )

        self.assertEqual(len(llm.calls), 1)
        self.assertEqual(result.cache_hits, 10)

    def test_failure_leaves_attempt_and_no_parsed_cache(self) -> None:
        with self.assertRaises(LLMOutputError):
            self._build(
                FakeLLM({"extract.parse": ["这不是 JSON"]}),
                max_repair_attempts=0,
            )

        attempts = list(
            self.work.glob("calls/extract.parse/*/*/attempts/*.json")
        )
        self.assertEqual(len(attempts), 1)
        body = json.loads(attempts[0].read_text(encoding="utf-8"))
        self.assertIn("error", body)
        self.assertNotIn("parsed.json", {path.name for path in attempts[0].parent.parent.iterdir()})


if __name__ == "__main__":
    unittest.main()
