"""Explicit model settings accepted by the HTTP and MCP job APIs."""
from __future__ import annotations

import json
from typing import Any, Mapping
from urllib.parse import urlsplit

from .errors import ConfigError
from .llm import DeepSeekLLM
from .video.vlm import GLMClient

WORKER_MODELS = "STORYDB_JOB_MODELS"
_TOKEN_OPTIONS = {"contextTokens", "maxOutputTokens"}
ModelSettings = dict[str, str | int]


def checked_models(raw: Any) -> dict[str, ModelSettings]:
    if raw is None:
        return {}
    if not isinstance(raw, dict) or set(raw) - {"llm", "vlm"}:
        raise ConfigError("models 必须是含 llm 或 vlm 的对象")
    models = {}
    for kind, config in raw.items():
        if not isinstance(config, dict) or set(config) - ({"baseUrl", "model", "apiKey", "provider", "reasoning"} | _TOKEN_OPTIONS):
            raise ConfigError(f"{kind.upper()} 配置字段无效")
        limits = {name: config[name] for name in _TOKEN_OPTIONS & config.keys()}
        strings = {name: value for name, value in config.items() if name not in _TOKEN_OPTIONS}
        if any(type(value) is not int or not 0 < value < 2**53 for value in limits.values()):
            raise ConfigError(f"{kind.upper()} token 上限必须是正整数")
        if any(not isinstance(value, str) or "\x00" in value or len(value) > 8192 for value in strings.values()):
            raise ConfigError(f"{kind.upper()} 配置格式无效")
        values = {name: value.strip() for name, value in strings.items()}
        try:
            url = urlsplit(values.get("baseUrl", ""))
            if url.scheme not in {"http", "https"} or not url.hostname or url.username is not None or url.query or url.fragment:
                raise ValueError()
            _ = url.port
        except ValueError as exc:
            raise ConfigError(f"{kind.upper()} 需要有效的 HTTP(S) API 地址") from exc
        if not values.get("model"):
            raise ConfigError(f"{kind.upper()} 需要模型名称")
        if not values.get("apiKey"):
            raise ConfigError(f"{kind.upper()} 需要 API 密钥")
        models[kind] = {**values, **limits}
    return models


def worker_model_env(models: dict[str, ModelSettings]) -> dict[str, str]:
    return {WORKER_MODELS: json.dumps(models)} if models else {}


def text_model(models: Mapping[str, Any]) -> DeepSeekLLM | None:
    config = models.get("llm")
    if config is None:
        return None
    return DeepSeekLLM(
        api_key=config["apiKey"], base_url=config["baseUrl"], model=config["model"],
        provider=config.get("provider"), reasoning=config.get("reasoning"),
        context_tokens=config.get("contextTokens"), max_output_tokens=config.get("maxOutputTokens"),
    )


def vision_model(models: Mapping[str, Any]) -> GLMClient | None:
    config = models.get("vlm")
    if config is None:
        return None
    return GLMClient(
        config["apiKey"], base_url=config["baseUrl"], model=config["model"], models=[config["model"]],
        provider=config.get("provider"), reasoning=config.get("reasoning"),
        context_tokens=config.get("contextTokens"), max_output_tokens=config.get("maxOutputTokens"),
    )
