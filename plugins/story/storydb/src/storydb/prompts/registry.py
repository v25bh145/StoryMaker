"""Prompt 注册表：system.md + output.schema.json + 可选 examples.json。"""
from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping

from ..errors import PromptFormatError, PromptNotFoundError


@dataclass(frozen=True)
class Prompt:
    task: str
    version: int
    system: str
    schema: Mapping[str, Any]
    examples: tuple[Mapping[str, Any], ...]
    source_path: Path
    hash: str


def _fail(message: str, path: Path, **details: Any) -> None:
    raise PromptFormatError(message, details={"path": str(path), **details})


def _parse_front_matter(text: str, path: Path) -> tuple[dict[str, str], str]:
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        _fail("system.md 必须以 front matter '---' 开头", path)
    end = None
    for index in range(1, len(lines)):
        if lines[index].strip() == "---":
            end = index
            break
    if end is None:
        _fail("system.md 的 front matter 没有结束 '---'", path)

    meta: dict[str, str] = {}
    for line in lines[1:end]:
        if not line.strip():
            continue
        if ":" not in line:
            _fail(f"front matter 行不是 key: value：{line!r}", path)
        key, value = line.split(":", 1)
        key = key.strip()
        value = value.strip()
        if key not in {"task", "version"}:
            _fail(f"front matter 不支持字段：{key}", path)
        if key in meta:
            _fail(f"front matter 字段重复：{key}", path)
        meta[key] = value

    system = "\n".join(lines[end + 1 :]).strip()
    if not system:
        _fail("system.md 正文为空", path)
    return meta, system


def _load_schema(path: Path) -> dict[str, Any]:
    try:
        schema = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        _fail("缺少 output.schema.json", path)
    except (OSError, json.JSONDecodeError) as exc:
        _fail(f"output.schema.json 无法读取或不是合法 JSON：{type(exc).__name__}", path)
    if not isinstance(schema, dict):
        _fail("output.schema.json 根必须是 object", path)
    schema_type = schema.get("type")
    if schema_type != "object" and not (
        isinstance(schema_type, list) and "object" in schema_type
    ):
        _fail("output.schema.json 的根 type 必须是 object", path)
    try:
        from jsonschema import Draft202012Validator
    except ImportError as exc:  # pragma: no cover - 安装依赖后不会发生
        raise PromptFormatError("需要 jsonschema 才能校验 prompt schema") from exc
    try:
        Draft202012Validator.check_schema(schema)
    except Exception as exc:
        _fail(f"output.schema.json 不是合法 JSON Schema：{exc}", path)
    return schema


def _load_examples(path: Path, schema: Mapping[str, Any]) -> tuple[Mapping[str, Any], ...]:
    if not path.is_file():
        return ()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        _fail(f"examples.json 无法读取或不是合法 JSON：{type(exc).__name__}", path)
    if not isinstance(raw, list):
        _fail("examples.json 根必须是 list", path)
    try:
        from jsonschema import Draft202012Validator
    except ImportError as exc:  # pragma: no cover
        raise PromptFormatError("需要 jsonschema 才能校验 examples") from exc
    validator = Draft202012Validator(schema)
    examples: list[Mapping[str, Any]] = []
    for index, item in enumerate(raw):
        if not isinstance(item, dict) or "input" not in item or "output" not in item:
            _fail(f"examples[{index}] 必须是含 input/output 的 object", path)
        errors = sorted(validator.iter_errors(item["output"]), key=lambda e: list(e.absolute_path))
        if errors:
            _fail(
                f"examples[{index}].output 不通过 schema：{errors[0].message}",
                path,
                json_path=errors[0].json_path,
            )
        examples.append(dict(item))
    return tuple(examples)


