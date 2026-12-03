"""T3 时长汇总：只有 script 体裁填写，其他体裁保持 NULL。"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from storydb.db import create_db, open_db


class DurationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "duration.db"
        create_db(self.path)
        self.db = open_db(self.path)
        self.db.execute("INSERT INTO T0_1_meta (title, kind) VALUES ('时长测试', 'script')")

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def _draft(self, form: str) -> int:
        return int(
            self.db.execute(
                "INSERT INTO T3_5_draft (title, form, word_count) VALUES (?, ?, 0)",
                (form, form),
            ).lastrowid
        )

    def _episode(self, draft_id: int, no: int) -> int:
        return int(
            self.db.execute(
                "INSERT INTO T3_1_episode (no, duration_sec, word_count, draft_id) "
                "VALUES (?, NULL, 0, ?)",
                (no, draft_id),
            ).lastrowid
        )

    def _scene(self, episode_id: int, ordinal: int, duration: int | None) -> None:
        self.db.execute(
            "INSERT INTO T3_2_scene "
            "(episode_id, ordinal, duration_sec, word_count) "
            "VALUES (?, ?, ?, 0)",
            (episode_id, ordinal, duration),
        )

    def test_script_sums_scene_to_episode_to_draft(self) -> None:
        draft_id = self._draft("script")
        episode_id = self._episode(draft_id, 1)
        self._scene(episode_id, 1, 30)
        self._scene(episode_id, 2, 70)
        self.assertEqual(
            self.db.execute("SELECT duration_sec FROM T3_1_episode WHERE id=?", (episode_id,)).fetchone()[0],
            100,
        )
        self.assertEqual(
            self.db.execute("SELECT duration_sec FROM T3_5_draft WHERE id=?", (draft_id,)).fetchone()[0],
            100,
        )

    def test_non_script_forces_null_durations(self) -> None:
        draft_id = self._draft("novel")
        episode_id = self._episode(draft_id, 1)
        self._scene(episode_id, 1, 30)
        self.assertIsNone(
            self.db.execute("SELECT duration_sec FROM T3_1_episode WHERE id=?", (episode_id,)).fetchone()[0]
        )
        self.assertIsNone(
            self.db.execute("SELECT duration_sec FROM T3_5_draft WHERE id=?", (draft_id,)).fetchone()[0]
        )


if __name__ == "__main__":
    unittest.main()
