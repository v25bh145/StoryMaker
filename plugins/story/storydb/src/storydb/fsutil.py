"""落盘一致性小工具。

为什么需要它：`os.replace` 只保证"换名字"原子，不保证内容已经落盘。断电或
被 SIGKILL 时，同目录下会出现一个名字对、内容空的库。先 `fsync` 文件再
`replace`，再 `fsync` 目录，才把"要么旧要么新"抬成真的。

目录 fsync 在部分文件系统上是 no-op，失败不致命（best effort）。
"""
from __future__ import annotations

import os
import threading
from pathlib import Path


def fsync_file(path: str | Path) -> None:
    handle = os.open(str(path), os.O_RDWR if os.name == "nt" else os.O_RDONLY)
    try:
        os.fsync(handle)
    finally:
        os.close(handle)


def fsync_dir(path: str | Path) -> None:
    try:
        handle = os.open(str(path), os.O_RDONLY)
    except OSError:  # pragma: no cover - 平台不支持打开目录
        return
    try:
        os.fsync(handle)
    except OSError:  # pragma: no cover - 部分文件系统不支持目录 fsync
        pass
    finally:
        os.close(handle)


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        with tmp.open("w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
        fsync_dir(path.parent)
    finally:
        tmp.unlink(missing_ok=True)
