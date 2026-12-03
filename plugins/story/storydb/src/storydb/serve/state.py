"""serve 层的进程状态文件：`serve.json` 与单实例锁。

这一层是给宿主（StoryMaker 的 story 插件）读的，不是给 agent 读的：
agent 只拿 token 去打 `/mcp`，端口与 pid 由宿主从 `serve.json` 里取。
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SERVE_JSON = "serve.json"
SERVE_LOCK = "serve.lock"


@dataclass(frozen=True)
class ServeState:
    pid: int
    port: int
    token: str
    version: str
    schema: int
    started_at: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "pid": self.pid,
            "port": self.port,
            "token": self.token,
            "version": self.version,
            "schema": self.schema,
            "startedAt": self.started_at,
        }


def state_path(state_dir: str | Path) -> Path:
    return Path(state_dir).expanduser() / SERVE_JSON


def lock_path(state_dir: str | Path) -> Path:
    return Path(state_dir).expanduser() / SERVE_LOCK


def write_state(state_dir: str | Path, state: ServeState) -> Path:
    """原子写，权限 0600：里面的 token 等同于本机该服务的全部权限。"""
    path = state_path(state_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(state.as_dict(), handle, ensure_ascii=False)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)
    return path


def read_state(state_dir: str | Path) -> ServeState | None:
    try:
        raw = json.loads(state_path(state_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    try:
        return ServeState(
            pid=int(raw["pid"]),
            port=int(raw["port"]),
            token=str(raw["token"]),
            version=str(raw.get("version", "")),
            schema=int(raw.get("schema", 0)),
            started_at=str(raw.get("startedAt", "")),
        )
    except (KeyError, TypeError, ValueError):
        return None


def remove_state(state_dir: str | Path) -> None:
    for path in (state_path(state_dir), lock_path(state_dir)):
        try:
            path.unlink()
        except FileNotFoundError:
            pass


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        import _winapi

        # Windows 的 os.kill(pid, 0) 会终止进程，使用可等待句柄查询存活状态。
        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
        except OSError as exc:
            return exc.winerror == _winapi.ERROR_ACCESS_DENIED
        try:
            return _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_TIMEOUT
        finally:
            _winapi.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def http_get_json(port: int, path: str, token: str, *, timeout: float = 0.5) -> dict[str, Any] | None:
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        headers={"Authorization": f"Bearer {token}"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            if response.status != 200:
                return None
            return json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError):
        return None


def probe(port: int, token: str) -> dict[str, Any] | None:
    """探活：只有 /api/health 回 200 且 ok 才算这个进程还活着。"""
    payload = http_get_json(port, "/api/health", token)
    if payload and payload.get("ok") is True:
        return payload
    return None


def acquire_lock(state_dir: str | Path, *, pid: int | None = None) -> None:
    """单实例锁：拿不到且持有者还活着就抛 AlreadyRunning；持有者死了就接管。"""
    path = lock_path(state_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    owner = pid if pid is not None else os.getpid()
    for _ in range(2):
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            previous = _read_lock_pid(path)
            if previous and pid_alive(previous):
                raise AlreadyRunning(path, previous)
            path.unlink(missing_ok=True)
            continue
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(str(owner))
        return
    raise AlreadyRunning(path, _read_lock_pid(path))


def _read_lock_pid(path: Path) -> int:
    try:
        return int(path.read_text(encoding="utf-8").strip() or "0")
    except (OSError, ValueError):
        return 0


class AlreadyRunning(RuntimeError):
    def __init__(self, path: Path, pid: int) -> None:
        super().__init__(f"serve 已在运行（pid={pid}，lock={path}）")
        self.path = path
        self.pid = pid
