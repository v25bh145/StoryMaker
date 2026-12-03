"""LLM 适配器契约。"""
from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import Any, Mapping, Protocol

from ..types import Usage


@dataclass(frozen=True)
class Attachment:
    """一次多模态调用的图片附件；指纹只用 sha256，不把 base64 写进 journal。"""

    media_type: str
    data: bytes
    name: str = ""

    @property
    def sha256(self) -> str:
        return hashlib.sha256(self.data).hexdigest()

    def data_url(self) -> str:
        import base64

        encoded = base64.b64encode(self.data).decode("ascii")
        return f"data:{self.media_type};base64,{encoded}"


@dataclass(frozen=True)
class LLMRequest:
    task: str
    messages: tuple[Mapping[str, Any], ...]
    schema: Mapping[str, Any] | None = None
    temperature: float | None = None
    max_tokens: int | None = None
    json_mode: bool = True
    timeout_sec: float | None = None
    structured_retry: bool = False

    def __post_init__(self) -> None:
        object.__setattr__(self, "messages", tuple(dict(message) for message in self.messages))


@dataclass(frozen=True)
class LLMResponse:
    text: str
    usage: Usage = field(default_factory=Usage)
    model: str = ""
    tier: str = ""
    task: str = ""
    finish_reason: str = ""
    max_tokens: int | None = None


class LLM(Protocol):
    def complete(self, request: LLMRequest) -> LLMResponse:
        ...


__all__ = ["Attachment", "LLM", "LLMRequest", "LLMResponse"]
