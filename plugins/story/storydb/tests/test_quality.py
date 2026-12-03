from __future__ import annotations

import unittest

from storydb.template.quality import character_importance


class QualityHelpersTest(unittest.TestCase):
    def test_character_importance_uses_frequency_tiers(self) -> None:
        self.assertEqual(character_importance(1.0, lead=True), 5)
        self.assertEqual(character_importance(0.7), 4)
        self.assertEqual(character_importance(0.5), 3)
        self.assertEqual(character_importance(0.25), 2)
        self.assertEqual(character_importance(0.1), 1)
        self.assertEqual(character_importance(0.0), 1)


if __name__ == "__main__":
    unittest.main()