def _load_prompt(directory: Path) -> Prompt:
    system_path = directory / "system.md"
    try:
        text = system_path.read_text(encoding="utf-8")
    except OSError as exc:
        _fail(f"system.md 无法读取：{type(exc).__name__}", system_path)
    meta, system = _parse_front_matter(text, system_path)
    task = meta.get("task", "")
    version_text = meta.get("version", "")
    if not task:
        _fail("front matter 缺少 task", system_path)
    if not version_text:
        _fail("front matter 缺少 version", system_path)
    try:
        version = int(version_text)
    except ValueError:
        _fail(f"front matter version 不是整数：{version_text!r}", system_path)
    if version <= 0:
        _fail("front matter version 必须是正整数", system_path)

    expected_dir = task.replace(".", "_")
    if directory.name != expected_dir:
        _fail(
            f"front matter task={task!r} 与目录名 {directory.name!r} 不一致（应为 {expected_dir!r}）",
            system_path,
        )

    schema = _load_schema(directory / "output.schema.json")
    examples = _load_examples(directory / "examples.json", schema)
    digest = hashlib.sha256(
        json.dumps(
            {
                "task": task,
                "version": version,
                "system": system,
                "schema": schema,
                "examples": examples,
            },
            sort_keys=True,
            ensure_ascii=False,
        ).encode("utf-8")
    ).hexdigest()
    return Prompt(
        task=task,
        version=version,
        system=system,
        schema=schema,
        examples=examples,
        source_path=system_path,
        hash=digest,
    )


class PromptRegistry:
    def __init__(
        self,
        overrides: str | Path | None = None,
        *,
        versions: Mapping[str, int] | None = None,
        env: Mapping[str, str] | None = None,
        package_tasks: str | Path | None = None,
    ):
        self._locked = dict(versions or {})
        self._prompts: dict[tuple[str, int], Prompt] = {}
        self._layers: list[Path] = []

        package = (
            Path(package_tasks)
            if package_tasks is not None
            else Path(__file__).with_name("tasks")
        )
        self._load_layer(package)
        environ = os.environ if env is None else env
        env_dir = environ.get("STORYDB_PROMPTS")
        if env_dir:
            self._load_layer(Path(env_dir))
        if overrides is not None:
            self._load_layer(Path(overrides))

    def _load_layer(self, root: Path) -> None:
        if not root.is_dir():
            raise PromptFormatError(
                f"prompt 目录不存在: {root}",
                details={"path": str(root)},
            )
        self._layers.append(root)
        seen: set[tuple[str, int]] = set()
        for child in sorted(root.iterdir(), key=lambda item: item.name):
            if not child.is_dir():
                continue
            system_path = child / "system.md"
            if not system_path.is_file():
                has_other = (child / "output.schema.json").exists() or (
                    child / "examples.json"
                ).exists()
                if has_other:
                    _fail("prompt 目录缺少 system.md", child)
                continue
            prompt = _load_prompt(child)
            key = (prompt.task, prompt.version)
            if key in seen:
                _fail(f"同一层出现重复 task/version：{key}", child)
            seen.add(key)
            self._prompts[key] = prompt

    def get(self, task: str, version: int | None = None) -> Prompt:
        if version is None:
            version = self._locked.get(task)
        if version is not None:
            try:
                return self._prompts[(task, version)]
            except KeyError as exc:
                raise PromptNotFoundError(
                    f"找不到 prompt: {task} v{version}",
                    details={"task": task, "version": version, "locked": task in self._locked},
                ) from exc
        versions = [v for (t, v) in self._prompts if t == task]
        if not versions:
            raise PromptNotFoundError(
                f"找不到 prompt: {task}",
                details={"task": task, "available": sorted({t for t, _ in self._prompts})},
            )
        return self._prompts[(task, max(versions))]

    def list(self) -> tuple[str, ...]:
        return tuple(sorted({task for task, _ in self._prompts}))

    def versions(self) -> dict[str, int]:
        return {task: self.get(task).version for task in self.list()}


__all__ = ["Prompt", "PromptRegistry"]
