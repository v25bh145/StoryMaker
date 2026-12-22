"""LLM 调用日志与可重放缓存。

这个模块是抽取流水线的“账本”：每次 LLM 调用按
``task / scope / fingerprint`` 落盘请求、原始响应、解析后的 JSON
以及失败原因。下一次构建在相同输入、prompt、模型配置下可以直接
复用解析结果，不再重复花钱调用模型。

缓存键不包含 ``scope``；``scope`` 只用于定位调用和单步重测。
这样同一个 payload 在不同窗口里可以共享结果，也方便人按
步骤/窗口浏览。
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..fsutil import atomic_write_text as _atomic_write

logger = logging.getLogger("storydb.extract.journal")

_MANIFEST_VERSION = 1
_SAFE = re.compile(r"[^0-9A-Za-z_.=:-]+")


def _json_default(value: Any) -> Any:
    if isinstance(value, Path):
        return str(value)
    if hasattr(value, "to_dict") and callable(value.to_dict):
        return value.to_dict()
    return str(value)


def _json_text(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2, default=_json_default)


def _canonical(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=_json_default,
    )


def call_fingerprint(
    *,
    task: str,
    prompt_hash: str,
    messages: Sequence[Mapping[str, str]],
    llm_key: Mapping[str, Any],
    max_repair_attempts: int,
) -> str:
    """对“会改变模型输出”的全部输入取一个稳定指纹。

    不包含时间、scope 或缓存目录；这些都不影响模型看到的内容。
    """
    payload = {
        "task": task,
        "prompt_hash": prompt_hash,
        "messages": [dict(message) for message in messages],
        "llm": dict(llm_key),
        "max_repair_attempts": int(max_repair_attempts),
    }
    return hashlib.sha256(_canonical(payload).encode("utf-8")).hexdigest()


def _safe_segment(value: str, fallback: str = "default") -> str:
    text = _SAFE.sub("_", value.strip())
    text = text.strip("._-")
    if not text:
        return fallback
    if len(text) <= 96:
        return text
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]
    return f"{text[:80]}-{digest}"


@dataclass(frozen=True)
class CallContext:
    """一次逻辑调用在日志里的身份。

    ``scope`` 是给人看的定位（如 ``partition=3``），不参与指纹；
    ``fingerprint`` 才决定缓存是否命中。
    """

    task: str
    scope: str
    fingerprint: str
    messages: tuple[Mapping[str, str], ...]
    prompt_version: int
    prompt_hash: str
    llm_key: Mapping[str, Any]


class CallJournal:
    """把 LLM 调用写成可读、可重放的目录树。

    目录形状::

        <work_dir>/
          manifest.json
          result.json
          calls/<task>/<scope>/<fingerprint>/
            meta.json
            request.json
            attempts/01.json
            parsed.json
    """

    def __init__(self, root: str | Path):
        self.root = Path(root).expanduser()
        if self.root.exists() and not self.root.is_dir():
            raise ValueError(f"work_dir 不是目录：{self.root}")
        self.root.mkdir(parents=True, exist_ok=True)
        self.calls_dir = self.root / "calls"
        self.calls_dir.mkdir(exist_ok=True)
        self._lock = threading.Lock()
        self._manifest_path = self.root / "manifest.json"
        self._manifest = self._read_manifest()
        self._manifest["updated_at"] = _now()
        self._flush_manifest()

    # ------------------------------------------------------------------ paths
    def call_dir(self, ctx: CallContext) -> Path:
        return (
            self.calls_dir
            / _safe_segment(ctx.task)
            / _safe_segment(ctx.scope)
            / ctx.fingerprint
        )

    # ------------------------------------------------------------------ read
    def load(self, ctx: CallContext) -> dict[str, Any] | None:
        """命中成功缓存时返回解析后的 JSON；任何读/解析问题都视为未命中。"""
        directory = self.call_dir(ctx)
        parsed_path = directory / "parsed.json"
        if not parsed_path.is_file():
            return None
        try:
            data = json.loads(parsed_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning("CACHE 读取 %s 失败，按未命中处理：%s", parsed_path, exc)
            return None
        if not isinstance(data, dict):
            logger.warning("CACHE %s 不是 JSON object，按未命中处理", parsed_path)
            return None
        return data

    def hit(self) -> None:
        with self._lock:
            self._manifest["cache_hits"] = int(self._manifest.get("cache_hits", 0)) + 1
            self._flush_manifest_locked()

    def miss(self) -> None:
        with self._lock:
            self._manifest["cache_misses"] = int(self._manifest.get("cache_misses", 0)) + 1
            self._flush_manifest_locked()

    # ------------------------------------------------------------------ write
    def record_attempt(
        self,
        ctx: CallContext,
        attempt: int,
        *,
        response: Any | None = None,
        error: BaseException | str | None = None,
    ) -> None:
        directory = self.call_dir(ctx)
        try:
            directory.mkdir(parents=True, exist_ok=True)
            self._ensure_request(ctx, directory)
            body: dict[str, Any] = {
                "attempt": attempt,
                "task": ctx.task,
                "scope": ctx.scope,
                "fingerprint": ctx.fingerprint,
                "at": _now(),
            }
            if response is not None:
                usage = getattr(response, "usage", None)
                body["response"] = {
                    "text": getattr(response, "text", ""),
                    "model": getattr(response, "model", ""),
                    "tier": getattr(response, "tier", ""),
                    "finish_reason": getattr(response, "finish_reason", ""),
                    "usage": usage.to_dict() if hasattr(usage, "to_dict") else {},
                }
            if error is not None:
                body["error"] = {
                    "type": type(error).__name__ if isinstance(error, BaseException) else "Error",
                    "message": str(error),
                }
            _atomic_write(directory / "attempts" / f"{attempt:02d}.json", _json_text(body))
            if attempt == 1:
                with self._lock:
                    self._manifest["calls"] = int(self._manifest.get("calls", 0)) + 1
                    self._flush_manifest_locked()
            self._update_meta(
                ctx,
                directory,
                status="running",
                attempts=attempt,
            )
        except OSError as exc:  # 日志失败不能拖垮构建
            logger.warning("JOURNAL 写 attempt 失败 %s：%s", directory, exc)

    def save_success(self, ctx: CallContext, data: Mapping[str, Any]) -> None:
        directory = self.call_dir(ctx)
        try:
            directory.mkdir(parents=True, exist_ok=True)
            self._ensure_request(ctx, directory)
            _atomic_write(directory / "parsed.json", _json_text(dict(data)))
            self._update_meta(ctx, directory, status="success")
            with self._lock:
                self._manifest["success"] = int(self._manifest.get("success", 0)) + 1
                self._flush_manifest_locked()
        except OSError as exc:
            logger.warning("JOURNAL 写 parsed 失败 %s：%s", directory, exc)

    def save_failure(self, ctx: CallContext, error: BaseException | str) -> None:
        directory = self.call_dir(ctx)
        try:
            directory.mkdir(parents=True, exist_ok=True)
            self._ensure_request(ctx, directory)
            self._update_meta(
                ctx,
                directory,
                status="failed",
                error=str(error),
            )
            with self._lock:
                self._manifest["failure"] = int(self._manifest.get("failure", 0)) + 1
                self._flush_manifest_locked()
        except OSError as exc:
            logger.warning("JOURNAL 写 failure 失败 %s：%s", directory, exc)

    def invalidate(self, ctx: CallContext) -> None:
        """单步重测前去掉旧解析结果，避免失败后被旧成功结果掩盖。"""
        directory = self.call_dir(ctx)
        try:
            parsed = directory / "parsed.json"
            if parsed.exists():
                parsed.unlink()
            self._update_meta(ctx, directory, status="invalidated")
        except OSError as exc:
            logger.warning("JOURNAL 清除缓存失败 %s：%s", directory, exc)

    def write_result(self, data: Mapping[str, Any]) -> None:
        try:
            _atomic_write(self.root / "result.json", _json_text(dict(data)))
        except OSError as exc:
            logger.warning("JOURNAL 写 result 失败：%s", exc)

    # ------------------------------------------------------------------ internals
    def _ensure_request(self, ctx: CallContext, directory: Path) -> None:
        request_path = directory / "request.json"
        if request_path.exists():
            return
        _atomic_write(
            request_path,
            _json_text(
                {
                    "task": ctx.task,
                    "scope": ctx.scope,
                    "fingerprint": ctx.fingerprint,
                    "prompt_version": ctx.prompt_version,
                    "prompt_hash": ctx.prompt_hash,
                    "llm": dict(ctx.llm_key),
                    "messages": [dict(message) for message in ctx.messages],
                }
            ),
        )

    def _update_meta(
        self,
        ctx: CallContext,
        directory: Path,
        *,
        status: str,
        attempts: int | None = None,
        error: str | None = None,
    ) -> None:
        meta_path = directory / "meta.json"
        meta: dict[str, Any] = {}
        if meta_path.is_file():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                meta = {}
        meta.update(
            {
                "task": ctx.task,
                "scope": ctx.scope,
                "fingerprint": ctx.fingerprint,
                "prompt_version": ctx.prompt_version,
                "prompt_hash": ctx.prompt_hash,
                "llm": dict(ctx.llm_key),
                "status": status,
                "updated_at": _now(),
            }
        )
        if attempts is not None:
            meta["attempts"] = max(int(meta.get("attempts", 0)), int(attempts))
        if error is not None:
            meta["error"] = error
        _atomic_write(meta_path, _json_text(meta))

    def _read_manifest(self) -> dict[str, Any]:
        try:
            raw = json.loads(self._manifest_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and raw.get("version") == _MANIFEST_VERSION:
                return raw
        except (OSError, json.JSONDecodeError):
            pass
        return {
            "version": _MANIFEST_VERSION,
            "root": str(self.root),
            "created_at": _now(),
            "updated_at": _now(),
            "calls": 0,
            "success": 0,
            "failure": 0,
            "cache_hits": 0,
            "cache_misses": 0,
        }

    def _flush_manifest(self) -> None:
        with self._lock:
            self._flush_manifest_locked()

    def _flush_manifest_locked(self) -> None:
        self._manifest["updated_at"] = _now()
        try:
            _atomic_write(self._manifest_path, _json_text(self._manifest))
        except OSError as exc:
            logger.warning("JOURNAL 写 manifest 失败：%s", exc)


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")



__all__ = ["CallContext", "CallJournal", "call_fingerprint"]
