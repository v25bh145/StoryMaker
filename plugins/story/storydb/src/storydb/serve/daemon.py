"""常驻进程：起 uvicorn、写 `serve.json`、盯 stdin、收 shutdown。

进程的生命周期由宿主（StoryMaker 的 story 插件）决定：
宿主拉起它、读 `serve.json` 拿端口与 token、退出时关掉它的 stdin。
"""
from __future__ import annotations

import asyncio
import json
import os
import secrets
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..db.database import SCHEMA_VERSION
from . import cleanup as cleanup_module
from . import health as health_module
from . import state as state_module
from .app import create_app
from .jobs import JobManager
from .read import ConnectionCache
from .state import ServeState

DEFAULT_STATE_DIR = Path.home() / ".local" / "state" / "storydb"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Daemon:
    def __init__(
        self,
        *,
        state_dir: str | Path | None = None,
        host: str = "127.0.0.1",
        port: int = 0,
        selftest: bool = False,
        health: Any = None,
    ) -> None:
        self.state_dir = Path(
            state_dir or os.environ.get("STORYDB_STATE_DIR") or DEFAULT_STATE_DIR
        ).expanduser()
        self.host = host
        self.port = port
        self.selftest = selftest
        self.health = health or health_module.health_payload
        self.token = secrets.token_urlsafe(32)
        self.exit_code = 0
        self._serve_state: ServeState | None = None
        self._server = None
        self.jobs: JobManager | None = None
        self.connections = ConnectionCache()

    # ------------------------------------------------------------------ 入口
    def run(self) -> int:
        existing = self.reuse_existing()
        if existing is not None:
            self._emit({"event": "reused", "pid": existing.pid, "port": existing.port})
            return 0

        try:
            state_module.acquire_lock(self.state_dir)
        except state_module.AlreadyRunning as exc:
            waited = self._wait_for_owner(exc.pid)
            if waited is not None:
                self._emit({"event": "reused", "pid": waited.pid, "port": waited.port})
                return 0
            self._emit({"event": "error", "error": "E_STORY_SERVE_START", "detail": str(exc)})
            return 3

        try:
            if not self.selftest:
                threading.Thread(target=self._watch_stdin, daemon=True).start()
            return self._serve()
        finally:
            state_module.remove_state(self.state_dir)

    # ------------------------------------------------------------------ 复用
    def reuse_existing(self) -> ServeState | None:
        found = state_module.read_state(self.state_dir)
        if found is None or not state_module.pid_alive(found.pid):
            return None
        if state_module.probe(found.port, found.token) is None:
            return None
        return found

    def _wait_for_owner(self, pid: int) -> ServeState | None:
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            found = self.reuse_existing()
            if found is not None:
                return found
            if not state_module.pid_alive(pid):
                return None
            time.sleep(0.05)
        return None

    # ------------------------------------------------------------------ 起服务
    def _serve(self) -> int:
        import uvicorn

        cleanup_module.sweep_state_dir(self.state_dir)
        try:
            max_workers = max(1, int(os.environ.get("STORYDB_MAX_WORKERS", "2")))
        except ValueError:
            max_workers = 2
        self.jobs = JobManager(
            self.state_dir,
            max_workers=max_workers,
            on_finish=lambda job: self.connections.invalidate(job.db_path),
        )
        recovered = self.jobs.recover()
        if recovered:
            self._emit(
                {
                    "event": "recovered",
                    "count": len(recovered),
                    "jobs": [job.id for job in recovered],
                }
            )
        app = create_app(
            token=self.token,
            state_dir=self.state_dir,
            health=self.health,
            on_shutdown=self._request_shutdown,
            jobs=self.jobs,
            connections=self.connections,
        )
        config = uvicorn.Config(
            app,
            host=self.host,
            port=self.port,
            log_level="warning",
            access_log=False,
            lifespan="on",
            timeout_graceful_shutdown=0.5,
        )
        server = uvicorn.Server(config)
        self._server = server
        threading.Thread(target=self._announce_when_ready, args=(server,), daemon=True).start()
        try:
            server.run()
        except KeyboardInterrupt:  # pragma: no cover - 交互调试
            server.should_exit = True
        finally:
            if self.jobs is not None:
                self.jobs.shutdown()
            self.connections.close()
        return self.exit_code

    def _announce_when_ready(self, server) -> None:
        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline and not server.started:
            if self._stopping():
                return
            time.sleep(0.02)
        if not server.started:
            self.exit_code = 4
            self._emit({"event": "error", "error": "E_STORY_SERVE_START", "detail": "uvicorn 未能在 20s 内监听"})
            server.should_exit = True
            return

        port = self._bound_port(server)
        self._serve_state = ServeState(
            pid=os.getpid(),
            port=port,
            token=self.token,
            version=health_module.storydb_version(),
            schema=SCHEMA_VERSION,
            started_at=_now(),
        )
        state_module.write_state(self.state_dir, self._serve_state)
        self._emit(
            {
                "event": "ready",
                "pid": os.getpid(),
                "port": port,
                "stateDir": str(self.state_dir),
                "schema": SCHEMA_VERSION,
            }
        )
        if self.selftest:
            self._run_selftest(server, port)

    def _bound_port(self, server) -> int:
        try:
            return int(server.servers[0].sockets[0].getsockname()[1])
        except (AttributeError, IndexError, OSError):  # pragma: no cover - 防御
            return self.port

    def _run_selftest(self, server, port: int) -> None:
        payload = state_module.probe(port, self.token)
        if payload is None:
            self.exit_code = 5
            self._emit({"event": "selftest", "ok": False})
        else:
            self._emit({"event": "selftest", "ok": True, "health": payload})
        server.should_exit = True

    # ------------------------------------------------------------------ 关闭
    def _request_shutdown(self) -> None:
        if self._server is not None:
            self._server.should_exit = True

    def _stopping(self) -> bool:
        return bool(self._server is not None and getattr(self._server, "should_exit", False))

    def _watch_stdin(self) -> None:
        """宿主死了 → stdin EOF → 立刻退出（不等 atexit，也不留孤儿）。

        用 `os.read` 直接读 fd，而不是 `sys.stdin.buffer.readline()`：后者会一直
        持着 BufferedReader 的锁，解释器退出时主线程拿不到锁，进程会以
        "Fatal Python error: _enter_buffered_busy" 收场（SIGABRT）。
        """
        try:
            fd = sys.stdin.fileno()
        except (AttributeError, ValueError, OSError):  # pragma: no cover - 没有 stdin 的宿主
            return
        try:
            while os.read(fd, 4096) != b"":
                pass
        except OSError:  # pragma: no cover - 管道被粗暴关闭
            pass
        state_module.remove_state(self.state_dir)  # 别把死进程的 serve.json 留给下一个宿主
        os._exit(0)

    # ------------------------------------------------------------------ 输出
    def _emit(self, payload: dict[str, Any]) -> None:
        try:
            sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except BrokenPipeError:
            # State discovery and host liveness use serve.json and stdin independently.
            pass


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(
        prog="python -m storydb.serve",
        description="storyDB 常驻服务：同一端口上提供 /api 与 /mcp",
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0, help="0 = 让内核分配")
    parser.add_argument("--state-dir", default=None, help="serve.json 与 serve.lock 的目录")
    parser.add_argument("--selftest", action="store_true", help="起服务、自探一次 /api/health 后退出")
    args = parser.parse_args(argv)
    return Daemon(
        state_dir=args.state_dir,
        host=args.host,
        port=args.port,
        selftest=args.selftest,
    ).run()


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
