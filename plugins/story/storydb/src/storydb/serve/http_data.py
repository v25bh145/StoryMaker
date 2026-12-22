"""`/api/projects/{projectId}/schema|tables/*`：serve v2 的通用读写入口。"""
from __future__ import annotations

from typing import Any, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from ..errors import StoryDBError
from . import data as data_module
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


def build_data_routes(
    *,
    connections: read_module.ConnectionCache,
    jobs: Any = None,
) -> list[Route]:
    def project_path(request: Request) -> str:
        return read_module.decode_project_id(request.path_params["projectId"])

    async def guard(call: Callable[[], Any]) -> JSONResponse:
        try:
            payload = call()
        except StoryDBError as exc:
            return _fail(exc)
        return JSONResponse({"ok": True, **payload})

    async def schema(request: Request) -> JSONResponse:
        return await guard(
            lambda: data_module.schema_payload(connections.get(project_path(request)))
        )

    async def rows(request: Request) -> JSONResponse:
        params = request.query_params

        def run() -> dict[str, Any]:
            return data_module.rows_payload(
                connections.get(project_path(request)),
                request.path_params["table"],
                limit=params.get("limit"),
                offset=params.get("offset"),
                order=params.get("order"),
                direction=params.get("dir"),
                filters=params.get("filters"),
            )

        return await guard(run)

    async def mutate(request: Request) -> JSONResponse:
        body = await _body(request)

        def run() -> dict[str, Any]:
            result = data_module.mutate(
                project_path(request),
                request.path_params["table"],
                body,
                connections=connections,
                jobs=jobs,
            )
            return {"result": result}

        return await guard(run)

    return [
        Route("/api/projects/{projectId}/schema", schema, methods=["GET"]),
        Route("/api/projects/{projectId}/tables/{table}/rows", rows, methods=["GET"]),
        Route("/api/projects/{projectId}/tables/{table}/mutate", mutate, methods=["POST"]),
    ]
