"""Map the configured provider's reasoning options to Chat Completions."""
from __future__ import annotations

import json
import re
from typing import Any


_CONTEXT_CODES = {"context_length_exceeded", "context_window_exceeded", "input_too_long", "prompt_too_long"}
_CONTEXT_MESSAGE = re.compile(
    r"context.{0,24}(length|window|limit)|maximum context|"
    r"(?:input|prompt|messages).{0,50}(?:too long|too many tokens|exceed.{0,32}(?:limit|tokens|length))|"
    r"上下文.{0,18}(?:超|限制|过长)|(?:输入|消息).{0,18}(?:超.{0,8}(?:长度|限制)|过长)",
    re.IGNORECASE,
)


def context_error_details(raw: Any) -> dict[str, Any] | None:
    """Inspect provider errors without exposing their body in logs or the API."""
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", "replace")
        try:
            raw = json.loads(raw)
        except ValueError:
            pass
    error = raw.get("error", raw) if isinstance(raw, dict) else raw
    if isinstance(error, dict):
        for field in ("type", "code"):
            if str(error.get(field)).lower() in _CONTEXT_CODES:
                return {}
        error = error.get("message", "")
    message = str(error)
    limit = re.search(
        r"max_(?:completion_)?tokens.{0,120}?(?:\[\s*[0-9]+\s*,\s*([0-9]+)\s*\]|"
        r"(?:at most|less than or equal to|<=)\s*([0-9]+))",
        message, re.IGNORECASE,
    )
    if limit:
        return {"max_output_tokens": int(limit[1] or limit[2])}
    return {} if _CONTEXT_MESSAGE.search(message) else None


def apply_output_cap(payload: dict, limit: int) -> bool:
    """Apply a provider-reported cap only when it lowers the requested budget."""
    field = "max_completion_tokens" if "max_completion_tokens" in payload else "max_tokens"
    if 0 < limit < payload[field]:
        payload[field] = limit
        return True
    return False


def configure_request(payload: dict, provider: str | None, reasoning: str | None) -> None:
    if provider == "openai":
        payload["max_completion_tokens"] = payload.pop("max_tokens")
        payload.pop("temperature", None)
    if provider == "qwen" and reasoning != "none":
        # Qwen's JSON-object response format applies in non-thinking mode.
        payload.pop("response_format", None)
    if not reasoning:
        return
    if provider == "deepseek" and reasoning == "none":
        payload["thinking"] = {"type": "disabled"}
    elif provider in {"openai", "deepseek"}:
        payload["reasoning_effort"] = reasoning
    elif provider == "glm":
        payload["thinking"] = {"type": "disabled" if reasoning == "none" else "enabled"}
    elif provider == "qwen":
        payload["enable_thinking"] = reasoning != "none"
        if reasoning not in {"none", "enabled"}:
            payload["reasoning_effort"] = reasoning
