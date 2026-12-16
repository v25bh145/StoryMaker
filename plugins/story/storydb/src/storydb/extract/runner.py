"""LLM 任务执行器：取 prompt、发请求、解析 JSON、按 schema 校验、有限修复。"""
from __future__ import annotations

import hashlib
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import logging
import os
import re
import threading
import time
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Mapping, Sequence, TypeVar

from ..errors import LLMContextError, LLMError, LLMOutputError, PromptError, ValidationError
from ..llm.base import Attachment, LLM, LLMRequest, LLMResponse
from ..prompts import PromptRegistry
from ..serve import observe
from ..types import BuildOptions, Usage
from .journal import CallContext, CallJournal, call_fingerprint

logger = logging.getLogger("storydb.llm")

_REASONING_PREFIX = re.compile(r"^<think>.*?</think>\s*", re.IGNORECASE | re.DOTALL)
_JSON_FENCE = re.compile(r"^```(?:json)?[ \t]*\r?\n(.*?)^```[ \t]*\r?$", re.IGNORECASE | re.DOTALL | re.MULTILINE)
_JSON_START = re.compile(r'\{(?=\s*["}])|\[(?=\s*(?:[\[\]{"\-0-9]|true|false|null))')
_MAX_CONTINUATIONS = 8
_TRUNCATED = {"length", "max_tokens", "max_output_tokens", "model_context_window_exceeded"}
_CONTINUE = (
    "上一个输出被截断。把上一条 assistant 消息视为已经保存的 JSON 前缀，"
    "从最后一个字符后接着写，只返回余下的原始字符（也可能从字符串或数值中间开始）。"
    "不要重复已输出的任何字符，不要重新打开 JSON，不要加解释或 Markdown 围栏。"
)


def _join_continuation(prefix: str, suffix: str) -> str:
    fence = _JSON_FENCE.fullmatch(suffix.strip())
    if fence:
        suffix = fence[1]
    if suffix.lstrip().startswith(prefix.lstrip()):
        return prefix + suffix.lstrip()[len(prefix.lstrip()):]
    # Remove a substantial exact overlap without consuming repeated JSON punctuation.
    for size in range(min(2048, len(prefix), len(suffix)), 11, -1):
        if prefix.endswith(suffix[:size]):
            return prefix + suffix[size:]
    return prefix + suffix


def parse_json_text(text: str) -> Any:
    """从模型输出中取出一个 JSON 值；允许 Markdown 代码围栏与前后废话。"""
    stripped = _REASONING_PREFIX.sub("", text.lstrip("\ufeff").strip())
    if not stripped:
        raise ValueError("模型未返回最终 JSON 内容")
    if stripped.lower().startswith("<think>"):
        raise ValueError("模型只返回了推理内容，未返回最终 JSON")
    try:
        return json.loads(stripped)
    except json.JSONDecodeError:
        pass

    # 如果前面就是 JSON，后续的括号可能属于同一个对象，不能从内部重新开始。
    if stripped.startswith("{") or _JSON_START.match(stripped):
        return json.JSONDecoder().raw_decode(stripped)[0]
    for fence in _JSON_FENCE.finditer(stripped):
        candidate = fence[1].strip()
        if candidate.startswith(("{", "[")):
            return json.loads(candidate)
    start = _JSON_START.search(stripped)
    if start is None:
        raise ValueError("输出中没有 JSON object/array")
    return json.JSONDecoder().raw_decode(stripped, start.start())[0]


def _validate(data: Any, schema: Mapping[str, Any]) -> None:
    try:
        from jsonschema import Draft202012Validator
    except ImportError as exc:  # pragma: no cover - 安装依赖后不会发生
        raise PromptError("需要 jsonschema 才能校验 LLM 输出") from exc
    errors = []
    seen = set()
    for error in Draft202012Validator(schema).iter_errors(data):
        structural_path = tuple("[]" if isinstance(part, int) else part for part in error.absolute_path)
        message = error.message
        if error.validator in {"maxItems", "minItems"}:
            limit = "最多" if error.validator == "maxItems" else "至少"
            message = f"{limit} {error.validator_value} 项，实际 {len(error.instance)} 项"
        signature = (structural_path, message)
        if signature in seen:
            continue
        seen.add(signature)
        path = ".".join(str(part) for part in error.absolute_path) or "<root>"
        errors.append(f"{path}: {message[:320]}")
        if len(errors) == 8:
            break
    if errors:
        raise ValueError("；".join(errors))


