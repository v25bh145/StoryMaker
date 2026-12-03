"""崩溃残留清理。

worker 被 SIGKILL 时 `finally` 不跑，`_atomic_write` 与 `persist` 留下的 `.tmp`
会一直躺在 work_dir 或项目目录里。清理只在作业开始、以及守护进程启动时做，
不做后台轮询：残留文件没有时效价值，但"越攒越多"会让人误以为落库失败。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

TMP_SUFFIX = ".tmp"


def _unlink(path: Path) -> bool:
    try:
        if path.is_file():
            path.unlink(missing_ok=True)
            return True
    except OSError:  # pragma: no cover - 权限异常时保持原样
        return False
    return False


def sweep_work_dir(work_dir: str | Path | None) -> int:
    """删 `work_dir/**/*.tmp`（含 `calls/<task>/<scope>/<fp>/` 下的中间文件）。"""
    if not work_dir:
        return 0
    root = Path(work_dir).expanduser()
    if not root.is_dir():
        return 0
    return sum(1 for path in root.rglob(f"*{TMP_SUFFIX}") if _unlink(path))


def sweep_project_dir(db_path: str | Path | None) -> int:
    """删库文件所在目录里由我们写出的中间文件：`.*.tmp` 与 `<库名>.*.tmp`。"""
    if not db_path:
        return 0
    db = Path(db_path).expanduser()
    parent = db.parent
    if not parent.is_dir():
        return 0
    removed = 0
    for path in parent.glob(".*.tmp"):
        removed += 1 if _unlink(path) else 0
    for path in parent.glob(f"{db.name}*.tmp"):
        removed += 1 if _unlink(path) else 0
    return removed


def sweep_state_dir(state_dir: str | Path | None) -> int:
    """删作业目录里的记录中间文件（`jobs/<id>.json.tmp`）。"""
    if not state_dir:
        return 0
    jobs = Path(state_dir).expanduser() / "jobs"
    if not jobs.is_dir():
        return 0
    return sum(1 for path in jobs.glob(f"*{TMP_SUFFIX}") if _unlink(path))


def sweep(
    *,
    work_dir: str | Path | None = None,
    db_path: str | Path | None = None,
    state_dir: str | Path | None = None,
) -> dict[str, Any]:
    return {
        "workDir": sweep_work_dir(work_dir),
        "projectDir": sweep_project_dir(db_path),
        "stateDir": sweep_state_dir(state_dir),
    }
