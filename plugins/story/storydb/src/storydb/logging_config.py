"""库内日志等级：0 全部、1 warning+error、2 error、3 静默。"""
from __future__ import annotations

import logging
import os
import sys

#: 对外的 0–3 等级到标准 logging 等级的映射。
LOG_LEVELS: dict[int, int] = {
    0: logging.DEBUG,
    1: logging.WARNING,
    2: logging.ERROR,
    3: logging.CRITICAL + 1,  # 高于 CRITICAL，等价于关闭
}

_DEFAULT_LEVEL = 0


def _coerce_level(level: int | str | None) -> int:
    if level is None:
        level = os.environ.get("STORYDB_LOG_LEVEL", _DEFAULT_LEVEL)
    try:
        value = int(level)
    except (TypeError, ValueError) as exc:
        raise ValueError(
            f"日志等级必须是 0/1/2/3，收到 {level!r}"
        ) from exc
    if value not in LOG_LEVELS:
        raise ValueError(f"日志等级必须是 0/1/2/3，收到 {value}")
    return value


def configure_logging(level: int | str | None = None) -> int:
    """配置 ``storydb`` 日志，返回实际使用的 0–3 等级。

    优先级：显式 ``level`` > 环境变量 ``STORYDB_LOG_LEVEL`` > 默认 0。
    只配置 ``storydb`` 命名空间，不碰 root logger。
    """
    value = _coerce_level(level)
    mapped = LOG_LEVELS[value]

    parent = logging.getLogger("storydb")
    if not parent.handlers:
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(
            logging.Formatter("[%(asctime)s] %(message)s", "%H:%M:%S")
        )
        parent.addHandler(handler)
    parent.setLevel(mapped)
    parent.propagate = False

    # 子 logger 自己设置 level，避免依赖父级的 effective level。
    for name in ("storydb.extract", "storydb.llm"):
        logging.getLogger(name).setLevel(mapped)
    return value


__all__ = ["LOG_LEVELS", "configure_logging"]