def _required_fields(schema: Mapping[str, Any], path: str = "$") -> dict[str, list[str]]:
    fields = {}
    if schema.get("required"):
        fields[path] = schema["required"]
    for name, child in schema.get("properties", {}).items():
        if isinstance(child, dict):
            fields.update(_required_fields(child, f"{path}.{name}"))
    if isinstance(schema.get("items"), dict):
        fields.update(_required_fields(schema["items"], f"{path}[]"))
    return fields


@dataclass
class TaskRunner:
    llm: LLM
    prompts: PromptRegistry
    options: BuildOptions
    usage: Usage = Usage()
    prompt_versions: dict[str, int] | None = None
    journal: CallJournal | None = None
    cache_hits: int = 0
    cache_misses: int = 0
    # 并发 fan-out 时多个线程共用同一个 runner，记账必须串行化。
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False)

    def __post_init__(self) -> None:
        if self.prompt_versions is None:
            self.prompt_versions = {}
        if self.journal is None and (checkpoint := os.environ.get("STORYDB_JOB_CHECKPOINT")):
            self.journal = CallJournal(checkpoint)

    def run(
        self,
        task: str,
        payload: Mapping[str, Any],
        *,
        scope: str = "",
        history: Sequence[Mapping[str, Any]] = (),
        validate: Callable[[dict[str, Any]], None] | None = None,
        normalize: Callable[[Any], Any] | None = None,
        max_tokens: int | None = None,
        images: Sequence[Attachment] = (),
        include_schema_requirements: bool = False,
        max_repair_output_chars: int | None = 24_000,
        retry_truncated: bool = True,
        continue_truncated: bool = True,
        compact_payload: Callable[[], Mapping[str, Any]] | None = None,
        recover_partial: Callable[[str], Any] | None = None,
        companion: str | None = None,
    ) -> dict[str, Any]:
        """跑一次任务；有 journal 时先查缓存，再决定是否真的调用模型。

        ``scope`` 是这次调用在流水线里的定位（如 ``partition=3``），只用于
        日志和单步重测，不改变缓存指纹。
        ``history`` 用于把外部校验错误附回去做修复轮（docs/11 §10.3-7）。
        ``validate`` 是领域校验：抛 ``ValueError`` 时与 schema 错误一样触发修复轮。
        ``normalize`` 将任务接受的输出变体转为 schema 要求的结构。
        ``max_repair_output_chars`` 限制修复请求回传的上一轮输出长度。
        ``retry_truncated`` 控制输出为空时是否重试。可切分输入的任务可关闭 ``continue_truncated``。
        ``compact_payload`` 只在上下文超限时调用，由业务决定可缩减的辅助输入。
        ``recover_partial`` 可恢复批次中的完整记录，由调用方重新请求缺失项。
        ``companion`` 将同一窗口的两项判定合并请求，并分别校验输出。
        """
        prompt = self.prompts.get(task)
        with self._lock:
            assert self.prompt_versions is not None
            self.prompt_versions[task] = prompt.version
            if companion:
                other = self.prompts.get(companion)
                self.prompt_versions[companion] = other.version
                prompt = replace(prompt, system=prompt.system + "\n" + other.system +
                                 "\n以上两项合并返回一个 JSON 对象，包含两项的所有数组。",
                                 schema={"type": "object", "allOf": [prompt.schema, other.schema]},
                                 hash=prompt.hash + other.hash)

        if task == "extract.beat_merge" and "pairs" in payload:
            prompt = replace(prompt, system=(
                '判断每组相邻两拍是否应合并。pairs 每行是 [序号,左拍摘要,右拍摘要]。'
                '只有拆断同一场景的连续动作时才合并。只输出 JSON {"indices":[需要合并的序号]}，没有则用空数组。'
            ), schema={"type": "object", "required": ["indices"], "properties": {
                "indices": {"type": "array", "items": {"type": "integer", "minimum": 0,
                                                       "maximum": len(payload["pairs"]) - 1}}}})
        if include_schema_requirements:
            payload = {**payload, "输出对象必填字段": _required_fields(prompt.schema)}
        restricted = payload.get("本次故事记忆", {}).get("scope", {}).get("view") in ("character", "reader")
        instructions = "" if restricted else observe.job_skills()
        user_content: Any = json.dumps(
            {**payload, "用户选用的技能": instructions} if instructions else payload,
            ensure_ascii=False,
            separators=(",", ":"),
        )
        if images:
            parts: list[dict[str, Any]] = [{"type": "text", "text": user_content}]
            parts.extend(
                {"type": "image_url", "image_url": {"url": attachment.data_url()}}
                for attachment in images
            )
            user_content = parts
        system = prompt.system
        if getattr(self.options, "compact_import", False):
            if task in {"extract.parse", "video.entities"}:
                from .compact import PARSE_PROMPT, VIDEO_ENTITIES_PROMPT
                system = PARSE_PROMPT if task == "extract.parse" else VIDEO_ENTITIES_PROMPT
            elif task == "video.shot_batch":
                from .compact import SHOT_PROMPT
                system = SHOT_PROMPT
            elif task.startswith("judge."):
                from .compact import judgment_instructions
                system += judgment_instructions(prompt.schema)
            elif task == "video.scene_attributes":
                system += "\nshots 各行依次为画面、人物、地点、景别。"
            else:
                system += "\n用紧凑 JSON，描述用短句，只输出有证据的变化，省略无依据的可选字段。"
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": system},
            {"role": "user", "content": user_content},
        ]
        messages.extend({"role": str(m["role"]), "content": m["content"]} for m in history)
        ctx = self._context(task, scope, prompt, messages, max_tokens=max_tokens)
        forced = self._is_retest(task, scope)

        if self.journal is not None:
            if forced:
                self.journal.invalidate(ctx)
            elif getattr(self.options, "reuse_cache", True):
                cached = self.journal.load(ctx)
                if cached is not None:
                    try:
                        if normalize is not None:
                            cached = normalize(cached)
                        _validate(cached, prompt.schema)
                        if validate is not None:
                            validate(cached)
                    except (ValueError, ValidationError):
                        self.journal.invalidate(ctx)
                        cached = None
                if cached is not None:
                    with self._lock:
                        self.cache_hits += 1
                    self.journal.hit()
                    logger.info("llm %s cache=hit scope=%s", task, scope or "-")
                    observe.emit_call(task, scope, cached=True)
                    return cached
            self.journal.miss()
            with self._lock:
                self.cache_misses += 1

        base_messages = list(messages)
        continuation_base = base_messages
        last_error: Exception | None = None
        # A rejected joint request is retried as two smaller independently validated tasks.
        attempts = 1 if companion else max(0, self.options.max_repair_attempts) + 1
        output_limit = getattr(self.llm, "max_tokens_for", None)
        requested_tokens = max_tokens or (output_limit(task) if callable(output_limit) else None)
        retry_tokens = requested_tokens
        structured_retry = False
        repair = 0
        attempt = 0
        continuation_count = 0
        empty_retry = False
        prefix = ""
        while repair < attempts:
            attempt += 1
            started = time.monotonic()
            payload_chars = _text_chars(messages)
            logger.info(
                "llm %s start attempt=%d messages=%d chars=%d",
                task,
                attempt,
                len(messages),
                payload_chars,
            )
            # 一次真实调用 = 一个观测点；取消就在下一次 emit 处生效。
            observe.emit_call(task, scope, cached=False, attempt=attempt)
            chunk = response = None
            try:
                chunk = self._complete(
                    task, messages, retry_tokens, structured_retry=structured_retry, json_mode=not prefix,
                )
                response = replace(chunk, text=_join_continuation(prefix, chunk.text)) if prefix else chunk
                logger.info(
                    "llm %s done attempt=%d elapsed=%.1fs completion=%s finish=%s",
                    task,
                    attempt,
                    time.monotonic() - started,
                    response.usage.completion_tokens,
                    response.finish_reason or "stop",
                )
                data = self._decode(
                    response, prompt.schema, normalize=normalize,
                    output_limit=chunk.max_tokens or retry_tokens, recover_partial=recover_partial,
                )
                if not isinstance(data, dict):
                    raise LLMOutputError(
                        f"{task} 的输出必须是 JSON object",
                        details={"task": task, "attempt": attempt},
                    )
                if validate is not None:
                    validate(data)
            except LLMContextError as exc:
                if self.journal is not None:
                    self.journal.record_attempt(ctx, attempt, response=chunk, error=exc)
                last_error = exc
                if prefix:
                    break
                # Keep the original source and user instructions. A previous answer is optional.
                shorter = messages[:2] + [message for message in messages[2:] if message["role"] != "assistant"]
                repair += 1
                if repair >= attempts or len(shorter) == len(messages):
                    break
                messages = shorter
                retry_tokens = requested_tokens
                continue
            except (LLMOutputError, ValueError, ValidationError) as exc:
                if self.journal is not None:
                    self.journal.record_attempt(ctx, attempt, response=chunk, error=exc)
                if isinstance(exc, LLMOutputError):
                    last_error = exc
                    message = exc.message
                else:
                    message = str(exc)
                    findings = getattr(exc, "details", {}).get("findings") or ()
                    if findings:
                        message += "：" + "；".join(str(item) for item in findings[:8])
                    last_error = LLMOutputError(
                        message,
                        details={"task": task, "attempt": attempt},
                    )
                if last_error.details.get("finish_reason") == "length":
                    if not continue_truncated or response is None or continuation_count >= _MAX_CONTINUATIONS:
                        break
                    structured_retry = True
                    retry_tokens = response.max_tokens or retry_tokens
                    if not response.text.strip():
                        if not retry_truncated or empty_retry:
                            break
                        empty_retry = True
                        continue
                    if response.text == prefix:
                        break
                    if not prefix:
                        continuation_base = messages
                    prefix = response.text
                    continuation_count += 1
                    messages = [*continuation_base, {"role": "assistant", "content": prefix},
                                {"role": "user", "content": _CONTINUE}]
                    logger.info("llm %s output continuation=%d scope=%s", task, continuation_count, scope or "-")
                    continue
                repair += 1
                if repair >= attempts:
                    break
                logger.warning("llm %s attempt=%d output rejected: %.380s", task, attempt, message)
                if prefix:
                    # A corrupt prefix cannot be fixed by requesting a different suffix.
                    prefix = ""
                structured_retry |= bool(last_error.details.get("regenerate"))
                retry_tokens = requested_tokens
                messages = list(base_messages)
                regenerate = (
                    response is None
                    or last_error.details.get("regenerate")
                    or (max_repair_output_chars is not None and len(response.text) > max_repair_output_chars)
                )
                if regenerate:
                    instruction = "依据原始输入重新生成完整的 JSON object，保留所有必填字段，压缩重复描述。"
                else:
                    messages.append({"role": "assistant", "content": response.text})
                    instruction = "依据原始输入修正问题，确保引用指向有效记录或本次输出中已声明的对象。保留已有合法字段，只返回完整的单个 JSON object。"
                messages.append(
                    {
                        "role": "user",
                        "content": f"上一个输出不合法：{message[:2400]}。{instruction}",
                    }
                )
                continue
            except Exception as exc:
                if self.journal is not None:
                    self.journal.record_attempt(ctx, attempt, response=chunk, error=exc)
                    self.journal.save_failure(ctx, exc)
                raise
            if self.journal is not None:
                self.journal.record_attempt(ctx, attempt, response=chunk)
                self.journal.save_success(ctx, data)
            return data
        assert last_error is not None
        if self.journal is not None:
            self.journal.save_failure(ctx, last_error)
        if isinstance(last_error, LLMContextError) and compact_payload is not None:
            return self.run(
                task, compact_payload(), scope=f"{scope or task} compact", history=history,
                validate=validate, normalize=normalize, max_tokens=max_tokens, images=images,
                include_schema_requirements=include_schema_requirements,
                max_repair_output_chars=max_repair_output_chars, retry_truncated=retry_truncated,
                continue_truncated=continue_truncated,
            )
        raise last_error

    def _context(
        self,
        task: str,
        scope: str,
        prompt: Any,
        messages: Sequence[Mapping[str, Any]],
        *,
        max_tokens: int | None,
    ) -> CallContext:
        llm_key = self._llm_key(task)
        if max_tokens is not None:
            llm_key["request_max_tokens"] = max_tokens
        # 图片只入指纹（sha256），不把 base64 写进 journal 的 request.json。
        fingerprint_messages = _redact_images(messages)
        fingerprint = call_fingerprint(
            task=task,
            prompt_hash=prompt.hash,
            messages=fingerprint_messages,
            llm_key=llm_key,
            max_repair_attempts=self.options.max_repair_attempts,
        )
        return CallContext(
            task=task,
            scope=scope,
            fingerprint=fingerprint,
            messages=tuple(dict(message) for message in fingerprint_messages),
            prompt_version=prompt.version,
            prompt_hash=prompt.hash,
            llm_key=llm_key,
        )

    def _llm_key(self, task: str) -> dict[str, Any]:
        cache_key = getattr(self.llm, "cache_key", None)
        if callable(cache_key):
            try:
                value = cache_key(task)
                if isinstance(value, Mapping):
                    return dict(value)
            except Exception:
                logger.debug("LLM cache_key(%s) 失败，使用降级键", task, exc_info=True)
        max_tokens = getattr(self.llm, "max_tokens_for", None)
        return {
            "class": type(self.llm).__name__,
            "max_tokens": max_tokens(task) if callable(max_tokens) else None,
        }

    def _is_retest(self, task: str, scope: str) -> bool:
        # TaskRunner 也被 render/template/arrange 复用，它们没有缓存选项。
        target = getattr(self.options, "retest_task", None)
        if not target or target != task:
            return False
        wanted = getattr(self.options, "retest_scope", None)
        return not wanted or wanted == scope

    def _complete(
        self,
        task: str,
        messages: list[dict[str, Any]],
        max_tokens: int | None = None,
        *,
        structured_retry: bool = False,
        json_mode: bool = True,
    ) -> LLMResponse:
        try:
            response = self.llm.complete(
                LLMRequest(
                    task=task,
                    messages=tuple(messages),
                    max_tokens=max_tokens,
                    structured_retry=structured_retry,
                    json_mode=json_mode,
                )
            )
        except LLMError:
            raise
        except Exception as exc:  # pragma: no cover - provider 适配器错误
            raise LLMError(f"{task} 调用失败：{type(exc).__name__}") from exc
        with self._lock:
            self.usage = self.usage + response.usage
        observe.emit("usage_delta", usage=response.usage.to_dict())
        return response

    def _decode(
        self, response: LLMResponse, schema: Mapping[str, Any], *,
        normalize: Callable[[Any], Any] | None = None,
        output_limit: int | None = None,
        recover_partial: Callable[[str], Any] | None = None,
    ) -> Any:
        truncated = (response.finish_reason or "").lower() in _TRUNCATED
        recovered = recover_partial(response.text) if truncated and recover_partial else None
        if truncated and recovered is None:
            raise LLMOutputError(
                "LLM 输出因达到 max_tokens 被截断（finish_reason=length）",
                details={
                    "task": response.task,
                    "model": response.model,
                    "completion_tokens": response.usage.completion_tokens,
                    "finish_reason": "length",
                    "regenerate": True,
                },
            )
        try:
            data = recovered if recovered is not None else parse_json_text(response.text)
        except ValueError as exc:
            recovered = recover_partial(response.text) if recover_partial else None
            if recovered is not None:
                data = recovered
            else:
                raise self._decode_error(response, output_limit, exc) from exc
        try:
            if normalize is not None:
                data = normalize(data)
            _validate(data, schema)
            return data
        except ValueError as exc:
            raise LLMOutputError(
                f"LLM 输出无法解析或未通过 schema：{exc}",
                details={"task": response.task, "model": response.model},
            ) from exc

    @staticmethod
    def _decode_error(response: LLMResponse, output_limit: int | None, exc: ValueError) -> LLMOutputError:
        exhausted = output_limit is not None and response.usage.completion_tokens >= output_limit * 0.95
        incomplete = isinstance(exc, json.JSONDecodeError) and (
            exc.msg.startswith("Unterminated string") or not exc.doc[exc.pos:].strip()
        )
        details = {"task": response.task, "model": response.model, "regenerate": True}
        if exhausted or incomplete:
            details["finish_reason"] = "length"
        return LLMOutputError(f"LLM 输出无法解析为 JSON：{exc}", details=details)

    def try_run(
        self,
        task: str,
        payload: Mapping[str, Any],
        *,
        history: Sequence[Mapping[str, str]] = (),
        validate: Callable[[dict[str, Any]], None] | None = None,
    ) -> tuple[dict[str, Any] | None, str | None]:
        """可选任务：失败返回 (None, 原因)，由调用方记 warning 并降级。"""
        try:
            return self.run(task, payload, history=history, validate=validate), None
        except (LLMError, PromptError, LLMOutputError) as exc:
            return None, str(exc)


