"""作业进度观测：模块级 sink，供上层（storydb serve）在 pass 边界收集事件。

为什么是模块级而不是 ``contextvars``：pipeline 用 ``ThreadPoolExecutor`` 扇出
（``extract/pipeline_v2.py`` 的 ``_call_many``），池线程拿不到调用方的 context
（Python 3.13 实测：``pool.submit(fn)`` 里读到的仍是默认值）。一个 worker 进程
只跑一个作业，所以模块级 sink 不存在串台问题。

sink 协议：``sink(event: dict) -> Any``。返回 ``False`` 表示作业已被取消，
下一次 emit 抛 :class:`Cancelled`；其余返回值忽略。sink 自己抛异常不会中断
构建——观测者的问题不该毁掉用户的作业。

调用约定：``serve`` 在启动 worker 时 ``set_sink(...)``，结束时 ``set_sink(None)``
还原。sink 未安装时所有 emit 都是空操作，库行为与今天完全一致。
"""
from __future__ import annotations

import logging
import threading
from typing import Any, Callable, Mapping

from ..errors import StoryDBError

logger = logging.getLogger(__name__)

Event = dict[str, Any]
Sink = Callable[[Mapping[str, Any]], Any]

_lock = threading.Lock()
_sink: Sink | None = None
_job_skills = ""


class Cancelled(StoryDBError):
    """作业在上一个观测点被取消。

    故意不叫 ``CancelledError``：避免与 ``asyncio.CancelledError`` 混淆，也避免
    调用方误以为它是 ``concurrent.futures`` 的取消语义。
    """

    code = "E_CANCELLED"


def set_sink(sink: Sink | None) -> Sink | None:
    """安装 sink，返回之前的那个（便于 ``try/finally`` 还原）。"""
    global _sink
    with _lock:
        previous = _sink
        _sink = sink
    return previous


def get_sink() -> Sink | None:
    return _sink


def set_job_skills(instructions: str) -> None:
    # Each worker is a separate process. Passes may run in its thread pool.
    global _job_skills
    _job_skills = instructions


def job_skills() -> str:
    return _job_skills


def emit(kind: str, **fields: Any) -> None:
    """发一条事件；sink 返回 ``False`` 时抛 :class:`Cancelled`。"""
    sink = _sink
    if sink is None:
        return
    event: Event = {"type": kind, **fields}
    try:
        verdict = sink(event)
    except Exception:  # pragma: no cover - 观测者不该影响构建
        logger.warning("observe sink 处理 %s 事件失败", kind, exc_info=True)
        return
    if verdict is False:
        raise Cancelled("作业已取消", details={"at": kind})


def emit_phase(
    stage: str,
    *,
    done: int | None = None,
    total: int | None = None,
    note: str | None = None,
    label: str | None = None,
) -> None:
    """阶段事件。``done/total`` 只在可计数的地方给（分区、判定窗口）。"""
    fields: dict[str, Any] = {"stage": stage}
    if label:
        fields["label"] = label
    if done is not None:
        fields["done"] = done
    if total is not None:
        fields["total"] = total
    if note:
        fields["note"] = note
    emit("phase", **fields)


def emit_call(task: str, scope: str | None = None, *, cached: bool = False, attempt: int = 1) -> None:
    """一次逻辑 LLM 调用（缓存命中也算，``cached=True``）。"""
    emit("call", task=task, scope=scope or "", cached=cached, attempt=attempt)


def emit_warning(code: str, message: str, **context: Any) -> None:
    emit("warning", code=code, message=message, context=dict(context))


def begin_commit(destination: str) -> None:
    """Mark the last cancellable boundary before publishing local output."""
    emit("commit", destination=destination)


__all__ = [
    "begin_commit",
    "Cancelled",
    "Event",
    "Sink",
    "emit",
    "emit_call",
    "emit_phase",
    "emit_warning",
    "get_sink",
    "set_sink",
]
