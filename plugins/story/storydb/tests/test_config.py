"""配置发现、合并、环境覆盖与脱敏。"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path

from storydb.config import load_config
from storydb.errors import ConfigError


def _write(path: Path, data: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return path


class ConfigTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="storydb-config-"))
        self.user = self.tmp / "user"
        self.cwd = self.tmp / "project"
        self.cwd.mkdir()

    def load(self, **kwargs):
        kwargs.setdefault("environ", {})
        kwargs.setdefault("cwd", self.cwd)
        return load_config(**kwargs)

    def test_defaults(self):
        cfg = self.load()
        self.assertEqual(cfg.default_profile, "deepseek")
        self.assertEqual(cfg.default_tier, "standard")
        self.assertEqual(cfg.tier_for("judge.causality"), "deep")
        self.assertEqual(cfg.tier_for("unknown.task"), "standard")
        self.assertEqual(cfg.profile().base_url, "https://api.deepseek.com")
        self.assertIsNone(cfg.profile().api_key)
        self.assertEqual(set(cfg.profile().tiers), {"fast", "standard", "deep"})
        self.assertEqual(cfg.source_paths[-1].name, "config.default.json")

    def test_user_project_and_environment_paths_are_ignored(self):
        _write(self.user / "config.json", {"profiles": {"deepseek": {"base_url": "https://user.test"}}})
        _write(self.cwd / "storydb.config.json", {"profiles": {"deepseek": {"base_url": "https://project.test"}}})
        cfg = self.load(environ={"STORYDB_CONFIG": str(self.user / "config.json"), "XDG_CONFIG_HOME": str(self.user)})
        self.assertEqual(cfg.profile().base_url, "https://api.deepseek.com")
        self.assertEqual([path.name for path in cfg.source_paths], ["config.default.json"])

    def test_explicit_path_ignores_discovery(self):
        _write(self.user / "config.json", {"profiles": {"deepseek": {"base_url": "https://user.test"}}})
        _write(self.cwd / "storydb.config.json", {"profiles": {"deepseek": {"base_url": "https://project.test"}}})
        explicit = _write(self.tmp / "explicit.json", {"profiles": {"deepseek": {"base_url": "https://explicit.test"}}})
        cfg = self.load(path=explicit)
        self.assertEqual(cfg.profile().base_url, "https://explicit.test")
        self.assertEqual(len(cfg.source_paths), 2)
        self.assertEqual(cfg.source_paths[-1], explicit.resolve())

    def test_environment_overrides(self):
        path = _write(
            self.user / "config.json",
            {"profiles": {"deepseek": {"api_key": "from-file", "base_url": "https://file.test"}}},
        )
        cfg = self.load(
            path=path,
            environ={
                "DEEPSEEK_API_KEY": "from-env",
                "DEEPSEEK_BASE_URL": "https://env.test",
                "DEEPSEEK_MODEL": "custom-model",
                "STORYDB_TIER": "fast",
            }
        )
        profile = cfg.profile()
        self.assertEqual(profile.api_key, "from-env")
        self.assertEqual(profile.base_url, "https://env.test")
        self.assertEqual(cfg.default_tier, "fast")
        self.assertTrue(all(tier.model == "custom-model" for tier in profile.tiers.values()))

    def test_api_key_env_and_dollar_expansion(self):
        path = _write(self.user / "config.json", {"profiles": {"deepseek": {"api_key": "${MY_KEY}"}}})
        cfg = self.load(path=path, environ={"MY_KEY": "expanded"})
        self.assertEqual(cfg.profile().api_key, "expanded")

        path = _write(self.user / "config.json", {"profiles": {"deepseek": {"api_key": None}}})
        cfg = self.load(path=path, environ={"DEEPSEEK_API_KEY": "from-key-env"})
        self.assertEqual(cfg.profile().api_key, "from-key-env")

    def test_missing_dollar_variable_is_error(self):
        path = _write(self.user / "config.json", {"profiles": {"deepseek": {"api_key": "${MISSING}"}}})
        with self.assertRaises(ConfigError) as ctx:
            self.load(path=path)
        self.assertIn("MISSING", str(ctx.exception))

    def test_unknown_field_is_error(self):
        path = _write(self.user / "config.json", {"typo": 1})
        with self.assertRaises(ConfigError):
            self.load(path=path)

    def test_unknown_profile_is_error(self):
        path = _write(self.user / "config.json", {"default_profile": "nope"})
        with self.assertRaises(ConfigError):
            self.load(path=path)

    def test_unknown_tier_is_error(self):
        with self.assertRaises(ConfigError):
            self.load(environ={"STORYDB_TIER": "ultra"})

    def test_repr_redacts_key(self):
        path = _write(self.user / "config.json", {"profiles": {"deepseek": {"api_key": "super-secret"}}})
        cfg = self.load(path=path)
        text = repr(cfg.profile())
        self.assertNotIn("super-secret", text)
        self.assertIn("***", text)

    @unittest.skipUnless(os.name == "posix", "POSIX permissions only")
    def test_permission_warning(self):
        path = _write(self.user / "config.json", {})
        path.chmod(0o644)
        cfg = self.load(path=path)
        self.assertTrue(any(w.code == "config.permissions" for w in cfg.warnings))
        path.chmod(0o600)
        cfg = self.load(path=path)
        self.assertFalse(any(w.code == "config.permissions" for w in cfg.warnings))


if __name__ == "__main__":
    unittest.main()
