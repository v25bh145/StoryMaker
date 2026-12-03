"""Load an explicitly selected JSON profile and packaged task tuning."""
from __future__ import annotations

import copy
import json
import os
import re
import stat
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

from .errors import ConfigError
from .types import Warning

_ENV_PATTERN = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
_TIERS = ("fast", "standard", "deep")


@dataclass(frozen=True)
class TierConfig:
    model: str
    max_tokens: int
    temperature: float
    context_tokens: int = 128000


@dataclass(frozen=True)
class ProfileConfig:
    base_url: str
    tiers: Mapping[str, TierConfig]
    api_key: str | None = field(default=None, repr=False)
    api_key_env: str | None = None
    timeout_sec: float = 240
    max_retries: int = 2

    def __post_init__(self) -> None:
        object.__setattr__(self, "tiers", dict(self.tiers))

    def __repr__(self) -> str:
        key = "***" if self.api_key else "None"
        return (
            "ProfileConfig("
            f"base_url={self.base_url!r}, api_key={key}, "
            f"api_key_env={self.api_key_env!r}, timeout_sec={self.timeout_sec!r}, "
            f"max_retries={self.max_retries!r}, tiers={self.tiers!r})"
        )


@dataclass(frozen=True)
class AppConfig:
    version: int
    default_profile: str
    default_tier: str
    profiles: Mapping[str, ProfileConfig]
    tasks: Mapping[str, str]
    source_paths: tuple[Path, ...] = ()
    warnings: tuple[Warning, ...] = ()

    def __post_init__(self) -> None:
        object.__setattr__(self, "profiles", dict(self.profiles))
        object.__setattr__(self, "tasks", dict(self.tasks))

    def profile(self, name: str | None = None) -> ProfileConfig:
        selected = name or self.default_profile
        try:
            return self.profiles[selected]
        except KeyError as exc:
            raise ConfigError(
                f"profile 不存在: {selected}",
                details={"profile": selected, "available": sorted(self.profiles)},
            ) from exc

    def tier_for(self, task: str) -> str:
        return self.tasks.get(task, self.default_tier)

    def tier_config(self, tier: str, *, profile: str | None = None) -> TierConfig:
        cfg = self.profile(profile)
        try:
            return cfg.tiers[tier]
        except KeyError as exc:
            raise ConfigError(
                f"tier 不存在: {tier}",
                details={"tier": tier, "available": sorted(cfg.tiers)},
            ) from exc


def _read_json(path: Path) -> dict[str, Any]:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ConfigError(
            f"配置文件无法读取: {path}",
            details={"path": str(path), "error": type(exc).__name__},
        ) from exc
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ConfigError(
            f"配置文件不是合法 JSON: {path}",
            details={"path": str(path), "line": exc.lineno, "column": exc.colno},
        ) from exc
    if not isinstance(data, dict):
        raise ConfigError(
            f"配置文件根必须是 object: {path}",
            details={"path": str(path), "type": type(data).__name__},
        )
    return data


