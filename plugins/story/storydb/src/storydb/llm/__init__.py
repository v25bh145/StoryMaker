"""LLM 入口：契约、默认 DeepSeek 适配器与测试 Fake。"""
from __future__ import annotations

from .base import Attachment, LLM, LLMRequest, LLMResponse
from .deepseek import DeepSeekLLM
from .fake import FakeLLM
from .glm import GLMLLM


def require_llm(llm: LLM | None) -> LLM:
    if llm is None:
        from ..errors import LLMRequestError

        raise LLMRequestError("请通过接口提供 LLM 配置")
    return llm


__all__ = [
    "Attachment",
    "LLM",
    "LLMRequest",
    "LLMResponse",
    "DeepSeekLLM",
    "FakeLLM",
    "GLMLLM",
    "require_llm",
]
