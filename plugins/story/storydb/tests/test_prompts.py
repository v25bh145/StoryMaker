"""Prompt 注册表：加载、覆盖、版本与格式校验。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from storydb.errors import PromptFormatError, PromptNotFoundError
from storydb.prompts import PromptRegistry


def _task(
    root: Path,
    task: str,
    *,
    version: int = 1,
    system: str = "你是抽取器。",
    schema: dict | None = None,
    examples: list | None = None,
    directory: str | None = None,
) -> Path:
    directory = directory or task.replace(".", "_")
    path = root / directory
    path.mkdir(parents=True, exist_ok=True)
    (path / "system.md").write_text(
        f"---\ntask: {task}\nversion: {version}\n---\n\n{system}\n",
        encoding="utf-8",
    )
    (path / "output.schema.json").write_text(
        json.dumps(
            schema
            or {
                "type": "object",
                "properties": {"name": {"type": "string"}},
                "required": ["name"],
                "additionalProperties": False,
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    if examples is not None:
        (path / "examples.json").write_text(json.dumps(examples, ensure_ascii=False), encoding="utf-8")
    return path


class PromptRegistryTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="storydb-prompts-"))
        self.pkg = self.tmp / "pkg"
        self.pkg.mkdir()

    def test_package_prompts_require_json_keyword(self):
        registry = PromptRegistry()
        for task in registry.list():
            self.assertIn("json", registry.get(task).system.lower(), task)

    def test_load_valid_task(self):
        _task(self.pkg, "extract.structure", examples=[{"input": {}, "output": {"name": "甲"}}])
        registry = PromptRegistry(package_tasks=self.pkg)
        prompt = registry.get("extract.structure")
        self.assertEqual(prompt.task, "extract.structure")
        self.assertEqual(prompt.version, 1)
        self.assertNotIn("---", prompt.system)
        self.assertEqual(prompt.schema["type"], "object")
        self.assertEqual(prompt.examples[0]["output"], {"name": "甲"})
        self.assertEqual(len(prompt.hash), 64)
        self.assertEqual(registry.list(), ("extract.structure",))
        self.assertEqual(registry.versions(), {"extract.structure": 1})

    def test_override_same_version(self):
        _task(self.pkg, "extract.structure", system="包内")
        override = self.tmp / "override"
        _task(override, "extract.structure", system="覆盖")
        registry = PromptRegistry(override, package_tasks=self.pkg)
        self.assertEqual(registry.get("extract.structure").system, "覆盖")

    def test_highest_version_wins_by_default(self):
        _task(self.pkg, "extract.structure", version=1)
        override = self.tmp / "override"
        _task(override, "extract.structure", version=2)
        registry = PromptRegistry(override, package_tasks=self.pkg)
        self.assertEqual(registry.get("extract.structure").version, 2)

    def test_version_lock(self):
        _task(self.pkg, "extract.structure", version=1)
        override = self.tmp / "override"
        _task(override, "extract.structure", version=2)
        registry = PromptRegistry(override, versions={"extract.structure": 1}, package_tasks=self.pkg)
        self.assertEqual(registry.get("extract.structure").version, 1)
        self.assertEqual(registry.get("extract.structure", 2).version, 2)

    def test_locked_missing_version_does_not_fallback(self):
        _task(self.pkg, "extract.structure", version=1)
        registry = PromptRegistry(versions={"extract.structure": 3}, package_tasks=self.pkg)
        with self.assertRaises(PromptNotFoundError):
            registry.get("extract.structure")

    def test_missing_task(self):
        registry = PromptRegistry(package_tasks=self.pkg)
        with self.assertRaises(PromptNotFoundError):
            registry.get("extract.structure")

    def test_missing_schema(self):
        path = _task(self.pkg, "extract.structure")
        (path / "output.schema.json").unlink()
        with self.assertRaises(PromptFormatError):
            PromptRegistry(package_tasks=self.pkg)

    def test_bad_front_matter(self):
        path = _task(self.pkg, "extract.structure")
        (path / "system.md").write_text("没有 front matter", encoding="utf-8")
        with self.assertRaises(PromptFormatError):
            PromptRegistry(package_tasks=self.pkg)

    def test_task_directory_mismatch(self):
        _task(self.pkg, "extract.structure", directory="other_name")
        with self.assertRaises(PromptFormatError):
            PromptRegistry(package_tasks=self.pkg)

    def test_schema_root_must_be_object(self):
        _task(
            self.pkg,
            "extract.structure",
            schema={"type": "array", "items": {"type": "string"}},
        )
        with self.assertRaises(PromptFormatError):
            PromptRegistry(package_tasks=self.pkg)

    def test_example_must_validate(self):
        _task(
            self.pkg,
            "extract.structure",
            examples=[{"input": {}, "output": {"name": 1}}],
        )
        with self.assertRaises(PromptFormatError):
            PromptRegistry(package_tasks=self.pkg)

    def test_empty_registry(self):
        registry = PromptRegistry(package_tasks=self.pkg)
        self.assertEqual(registry.list(), ())


if __name__ == "__main__":
    unittest.main()
