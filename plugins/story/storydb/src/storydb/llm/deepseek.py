"""DeepSeek（OpenAI 兼容）HTTP 适配器。"""
from __future__ import annotations

import http.client
import json
import random
import ssl
import time
import urllib.error
import urllib.request
from dataclasses import replace
from pathlib import Path
from typing import Any, Callable, Mapping

from ..config import AppConfig, TierConfig, load_config
from ..errors import ConfigError, LLMContextError, LLMOutputError, LLMRequestError
from ..types import Usage
from .base import LLMRequest, LLMResponse
from .request_options import apply_output_cap, configure_request, context_error_details, output_budget

_TEMPLATE_STORY_TASKS = {"template.instantiate", "template.diagnose"}
_DEEPSEEK_LONG_OUTPUT_MODELS = {"deepseek-flash", "deepseek-v4-pro"}
_TEMPLATE_OUTPUT_TOKENS = 65_536
_TEMPLATE_TIMEOUT_SEC = 600


class DeepSeekLLM:
    """最小同步适配器：POST ``{base_url}/chat/completions``。"""

    def __init__(
        self,
        config: AppConfig | None = None,
        *,
        profile: str | None = None,
        api_key: str | None = None,
        base_url: str | None = None,
        model: str | None = None,
        provider: str | None = None,
        reasoning: str | None = None,
        context_tokens: int | None = None,
        max_output_tokens: int | None = None,
        timeout_sec: float | None = None,
        max_retries: int | None = None,
        sleep: Callable[[float], None] = time.sleep,
    ):
        if config is None and not (base_url and model and api_key):
            raise ConfigError("请提供 LLM 地址、模型和密钥，或显式提供 AppConfig")
        # The packaged profile supplies token budgets and task tiers. The caller supplies the endpoint and credentials.
        self.config = config if config is not None else load_config(environ={})
        self.profile_name = profile or self.config.default_profile
        self.profile = self.config.profile(self.profile_name)
        self.api_key = api_key if api_key is not None else self.profile.api_key
        self.base_url = (base_url or self.profile.base_url).rstrip("/")
        self.model_override = model
        self.provider = provider
        self.reasoning = reasoning
        self.context_tokens = context_tokens
        self.max_output_tokens = max_output_tokens
        self._timeout_overridden = timeout_sec is not None
        self.timeout_sec = float(
            timeout_sec if timeout_sec is not None else self.profile.timeout_sec
        )
        self.max_retries = int(
            max_retries if max_retries is not None else self.profile.max_retries
        )
        self.sleep = sleep
        self._tls_context = ssl.create_default_context()

    @classmethod
    def from_config(cls, path: str | Path, **kwargs: Any) -> "DeepSeekLLM":
        return cls(load_config(path), **kwargs)

    def _tier(self, task: str) -> tuple[str, TierConfig]:
        name = self.config.tier_for(task)
        try:
            return name, self.profile.tiers[name]
        except KeyError as exc:
            raise LLMRequestError(
                f"任务 {task} 指向不存在的 tier: {name}",
                details={"task": task, "tier": name},
            ) from exc

    def max_tokens_for(self, task: str) -> int | None:
        """返回任务实际使用的输出 token 上限；配置缺失时返回 None。"""
        try:
            _, tier = self._tier(task)
        except LLMRequestError:
            return None
        return self._output_limit(task, tier)

    def _long_template_request(self, task: str, tier: TierConfig) -> bool:
        return (
            task in _TEMPLATE_STORY_TASKS
            and self._url() == "https://api.deepseek.com/chat/completions"
            and (self.model_override or tier.model) in _DEEPSEEK_LONG_OUTPUT_MODELS
        )

    def _output_limit(self, task: str, tier: TierConfig) -> int:
        target = max(tier.max_tokens, _TEMPLATE_OUTPUT_TOKENS) if self._long_template_request(task, tier) else tier.max_tokens
        return min(target, self.max_output_tokens) if self.max_output_tokens else target

    def context_tokens_for(self, task: str) -> int:
        """返回任务所在 tier 的上下文预算；配置缺失时回退 128K。"""
        if self.context_tokens is not None:
            return self.context_tokens
        try:
            _, tier = self._tier(task)
        except LLMRequestError:
            return 128000
        return int(tier.context_tokens or 128000)

    def cache_key(self, task: str) -> dict[str, Any]:
        """返回会影响模型输出的配置；缓存指纹用它判断是否还能复用。"""
        tier_name, tier = self._tier(task)
        return {
            "profile": self.profile_name,
            "model": self.model_override or tier.model,
            "tier": tier_name,
            "temperature": tier.temperature,
            "max_tokens": self._output_limit(task, tier),
            "context_tokens": self.context_tokens_for(task),
            "max_output_tokens": self.max_output_tokens,
            "base_url": self.base_url,
            "provider": self.provider,
            "reasoning": self.reasoning,
        }

    def _url(self) -> str:
        if self.base_url.endswith("/chat/completions"):
            return self.base_url
        return f"{self.base_url}/chat/completions"

    def complete(self, request: LLMRequest) -> LLMResponse:
        if not self.api_key:
            raise LLMRequestError(
                "未配置 LLM API key；请配置模型密钥",
                details={"profile": self.profile_name, "task": request.task, "retryable": False},
            )

        tier_name, tier = self._tier(request.task)
        model = self.model_override or tier.model
        temperature = tier.temperature if request.temperature is None else request.temperature
        long_template = self._long_template_request(request.task, tier)
        max_tokens = output_budget(
            request.messages, request.max_tokens or self._output_limit(request.task, tier),
            max_output_tokens=self.max_output_tokens, context_tokens=self.context_tokens_for(request.task),
        )
        timeout = self.timeout_sec if request.timeout_sec is None else request.timeout_sec
        if long_template and request.timeout_sec is None and not self._timeout_overridden:
            timeout = max(timeout, _TEMPLATE_TIMEOUT_SEC)

        payload: dict[str, Any] = {
            "model": model,
            "messages": [dict(message) for message in request.messages],
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": False,
        }
        if request.json_mode:
            payload["response_format"] = {"type": "json_object"}

        provider, reasoning = self.provider, self.reasoning
        if long_template:
            provider = "deepseek"
            reasoning = reasoning or "none"
        elif provider is None and self.base_url == "https://api.deepseek.com" and model == "deepseek-flash":
            provider = "deepseek"
            reasoning = reasoning or ("high" if tier_name == "deep" else "none")
        if request.task in {"continuity.review", "story.seed", "story.opening"} and self._url() == "https://api.deepseek.com/chat/completions":
            provider = "deepseek"
            reasoning = "none"
        if request.structured_retry:
            if self._url() == "https://api.deepseek.com/chat/completions":
                provider = "deepseek"
            if provider in {"deepseek", "glm", "qwen"}:
                reasoning = "none"
            if not request.json_mode and provider == "openai":
                reasoning = "none"
        configure_request(payload, provider, reasoning)
        # A stalled first connection otherwise holds up every other completed
        # partition for the profile timeout (normally four minutes). Keep the
        # configured timeout on the final attempt and on long-form generation.
        fast_import = (not self._timeout_overridden and request.timeout_sec is None
                       and reasoning == "none" and provider == "deepseek"
                       and request.task.startswith(("extract.", "judge.", "merge.", "video.")))
        last_error: LLMRequestError | None = None
        for attempt in range(self.max_retries + 1):
            try:
                try:
                    attempt_timeout = min(timeout, 25 + 10 * attempt) if fast_import and attempt < self.max_retries else timeout
                    body = self._post(self._url(), payload, attempt_timeout)
                except LLMContextError as exc:
                    if not apply_output_cap(payload, exc.details.get("max_output_tokens", 0)):
                        raise
                    body = self._post(self._url(), payload, timeout)
                response = self._parse(body, model=model, tier=tier_name, task=request.task)
                return replace(response, max_tokens=payload.get("max_completion_tokens", payload.get("max_tokens")))
            except LLMRequestError as exc:
                last_error = exc
                if not exc.details.get("retryable") or attempt >= self.max_retries:
                    raise
                delay = min(2 ** attempt, 8)
                if exc.details.get("status") == 429:
                    # Prevent a whole partition pool from retrying simultaneously.
                    delay = max(delay, exc.details.get("retry_after", 0)) + random.uniform(0, delay)
                self.sleep(delay)
            except LLMOutputError:
                raise
        raise last_error or LLMRequestError("LLM 请求失败", details={"task": request.task})

    def _post(self, url: str, payload: Mapping[str, Any], timeout: float) -> dict[str, Any]:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            url,
            data=data,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.api_key}",
            },
        )
        deadline = time.monotonic() + timeout
        try:
            with urllib.request.urlopen(request, timeout=timeout, context=self._tls_context) as response:
                # Non-streaming endpoints can send whitespace keepalives. A socket
                # inactivity timeout alone never expires on such a connection.
                if isinstance(response, http.client.HTTPResponse):
                    raw = bytearray()
                    while chunk := response.read1(65536):
                        raw.extend(chunk)
                        if time.monotonic() >= deadline:
                            raise TimeoutError()
                else:
                    raw = response.read()
        except urllib.error.HTTPError as exc:
            status = int(exc.code)
            with exc:
                limits = context_error_details(exc.read(16384)) if status in {400, 413, 422} else None
            if limits is not None or status == 413:
                raise LLMContextError("模型请求超出长度限制", details={"status": status, **(limits or {})}) from exc
            retryable = status == 429 or 500 <= status < 600
            details = {"status": status, "retryable": retryable}
            after = exc.headers.get("Retry-After", "") if exc.headers else ""
            if status == 429 and after.isdecimal():
                details["retry_after"] = int(after)
            message = {
                402: "模型服务余额不足，请充值或更换模型后重试",
                429: "模型服务持续限流，请稍后重试",
            }.get(status, "LLM 请求失败")
            raise LLMRequestError(f"{message}（HTTP {status}）", details=details) from exc
        except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as exc:
            raise LLMRequestError(
                "LLM 网络请求失败",
                details={"retryable": True, "error": type(exc).__name__},
            ) from exc

        try:
            body = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise LLMOutputError(
                "LLM 返回的不是合法 JSON",
                details={"error": type(exc).__name__},
            ) from exc
        if not isinstance(body, dict):
            raise LLMOutputError("LLM 返回的 JSON 根不是 object")
        if "error" in body:
            limits = context_error_details(body)
            if limits is not None:
                raise LLMContextError("模型请求超出长度限制", details=limits)
            raise LLMRequestError(
                "LLM 服务返回错误",
                details={"retryable": False},
            )
        return body

    @staticmethod
    def _parse(body: Mapping[str, Any], *, model: str, tier: str, task: str) -> LLMResponse:
        try:
            choice = body["choices"][0]  # type: ignore[index]
            message = choice["message"]
            if not isinstance(message, Mapping):
                raise TypeError("message")
            content = message.get("content")
        except (KeyError, IndexError, TypeError) as exc:
            raise LLMOutputError(
                "LLM 响应缺少 choices[0].message",
                details={"task": task},
            ) from exc
        if content is not None and not isinstance(content, str):
            raise LLMOutputError(
                "LLM 响应 content 不是字符串",
                details={"task": task, "type": type(content).__name__},
            )
        finish_reason = str(choice.get("finish_reason") or "")
        raw_usage = body.get("usage") or {}
        usage = Usage(
            prompt_tokens=int(raw_usage.get("prompt_tokens", 0) or 0),
            completion_tokens=int(raw_usage.get("completion_tokens", 0) or 0),
            total_tokens=int(raw_usage.get("total_tokens", 0) or 0),
            calls=1,
        )
        return LLMResponse(
            text=content or "",
            usage=usage,
            model=model,
            tier=tier,
            task=task,
            finish_reason=finish_reason,
        )


__all__ = ["DeepSeekLLM"]
