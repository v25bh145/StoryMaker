"""`/api/projects/{projectId}/graph|search|stats` 与 `/api/probe`。"""
from __future__ import annotations

from typing import Any, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from ..errors import StoryDBError
from . import graph as graph_module
from . import read as read_module
from .errors_map import error_payload

STATUS_BY_CODE = {
    "E_NOT_FOUND": 404,
    "E_INVALID": 400,
    "E_SCHEMA_OLD": 409,
    "E_JOB_BUSY": 409,
    "E_JOB": 400,
    "E_CONFIG": 400,
    "E_CONFLICT": 409,
    "E_READONLY": 400,
    "E_BLOCKED": 409,
    "E_STALE": 409,
}


def _fail(exc: BaseException) -> JSONResponse:
    return JSONResponse(
        error_payload(exc),
        status_code=STATUS_BY_CODE.get(getattr(exc, "code", ""), 500),
    )


async def _body(request: Request) -> dict[str, Any]:
    try:
        payload = await request.json()
    except Exception:  # noqa: BLE001
        return {}
    return payload if isinstance(payload, dict) else {}


def build_graph_routes(*, connections: read_module.ConnectionCache) -> list[Route]:
    def project_path(request: Request) -> str:
        return read_module.decode_project_id(request.path_params["projectId"])

    async def guard(call: Callable[[], Any]) -> JSONResponse:
        try:
            payload = call()
        except StoryDBError as exc:
            return _fail(exc)
        return JSONResponse({"ok": True, **payload})

    async def graph(request: Request) -> JSONResponse:
        params = request.query_params

        def run() -> dict[str, Any]:
            db = connections.get(project_path(request))
            return graph_module.graph_payload(db, types=params.get("types"), edge_types=params.get("edgeTypes"))

        return await guard(run)

    async def search(request: Request) -> JSONResponse:
        params = request.query_params

        def run() -> dict[str, Any]:
            db = connections.get(project_path(request))
            return graph_module.search_payload(
                db,
                q=params.get("q"),
                scope=params.get("scope") or "label",
                types=params.get("types"),
                limit=params.get("limit") or 50,
                include_all=params.get("all") == "1",
            )

        return await guard(run)

    async def stats(request: Request) -> JSONResponse:
        def run() -> dict[str, Any]:
            db = connections.get(project_path(request))
            return graph_module.stats_payload(db, db.path)

        return await guard(run)

    async def probe(request: Request) -> JSONResponse:
        body = await _body(request)

        def run() -> dict[str, Any]:
            return graph_module.probe_payload(body.get("paths"))

        return await guard(run)

    return [
        Route("/api/projects/{projectId}/graph", graph, methods=["GET"]),
        Route("/api/projects/{projectId}/search", search, methods=["GET"]),
        Route("/api/projects/{projectId}/stats", stats, methods=["GET"]),
        Route("/api/probe", probe, methods=["POST"]),
    ]
