"""测试用 LLM：按 task 队列返回，不触网。"""
from __future__ import annotations

import json
from typing import Any, Mapping, Sequence

from ..errors import LLMError
from ..types import Usage
from .base import LLMRequest, LLMResponse

ResponseItem = Any


class FakeLLM:
    def __init__(
        self,
        responses: Mapping[str, Sequence[ResponseItem]] | None = None,
        *,
        max_tokens: int | None = None,
        context_tokens: int = 128000,
    ):
        self._responses: dict[str, list[ResponseItem]] = {}
        if responses:
            for task, items in responses.items():
                self.queue(task, items)
        self.calls: list[LLMRequest] = []
        self.max_tokens = max_tokens
        self.context_tokens = context_tokens

    def context_tokens_for(self, task: str) -> int:
        return self.context_tokens

    def max_tokens_for(self, task: str) -> int | None:
        return self.max_tokens

    def cache_key(self, task: str) -> dict[str, Any]:
        return {"model": "fake", "max_tokens": self.max_tokens, "context_tokens": self.context_tokens}

    def queue(self, task: str, items: Sequence[ResponseItem] | ResponseItem) -> "FakeLLM":
        if isinstance(items, (str, bytes, dict, LLMResponse)) or callable(items):
            values = [items]
        else:
            values = list(items)
        self._responses.setdefault(task, []).extend(values)
        return self

    def complete(self, request: LLMRequest) -> LLMResponse:
        self.calls.append(request)
        queue = self._responses.get(request.task)
        if not queue:
            raise LLMError(
                f"FakeLLM 没有为 task={request.task!r} 排队响应",
                details={"task": request.task, "queued": sorted(self._responses)},
            )
        item = queue.pop(0)
        if callable(item):
            item = item(request)
        if isinstance(item, BaseException):
            raise item
        if isinstance(item, LLMResponse):
            return item
        if isinstance(item, str):
            text = item
        elif isinstance(item, (dict, list)):
            text = json.dumps(item, ensure_ascii=False)
        else:
            raise LLMError(
                f"FakeLLM 无法把 {type(item).__name__} 转成 LLMResponse",
                details={"task": request.task},
            )
        return LLMResponse(
            text=text,
            usage=Usage(calls=1),
            model="fake",
            tier="fake",
            task=request.task,
        )

    def requests_for(self, task: str) -> list[LLMRequest]:
        return [request for request in self.calls if request.task == task]


__all__ = ["FakeLLM"]
