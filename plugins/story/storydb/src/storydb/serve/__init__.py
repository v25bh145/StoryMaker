"""storydb 服务层。

对外提供两样东西：作业语义（``storydb serve`` 的守护进程与 worker）与
这一层的观测点。观测点在这里 re-export，作业表与 HTTP 面按模块直接引用
（``storydb.serve.jobs`` / ``storydb.serve.http``），避免 import 时拉起
子进程相关依赖。
"""
from __future__ import annotations

from .observe import (
    Cancelled,
    Event,
    Sink,
    emit,
    emit_call,
    emit_phase,
    emit_warning,
    get_sink,
    set_sink,
)

__all__ = [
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