def _deep_merge(base: Mapping[str, Any], overlay: Mapping[str, Any]) -> dict[str, Any]:
    merged = copy.deepcopy(dict(base))
    for key, value in overlay.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _deep_merge(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


def _load_schema() -> dict[str, Any]:
    path = Path(__file__).with_name("config.schema.json")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ConfigError(
            "内置 config.schema.json 无法加载",
            details={"path": str(path), "error": type(exc).__name__},
        ) from exc


def _validate(data: Mapping[str, Any], *, path: Path | None = None) -> None:
    try:
        from jsonschema import Draft202012Validator
    except ImportError as exc:  # pragma: no cover - 安装依赖后不会发生
        raise ConfigError("需要 jsonschema 才能校验配置：pip install 'jsonschema>=4.18'") from exc

    schema = _load_schema()
    try:
        Draft202012Validator.check_schema(schema)
    except Exception as exc:
        raise ConfigError("内置 config.schema.json 本身非法") from exc

    errors = sorted(
        Draft202012Validator(schema).iter_errors(data),
        key=lambda error: list(error.absolute_path),
    )
    if not errors:
        return
    first = errors[0]
    details: dict[str, Any] = {
        "path": str(path) if path else None,
        "json_path": first.json_path,
        "validation_errors": [error.message for error in errors[:20]],
    }
    raise ConfigError(
        f"配置不合法: {first.message}",
        details=details,
    )


def _expand_env(value: Any, environ: Mapping[str, str], *, trail: str = "$") -> Any:
    if isinstance(value, str):
        def replace(match: re.Match[str]) -> str:
            name = match.group(1)
            if name not in environ:
                raise ConfigError(
                    f"配置引用了未定义的环境变量: {name}",
                    details={"variable": name, "path": trail},
                )
            return environ[name]

        return _ENV_PATTERN.sub(replace, value)
    if isinstance(value, dict):
        return {
            key: _expand_env(item, environ, trail=f"{trail}.{key}")
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [
            _expand_env(item, environ, trail=f"{trail}[{index}]")
            for index, item in enumerate(value)
        ]
    return value


def _permission_warnings(path: Path) -> list[Warning]:
    if os.name != "posix":
        return []
    try:
        mode = stat.S_IMODE(path.stat().st_mode)
    except OSError:
        return []
    if mode & 0o077:
        return [
            Warning(
                code="config.permissions",
                message=f"配置文件权限过宽（{oct(mode)}），建议 chmod 600：{path}",
                context={"path": str(path), "mode": oct(mode)},
            )
        ]
    return []


def _build_tier(raw: Mapping[str, Any]) -> TierConfig:
    return TierConfig(
        model=str(raw["model"]),
        max_tokens=int(raw["max_tokens"]),
        temperature=float(raw["temperature"]),
        context_tokens=int(raw.get("context_tokens", 128000)),
    )


def _build_profile(
    raw: Mapping[str, Any],
    *,
    selected: bool,
    environ: Mapping[str, str],
) -> ProfileConfig:
    tiers = {name: _build_tier(raw["tiers"][name]) for name in _TIERS}

    api_key = raw.get("api_key")
    if api_key == "":
        api_key = None
    api_key_env = raw.get("api_key_env") or None
    if api_key is None and api_key_env:
        api_key = environ.get(api_key_env) or None
    if selected and environ.get("DEEPSEEK_API_KEY"):
        api_key = environ["DEEPSEEK_API_KEY"]

    base_url = str(raw["base_url"])
    if selected and environ.get("DEEPSEEK_BASE_URL"):
        base_url = environ["DEEPSEEK_BASE_URL"]

    if selected and environ.get("DEEPSEEK_MODEL"):
        model = environ["DEEPSEEK_MODEL"]
        tiers = {
            name: TierConfig(
                model=model,
                max_tokens=tier.max_tokens,
                temperature=tier.temperature,
            )
            for name, tier in tiers.items()
        }

    return ProfileConfig(
        base_url=base_url,
        tiers=tiers,
        api_key=api_key,
        api_key_env=api_key_env,
        timeout_sec=float(raw.get("timeout_sec", 240)),
        max_retries=int(raw.get("max_retries", 2)),
    )


def load_config(
    path: str | Path | None = None,
    *,
    environ: Mapping[str, str] | None = None,
    cwd: str | Path | None = None,
) -> AppConfig:
    """读取打包参数，并可叠加调用方显式传入的配置文件。"""
    env = dict(environ or {})
    cwd_path = Path.cwd() if cwd is None else Path(cwd).expanduser()
    if not cwd_path.is_absolute():
        cwd_path = Path.cwd() / cwd_path
    cwd_path = cwd_path.resolve()

    package_default = Path(__file__).with_name("config.default.json")
    layers: list[tuple[Path, bool]] = [(package_default, False)]

    explicit = path
    if explicit:
        candidate = Path(explicit).expanduser()
        if not candidate.is_absolute():
            candidate = cwd_path / candidate
        candidate = candidate.resolve()
        if not candidate.is_file():
            raise ConfigError(
                f"显式配置文件不存在: {candidate}",
                details={"path": str(candidate)},
            )
        layers.append((candidate, True))
    merged: dict[str, Any] = {}
    source_paths: list[Path] = []
    warnings: list[Warning] = []
    for layer_path, check_permissions in layers:
        data = _read_json(layer_path)
        merged = _deep_merge(merged, data)
        source_paths.append(layer_path)
        if check_permissions:
            warnings.extend(_permission_warnings(layer_path))

    _validate(merged, path=source_paths[-1])
    expanded = _expand_env(merged, env)
    if not isinstance(expanded, dict):
        raise ConfigError("配置根必须是 object")

    profiles_raw = expanded["profiles"]
    profile_names = list(profiles_raw)
    selected_profile = env.get("STORYDB_PROFILE") or expanded["default_profile"]
    if selected_profile not in profiles_raw:
        raise ConfigError(
            f"profile 不存在: {selected_profile}",
            details={"profile": selected_profile, "available": sorted(profile_names)},
        )

    selected_tier = env.get("STORYDB_TIER") or expanded["default_tier"]
    if selected_tier not in _TIERS:
        raise ConfigError(
            f"tier 不存在: {selected_tier}",
            details={"tier": selected_tier, "available": list(_TIERS)},
        )

    profiles = {
        name: _build_profile(raw, selected=(name == selected_profile), environ=env)
        for name, raw in profiles_raw.items()
    }
    tasks = {str(key): str(value) for key, value in expanded.get("tasks", {}).items()}

    return AppConfig(
        version=int(expanded["version"]),
        default_profile=selected_profile,
        default_tier=selected_tier,
        profiles=profiles,
        tasks=tasks,
        source_paths=tuple(source_paths),
        warnings=tuple(warnings),
    )


__all__ = ["TierConfig", "ProfileConfig", "AppConfig", "load_config"]
