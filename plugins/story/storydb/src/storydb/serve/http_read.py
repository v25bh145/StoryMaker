"""`/api/projects/{projectId}/*`：读接口、审阅写入、迁移。

`projectId` 是库文件绝对路径的 base64url（见 `read.encode_project_id`），
这样 URL 里不会出现斜杠，宿主也不用把本机路径塞进 path segment 之外的
任何地方（query 里仍然可以出现，但这里是唯一入口）。
"""
from __future__ import annotations

from typing import Any, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from ..errors import StoryDBError
from . import read as read_module
from .errors_map import error_payload
from .jobs import JobBusy, JobError

STATUS_BY_CODE = {
    "E_NOT_FOUND": 404,
    "E_INVALID": 400,
    "E_SCHEMA_OLD": 409,
    "E_JOB_BUSY": 409,
    "E_JOB": 400,
    "E_CONFIG": 400,
}


def _status(exc: BaseException) -> int:
    return STATUS_BY_CODE.get(getattr(exc, "code", ""), 500)


def _fail(exc: BaseException) -> JSONResponse:
    return JSONResponse(error_payload(exc), status_code=_status(exc))


async def _body(request: Request) -> dict[str, Any]:
    try:
        payload = await request.json()
    except Exception:  # noqa: BLE001
        return {}
    return payload if isinstance(payload, dict) else {}


def build_project_routes(
    *,
    connections: read_module.ConnectionCache,
    jobs=None,
) -> list[Route]:
    def project_path(request: Request) -> str:
        return read_module.decode_project_id(request.path_params["projectId"])

    async def guard(call: Callable[[], Any]) -> JSONResponse:
        try:
            payload = call()
        except StoryDBError as exc:
            return _fail(exc)
        return JSONResponse({"ok": True, **payload})

    # ------------------------------------------------------------ 概览
    async def overview(request: Request) -> JSONResponse:
        return await guard(lambda: read_module.projects_overview(connections, project_path(request)))

    # ------------------------------------------------------------ 实体
    async def entities(request: Request) -> JSONResponse:
        params = request.query_params

        def run():
            db = connections.get(project_path(request))
            return read_module.entities(
                db,
                kind=params.get("kind"),
                after=read_module._clamp_after(params.get("after")),
                limit=params.get("limit"),
            )

        return await guard(run)

    async def entity(request: Request) -> JSONResponse:
        entity_id = int(request.path_params["entityId"])

        def run():
            return read_module.entity(connections.get(project_path(request)), entity_id)

        return await guard(run)

    # ------------------------------------------------------------ 关系 / 情节线
    async def relations(request: Request) -> JSONResponse:
        params = request.query_params

        def run():
            return read_module.relations(
                connections.get(project_path(request)),
                after=read_module._clamp_after(params.get("after")),
                limit=params.get("limit"),
            )

        return await guard(run)

    async def plotlines(request: Request) -> JSONResponse:
        return await guard(lambda: read_module.plotlines(connections.get(project_path(request))))

    # ------------------------------------------------------------ 情节点
    async def beats(request: Request) -> JSONResponse:
        params = request.query_params

        def run():
            return read_module.beats(
                connections.get(project_path(request)),
                after=read_module._clamp_after(params.get("after")),
                limit=params.get("limit"),
            )

        return await guard(run)

    # ------------------------------------------------------------ 稿件 / 镜头
    async def manuscripts(request: Request) -> JSONResponse:
        return await guard(lambda: read_module.manuscripts(connections.get(project_path(request))))

    async def manuscript_detail(request: Request) -> JSONResponse:
        manuscript_id = int(request.path_params["manuscriptId"])

        def run():
            return read_module.manuscript_detail(connections.get(project_path(request)), manuscript_id)

        return await guard(run)

    async def shots(request: Request) -> JSONResponse:
        scene = request.query_params.get("sceneId")

        def run():
            return read_module.shots(
                connections.get(project_path(request)),
                scene_id=int(scene) if scene else None,
            )

        return await guard(run)

    # ------------------------------------------------------------ 审阅
    async def review(request: Request) -> JSONResponse:
        params = request.query_params

        def run():
            return read_module.review(
                connections.get(project_path(request)),
                issue=params.get("issue"),
                after=read_module._clamp_after(params.get("after")),
                limit=params.get("limit"),
                paged=params.get("paged") == "1",
                severity=params.get("severity"),
                q=params.get("q"),
                source_type=params.get("source"),
            )

        return await guard(run)

    async def review_summary(request: Request) -> JSONResponse:
        return await guard(lambda: read_module.review_summary(
            connections.get(project_path(request)), source_type=request.query_params.get("source"),
        ))

    async def review_patch(request: Request) -> JSONResponse:
        body = await _body(request)
        body.setdefault("issue", request.query_params.get("issue"))

        def run():
            result = read_module.apply_review(project_path(request), body, jobs=jobs)
            connections.invalidate(project_path(request))
            return {"result": result}

        return await guard(run)

    # ------------------------------------------------------------ 迁移
    async def migrate(request: Request) -> JSONResponse:
        body = await _body(request)
        if body.get("confirm") is not True:
            return _fail(read_module.InvalidError("迁移是破坏性的，需要 confirm: true", details={"field": "confirm"}))

        def run():
            result = read_module.migrate(project_path(request), connections=connections, jobs=jobs)
            return {"result": result}

        return await guard(run)

    return [
        Route("/api/projects/{projectId}", overview, methods=["GET"]),
        Route("/api/projects/{projectId}/overview", overview, methods=["GET"]),
        Route("/api/projects/{projectId}/entities", entities, methods=["GET"]),
        Route("/api/projects/{projectId}/entities/{entityId:int}", entity, methods=["GET"]),
        Route("/api/projects/{projectId}/relations", relations, methods=["GET"]),
        Route("/api/projects/{projectId}/plotlines", plotlines, methods=["GET"]),
        Route("/api/projects/{projectId}/beats", beats, methods=["GET"]),
        Route("/api/projects/{projectId}/manuscripts", manuscripts, methods=["GET"]),
        Route("/api/projects/{projectId}/manuscripts/{manuscriptId:int}", manuscript_detail, methods=["GET"]),
        Route("/api/projects/{projectId}/shots", shots, methods=["GET"]),
        Route("/api/projects/{projectId}/review", review, methods=["GET"]),
        Route("/api/projects/{projectId}/review", review_patch, methods=["PATCH"]),
        Route("/api/projects/{projectId}/review/summary", review_summary, methods=["GET"]),
        Route("/api/projects/{projectId}/migrate", migrate, methods=["POST"]),
    ]
