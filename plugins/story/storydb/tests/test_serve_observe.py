"""serve 观测点：模块级 sink、跨线程可见、取消语义。"""
from __future__ import annotations

import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from storydb import BuildOptions, FakeLLM
from storydb.api import build_text_story
from storydb.extract.pipeline_v2 import ExtractionPipeline
from storydb.serve import observe
from tests.test_build import SOURCE, responses


class ObserveSinkTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.source = self.root / "source.txt"
        self.source.write_text(SOURCE, encoding="utf-8")
        self.db = self.root / "story.db"
        self.addCleanup(observe.set_sink, None)

    def _build(self, sink=None, **overrides):
        observe.set_sink(sink)
        options = BuildOptions(overwrite=True, **overrides)
        return build_text_story(self.source, self.db, llm=FakeLLM(responses()), options=options)

    # ---------------------------------------------------------------- 线程可见性
    def test_emit_from_pool_thread_is_seen(self) -> None:
        """contextvar 在这里会读到默认值；模块级 sink 不会。"""
        seen: list[tuple[str, dict]] = []

        def sink(event: dict) -> None:
            seen.append((threading.current_thread().name, dict(event)))

        observe.set_sink(sink)
        with ThreadPoolExecutor(max_workers=2, thread_name_prefix="storydb-v2") as pool:
            list(pool.map(lambda index: observe.emit_phase("extract.parse", done=index + 1, total=2), range(2)))

        self.assertEqual(len(seen), 2)
        self.assertTrue(all(name.startswith("storydb-v2") for name, _ in seen), [name for name, _ in seen])
        self.assertEqual([event["done"] for _, event in seen], [1, 2])

    def test_call_many_emits_progress_and_calls_from_pool(self) -> None:
        """复现 pipeline 的真实路径：worker 在池线程里 emit_call，主线程记完成度。"""
        pipeline = object.__new__(ExtractionPipeline)
        pipeline.options = BuildOptions(max_workers=2)

        def fake_call(task: str, payload: dict) -> dict:
            observe.emit_call(task, f"partition={payload['partition_index']}")
            time.sleep(0.01)
            return {"partition": payload["partition_index"]}

        pipeline._timed_call = fake_call  # type: ignore[method-assign]

        seen: list[tuple[str, dict]] = []
        observe.set_sink(lambda event: seen.append((threading.current_thread().name, dict(event))))

        out = pipeline._call_many(
            [
                ("extract.parse", {"partition_index": 0}),
                ("extract.parse", {"partition_index": 1}),
            ]
        )

        self.assertEqual(out, [{"partition": 0}, {"partition": 1}])
        calls = [event for _, event in seen if event["type"] == "call"]
        phases = [event for _, event in seen if event["type"] == "phase"]
        self.assertEqual(sorted(event["scope"] for event in calls), ["partition=0", "partition=1"])
        self.assertTrue(
            all(name != threading.current_thread().name for name, event in seen if event["type"] == "call"),
            [name for name, event in seen if event["type"] == "call"],
        )
        self.assertEqual([event["done"] for event in phases], [1, 2])
        self.assertTrue(all(event["total"] == 2 for event in phases))

    # ---------------------------------------------------------------- 事件内容
    def test_build_emits_one_call_event_per_llm_call(self) -> None:
        events: list[dict] = []
        result = self._build(events.append)

        calls = [event for event in events if event["type"] == "call"]
        self.assertGreaterEqual(len(calls), 1)
        self.assertEqual(len(calls), result.usage.calls)
        self.assertTrue(all(event["cached"] is False for event in calls))
        self.assertTrue(all(event["task"] for event in calls))

        phases = [event for event in events if event["type"] == "phase"]
        self.assertIn("R1 parse", [event["stage"] for event in phases])
        counted = [event for event in phases if "total" in event]
        self.assertTrue(counted, "分区/判定阶段必须带 done/total")
        self.assertTrue(all(event["total"] >= 1 for event in counted))

    def test_counted_phase_done_increments_within_a_stage(self) -> None:
        events: list[dict] = []
        self._build(events.append)

        by_stage: dict[str, list[int]] = {}
        for event in events:
            if event["type"] == "phase" and "total" in event:
                by_stage.setdefault(event["stage"], []).append(event["done"])
        for stage, done_values in by_stage.items():
            self.assertEqual(
                done_values,
                list(range(1, len(done_values) + 1)),
                f"{stage} 的 done 必须从 1 连续递增",
            )

    def test_cached_call_is_marked(self) -> None:
        work = self.root / "work"
        self._build(None, work_dir=work)

        events: list[dict] = []
        self._build(events.append, work_dir=work)

        calls = [event for event in events if event["type"] == "call"]
        self.assertTrue(calls)
        self.assertTrue(all(event["cached"] is True for event in calls))

    # ---------------------------------------------------------------- 取消
    def test_sink_returning_false_raises_cancelled_before_persist(self) -> None:
        seen: list[dict] = []

        def sink(event: dict) -> bool | None:
            seen.append(event)
            return False if len(seen) >= 3 else None

        with self.assertRaises(observe.Cancelled) as caught:
            self._build(sink)

        self.assertEqual(caught.exception.code, "E_CANCELLED")
        self.assertTrue(any(event["type"] == "call" for event in seen), seen)
        self.assertFalse(self.db.exists(), "取消发生在落库之前，不应产生库文件")
        self.assertEqual(list(self.root.glob("*.tmp")), [], "不应残留原子写临时文件")

    def test_cancel_is_idempotent_at_next_emit(self) -> None:
        """sink 一旦返回 False，后续 emit 仍应立即抛，而不是继续跑。"""
        observe.set_sink(lambda event: False)
        with self.assertRaises(observe.Cancelled):
            observe.emit_phase("R1 parse")
        with self.assertRaises(observe.Cancelled):
            observe.emit_call("extract.parse")

    # ---------------------------------------------------------------- 其他
    def test_no_sink_keeps_previous_behavior(self) -> None:
        result = self._build(None)
        self.assertEqual(result.mode, "story")
        self.assertEqual(result.usage.calls, 11)
        self.assertTrue(self.db.is_file())

    def test_broken_sink_does_not_break_build(self) -> None:
        def sink(event: dict) -> None:
            raise RuntimeError("观测者自己的 bug")

        result = self._build(sink)
        self.assertEqual(result.mode, "story")
        self.assertTrue(self.db.is_file())

    def test_set_sink_returns_previous_for_restore(self) -> None:
        first = lambda event: None  # noqa: E731
        second = lambda event: None  # noqa: E731
        self.assertIsNone(observe.set_sink(first))
        self.assertIs(observe.set_sink(second), first)
        self.assertIs(observe.get_sink(), second)


if __name__ == "__main__":
    unittest.main()
