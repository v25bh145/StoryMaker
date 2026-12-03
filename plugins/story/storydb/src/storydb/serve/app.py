"""把 `/api` 与 `/mcp` 装进同一个端口。

三个必须一起出现的细节（见 docs/research/storydb-integration.md §9 R3）：

1. MCP 只能 `Mount("/")`，不能 `Mount("/mcp")`：后者会 307 到 `/mcp/`，而默认
   内路径仍是 `/mcp`，于是 `/mcp/` 404 —— 两个都不对。
2. Starlette 不会替 Mount 进来的子 app 跑 lifespan，所以父 lifespan 必须自己
   `async with session_manager.run()`；少了它 `/mcp` 全部 500，且日志无线索。
3. `stateless_http=True`：宿主每开一个对话都要重连一次，不需要会话粘性。
"""
from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Callable

from starlette.applications import Starlette
from starlette.routing import Mount

from .auth import BearerAuth
from .http import build_routes
from .http_data import build_data_routes
from .http_graph import build_graph_routes
from .http_records import build_record_routes
from .http_read import build_project_routes
from .read import ConnectionCache


def create_app(
    *,
    token: str,
    state_dir: str | Path,
    health: Callable[[], dict[str, Any]] | None = None,
    on_shutdown: Callable[[], None] | None = None,
    jobs: Any = None,
    connections: ConnectionCache | None = None,
    skip_session_manager: bool = False,
) -> Any:
    """返回一个已经罩好鉴权的 ASGI app。

    `skip_session_manager` 只给回归测试用：它复现"忘了跑 lifespan"的错误版本，
    用来钉住 500 这个症状（见 tests/test_serve_app.py）。
    """
    from .history import HistoryMiddleware, build_history_routes
    from .jobs import JobManager
    from .mcp_app import create_server

    # 独立起 app（测试、一次性进程）时自带一套作业表与连接缓存；daemon 总是传自己的。
    if jobs is None:
        jobs = JobManager(Path(state_dir))
    if connections is None:
        connections = ConnectionCache()
    server = create_server(jobs=jobs, connections=connections)
    server.settings.stateless_http = True
    mcp_app = server.streamable_http_app()  # 先建 app，session_manager 才存在（mcp 是懒建的）
    session_manager = server.session_manager

    @asynccontextmanager
    async def lifespan(app):
        if skip_session_manager:
            yield
            return
        async with session_manager.run():
            yield

    kwargs: dict[str, Any] = {}
    if health is not None:
        kwargs["health"] = health
    routes = build_routes(
        token=token,
        state_dir=Path(state_dir),
        on_shutdown=on_shutdown,
        jobs=jobs,
        **kwargs,
    )
    routes = list(routes)
    if connections is not None:
        routes.extend(build_project_routes(connections=connections, jobs=jobs))
        routes.extend(build_data_routes(connections=connections, jobs=jobs))
        routes.extend(build_record_routes(connections=connections, jobs=jobs))
        routes.extend(build_graph_routes(connections=connections))
        routes.extend(build_history_routes(jobs, connections))
    app = Starlette(routes=[*routes, Mount("/", app=mcp_app)], lifespan=lifespan)
    return BearerAuth(HistoryMiddleware(app), token)