def is_length_error(exc: LLMError) -> bool:
    return isinstance(exc, LLMContextError) or exc.details.get("finish_reason") == "length"


def is_batch_error(exc: LLMError) -> bool:
    return is_length_error(exc) or isinstance(exc, LLMOutputError)


_T = TypeVar("_T")
_R = TypeVar("_R")


def parallel_map(
    work: Callable[[_T], _R],
    items: Sequence[_T],
    *,
    workers: int,
    progress: Callable[[int, int], None] | None = None,
) -> list[_R]:
    """Run independent calls concurrently and consume their results in source order."""
    total = len(items)
    if workers <= 1 or total <= 1:
        results = []
        for item in items:
            results.append(work(item))
            if progress:
                progress(len(results), total)
        return results
    with ThreadPoolExecutor(max_workers=min(workers, total), thread_name_prefix="storydb-llm") as pool:
        futures = [pool.submit(work, item) for item in items]
        try:
            for done, future in enumerate(as_completed(futures), 1):
                future.result()
                if progress:
                    progress(done, total)
        except BaseException:
            for future in futures:
                future.cancel()
            raise
        return [future.result() for future in futures]


__all__ = ["TaskRunner", "is_batch_error", "is_length_error", "parallel_map", "parse_json_text"]


_IMAGE_DATA_RE = re.compile(r"data:[^;]+;base64,[A-Za-z0-9+/=]+")


def _text_chars(messages: Sequence[Mapping[str, Any]]) -> int:
    total = 0
    for message in messages:
        content = message.get("content")
        if isinstance(content, str):
            total += len(content)
        elif isinstance(content, list):
            for part in content:
                if isinstance(part, Mapping) and part.get("type") == "text":
                    total += len(str(part.get("text") or ""))
    return total


def _redact_images(messages: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    redacted: list[dict[str, Any]] = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, list):
            parts: list[Any] = []
            for part in content:
                if isinstance(part, Mapping) and part.get("type") == "image_url":
                    url = str((part.get("image_url") or {}).get("url") or "")
                    digest = hashlib.sha256(url.encode("utf-8")).hexdigest()
                    parts.append({"type": "image_url", "image_url": {"url": f"sha256:{digest}"}})
                else:
                    parts.append(part)
            redacted.append({"role": str(message.get("role")), "content": parts})
        else:
            redacted.append({"role": str(message.get("role")), "content": content})
    return redacted
