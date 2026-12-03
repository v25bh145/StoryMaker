"""把异常翻译成宿主能直接渲染的错误体。

错误码是契约的一部分（宿主按 code 分支），所以这里给一张显式映射，
而不是把类名透出去：类会改名，code 不会。
"""
from __future__ import annotations

from typing import Any

from ..errors import (
    ConfigError,
    LLMRequestError,
    PromptError,
    SchemaError,
    SourceError,
    StoryDBError,
    ValidationError,
)

FALLBACK_CODES: tuple[tuple[type[BaseException], str], ...] = (
    (SourceError, "E_SOURCE"),
    (SchemaError, "E_SCHEMA"),
    (ConfigError, "E_CONFIG"),
    (PromptError, "E_PROMPT"),
    (LLMRequestError, "E_LLM_REQUEST"),
    (ValidationError, "E_INVALID"),
)


def error_code(exc: BaseException) -> str:
    code = getattr(exc, "code", None)
    if isinstance(code, str) and code:
        return code
    for kind, fallback in FALLBACK_CODES:
        if isinstance(exc, kind):
            return fallback
    return "E_INTERNAL" if isinstance(exc, Exception) else "E_UNKNOWN"


def error_payload(exc: BaseException) -> dict[str, Any]:
    details = getattr(exc, "details", None)
    payload: dict[str, Any] = {
        "code": error_code(exc),
        "message": str(exc) or type(exc).__name__,
    }
    if isinstance(details, dict) and details:
        payload["details"] = details
    return {"ok": False, "error": payload}


def is_client_error(exc: BaseException) -> bool:
    return isinstance(exc, (StoryDBError,)) and error_code(exc) not in {"E_INTERNAL"}
