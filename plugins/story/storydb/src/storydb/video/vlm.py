"""P4：单镜视觉证据（GLM-4.6V-Flash，OpenAI 兼容）。"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
import urllib.error
import urllib.request
from dataclasses import replace
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..errors import LLMContextError, LLMOutputError, LLMRequestError
from ..llm.request_options import apply_output_cap, configure_request, context_error_details, output_budget
from .models import CharacterMention, ShotEvidence

logger = logging.getLogger("storydb.video")

DEFAULT_BASE_URL = "https://open.bigmodel.cn/api/paas/v4"
DEFAULT_MODEL = "glm-4.6v-flash"

class VLMError(LLMRequestError):
    pass


class VLMRateLimitError(VLMError):
    code = "E_VLM_RATE_LIMIT"


def _rate_limit(error: urllib.error.HTTPError, raw: bytes) -> VLMRateLimitError:
    details: dict[str, Any] = {"status": 429, "retryable": True}
    try:
        body = json.loads(raw)
        code = str(body["error"].get("code", ""))
        if re.fullmatch(r"[0-9]{1,8}", code):
            details["provider_code"] = code
    except (ValueError, TypeError, KeyError, AttributeError):
        pass
    after = error.headers.get("Retry-After") if error.headers else None
    if after:
        try:
            details["retry_after"] = max(0, int(after)) if after.isdecimal() else max(
                0, int((parsedate_to_datetime(after).replace(tzinfo=timezone.utc) - datetime.now(timezone.utc)).total_seconds() + 1)
            )
        except (TypeError, ValueError, OverflowError):
            pass
    return VLMRateLimitError("视觉模型暂时限流（HTTP 429）", details=details)


class GLMClient:
    def __init__(
        self,
        api_key: str,
        *,
        base_url: str = DEFAULT_BASE_URL,
        model: str = DEFAULT_MODEL,
        models: Sequence[str] | None = None,
        provider: str | None = None,
        reasoning: str | None = None,
        context_tokens: int | None = None,
        max_output_tokens: int | None = None,
        timeout_sec: float = 120.0,
        max_retries: int = 3,
    ):
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.provider = provider
        self.reasoning = reasoning
        self.context_tokens = context_tokens
        self.max_output_tokens = max_output_tokens
        self.models = list(models) if models else [model]
        self.timeout_sec = timeout_sec
        self.max_retries = max_retries
        self._response = threading.local()

    @property
    def last_model(self) -> str:
        return getattr(self._response, "model", self.model)

    @property
    def last_usage(self) -> dict[str, Any]:
        return getattr(self._response, "usage", {})

    @property
    def last_finish_reason(self) -> str:
        return getattr(self._response, "finish_reason", "stop")

    @property
    def last_max_tokens(self) -> int | None:
        return getattr(self._response, "max_tokens", None)

    def _post(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            self.base_url if self.base_url.endswith("/chat/completions") else f"{self.base_url}/chat/completions",
            data=body,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.api_key}",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout_sec) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            with exc:
                raw = exc.read(16384) if exc.code in {400, 413, 422, 429} else b""
            if exc.code == 429:
                raise _rate_limit(exc, raw) from exc
            limits = context_error_details(raw) if raw else None
            if limits is not None or exc.code == 413:
                raise LLMContextError("视觉模型请求超出长度限制", details={"status": exc.code, **(limits or {})}) from exc
            raise VLMError(
                f"VLM HTTP {exc.code}",
                details={"status": exc.code, "retryable": exc.code in {429, 500, 502, 503, 504}},
            ) from exc
        except (ValueError, UnicodeDecodeError) as exc:
            raise LLMOutputError("视觉模型响应无法解析为 JSON", details={"regenerate": True}) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise VLMError("VLM 请求失败", details={"error": type(exc).__name__, "retryable": True}) from exc

    def chat(
        self, messages: list[Mapping[str, Any]], *, max_tokens: int = 1600, temperature: float = 0.2,
        structured_retry: bool = False,
        retry_rate_limits: bool = True, json_mode: bool = False,
    ) -> str:
        last: VLMError | None = None
        for model in self.models:
            cap = min(self.max_output_tokens or max_tokens, 1024) if model == "glm-4v-flash" else self.max_output_tokens
            payload = {
                "model": model,
                "messages": messages,
                "temperature": temperature,
                "max_tokens": output_budget(messages, max_tokens, max_output_tokens=cap, context_tokens=self.context_tokens),
            }
            official = self.provider in {None, "glm"} and self.base_url == DEFAULT_BASE_URL
            if official and not self.reasoning and model.lower().startswith(("glm-4.6v", "glm-4.1v")):
                payload["thinking"] = {"type": "disabled"}
            if official and json_mode and model.lower().startswith("glm-4.6v"):
                payload["response_format"] = {"type": "json_object"}
            provider = self.provider or ("glm" if self.base_url == DEFAULT_BASE_URL else None)
            reasoning = "none" if structured_retry and provider in {"deepseek", "glm", "qwen", "openai"} else self.reasoning
            configure_request(payload, provider, reasoning)
            for attempt in range(self.max_retries + 1):
                try:
                    try:
                        data = self._post(payload)
                    except LLMContextError as exc:
                        if not apply_output_cap(payload, exc.details.get("max_output_tokens", 0)):
                            raise
                        data = self._post(payload)
                    if isinstance(data, dict) and "error" in data:
                        limits = context_error_details(data)
                        if limits is not None:
                            raise LLMContextError("视觉模型请求超出长度限制", details=limits)
                    choices = data.get("choices") if isinstance(data, dict) else None
                    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
                        raise LLMOutputError("视觉模型响应缺少 choices", details={"regenerate": True})
                    message = choices[0].get("message")
                    if not isinstance(message, dict):
                        raise LLMOutputError("视觉模型响应缺少 message", details={"regenerate": True})
                    content = message.get("content")
                    if isinstance(content, list):
                        content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
                    self._response.model = model
                    self._response.usage = dict(data.get("usage") or {})
                    self._response.finish_reason = str(choices[0].get("finish_reason") or "stop")
                    self._response.max_tokens = payload.get("max_completion_tokens", payload.get("max_tokens"))
                    return str(content or "")
                except VLMError as exc:
                    last = exc
                    status = exc.details.get("status")
                    if status == 429 and model != self.models[-1]:
                        logger.info("GLM %s 拥堵（429），换模型", model)
                        break
                    delay = min(5 * (2 ** attempt), 45) + attempt
                    if status == 429:
                        delay = max(delay, exc.details.get("retry_after", 0))
                        if not retry_rate_limits or delay > 60:
                            raise
                    if not exc.details.get("retryable") or attempt >= self.max_retries:
                        raise
                    time.sleep(delay)
        raise last or VLMError("VLM 调用失败")

    def shot_evidence(self, keyframe: str, *, duration_ms: int, dialogue: str) -> ShotEvidence:
        from ..extract.runner import TaskRunner
        from ..llm.glm import GLMLLM
        from ..prompts import PromptRegistry
        from ..types import VideoBuildOptions
        from .semantics import shot_evidence

        runner = TaskRunner(GLMLLM(self), PromptRegistry(), VideoBuildOptions())
        evidence = shot_evidence(runner, Path(keyframe), duration_ms=duration_ms, dialogue=dialogue)
        return replace(evidence, raw={**evidence.raw, "_model": self.last_model})


def evidence_from_json(data: Mapping[str, Any]) -> ShotEvidence:
    def appearance(value):
        if isinstance(value, Mapping):
            return {str(key): str(detail) for key, detail in value.items() if detail}
        return {"描述": value.strip()} if isinstance(value, str) and value.strip() else {}

    characters = []
    for item in data.get("characters") or []:
        if not isinstance(item, Mapping):
            continue
        characters.append(
            CharacterMention(
                name=str(item.get("name") or "").strip(),
                appearance=appearance(item.get("appearance")),
                emotion=str(item.get("emotion") or "").strip(),
            )
        )
    location = data.get("location") or {}
    if not isinstance(location, Mapping):
        location = {}
    return ShotEvidence(
        shot_size=_enum(data.get("shot_size"), {"特写", "近景", "中景", "远景"}),
        camera_angle=_enum(data.get("camera_angle"), {"平", "俯", "仰"}),
        camera_pos=_optional(data.get("camera_pos")),
        camera_mov=_enum(data.get("camera_mov"), {"定", "拉", "推"}),
        camera_zoom=_optional(data.get("camera_zoom")),
        effect=_optional(data.get("effect")),
        description=str(data.get("description") or "").strip(),
        characters=tuple(characters),
        location=appearance(location.get("appearance")),
        location_name=str(location.get("name") or "").strip(),
        raw=dict(data),
    )


def parse_json(text: str) -> dict[str, Any]:
    cleaned = re.sub(r"<think.*?</think\s*>", "", text, flags=re.S).strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```[a-zA-Z]*\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        value = json.loads(cleaned)
    except json.JSONDecodeError:
        start, end = cleaned.find("{"), cleaned.rfind("}")
        if start < 0 or end <= start:
            raise VLMError("模型输出不是 JSON", details={"text": text[:300]})
        try:
            value = json.loads(cleaned[start:end + 1])
        except json.JSONDecodeError as exc:
            raise VLMError("模型输出 JSON 解析失败", details={"text": text[:300]}) from exc
    if not isinstance(value, dict):
        raise VLMError("模型输出不是对象", details={"text": text[:300]})
    return value


def _enum(value: Any, allowed: set[str]) -> str | None:
    text = str(value or "").strip()
    return text if text in allowed else None


def _optional(value: Any) -> str | None:
    text = str(value or "").strip()
    return text or None
