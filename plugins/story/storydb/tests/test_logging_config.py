import logging
import unittest
from unittest.mock import patch

from storydb import configure_logging
from storydb.logging_config import LOG_LEVELS, _coerce_level


class LoggingConfigTest(unittest.TestCase):
    def test_level_mapping(self):
        self.assertEqual(LOG_LEVELS[0], logging.DEBUG)
        self.assertEqual(LOG_LEVELS[1], logging.WARNING)
        self.assertEqual(LOG_LEVELS[2], logging.ERROR)
        self.assertGreater(LOG_LEVELS[3], logging.CRITICAL)

    def test_explicit_level_wins_over_env(self):
        with patch.dict("os.environ", {"STORYDB_LOG_LEVEL": "3"}):
            self.assertEqual(_coerce_level(0), 0)
            self.assertEqual(_coerce_level(None), 3)
            self.assertEqual(_coerce_level("2"), 2)

    def test_configure_sets_storydb_loggers(self):
        self.addCleanup(configure_logging, 3)
        self.assertEqual(configure_logging(1), 1)
        self.assertEqual(logging.getLogger("storydb").level, logging.WARNING)
        self.assertEqual(logging.getLogger("storydb.extract").level, logging.WARNING)
        self.assertEqual(logging.getLogger("storydb.llm").level, logging.WARNING)

    def test_invalid_level(self):
        with self.assertRaises(ValueError):
            configure_logging(4)
        with self.assertRaises(ValueError):
            configure_logging("abc")


if __name__ == "__main__":
    unittest.main()
