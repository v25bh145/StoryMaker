"""GLM（智谱多模态）适配器：把 GLMClient 接进 TaskRunner 的 LLM 契约。"""

from __future__ import annotations

from typing import Any

from ..types import Usage
from .base import LLMRequest, LLMResponse


class GLMLLM:
    def __init__(self, client: Any, *, tier: str = "standard", retry_rate_limits: bool = True):
        self.client = client
        self.tier = tier
        self.retry_rate_limits = retry_rate_limits

    def cache_key(self, task: str) -> dict[str, Any]:
        return {
            "provider": getattr(self.client, "provider", None) or "glm",
            "reasoning": getattr(self.client, "reasoning", None),
            "model": self.client.model,
            "base_url": self.client.base_url,
            "task": task,
        }

    def max_tokens_for(self, task: str) -> int:
        return 2000

    def complete(self, request: LLMRequest) -> LLMResponse:
        messages = [dict(message) for message in request.messages]
        text = self.client.chat(
            messages,
            max_tokens=request.max_tokens or 2000,
            temperature=request.temperature if request.temperature is not None else 0.2,
            **({"structured_retry": True} if request.structured_retry else {}),
            **({"retry_rate_limits": False} if not self.retry_rate_limits else {}),
        )
        raw = self.client.last_usage
        usage = Usage(
            prompt_tokens=int(raw.get("prompt_tokens") or 0),
            completion_tokens=int(raw.get("completion_tokens") or 0),
            total_tokens=int(raw.get("total_tokens") or 0),
            calls=1,
        )
        return LLMResponse(
            text=text,
            usage=usage,
            model=self.client.last_model,
            tier=self.tier,
            task=request.task,
            finish_reason=self.client.last_finish_reason,
        )
