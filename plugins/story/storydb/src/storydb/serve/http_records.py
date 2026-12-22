"""`/api/projects/{projectId}/records/*`：15 类节点的记录与删除计划。"""
from __future__ import annotations

from typing import Any, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from ..errors import StoryDBError
from . import read as read_module
from . import records as records_module
from . import beat_summary
from . import writing, data, author_notes, memory, merge_records, story_generate, story_seed, timeline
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


def _int_param(value: str) -> int:
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise read_module.InvalidError("id 必须是整数", details={"id": value}) from exc


def build_record_routes(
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

    async def get_record(request: Request) -> JSONResponse:
        def run():
            db = connections.get(project_path(request))
            payload = records_module.record_get(
                db,
                request.path_params["type"],
                _int_param(request.path_params["id"]),
            )
            return payload

        return await guard(run)

    async def create_record(request: Request) -> JSONResponse:
        body = await _body(request)

        def run():
            payload = records_module.record_create(
                project_path(request),
                request.path_params["type"],
                body,
                connections=connections,
                jobs=jobs,
            )
            return payload

        return await guard(run)

    async def save_record(request: Request) -> JSONResponse:
        body = await _body(request)

        def run():
            payload = records_module.record_save(
                project_path(request),
                request.path_params["type"],
                _int_param(request.path_params["id"]),
                body,
                connections=connections,
                jobs=jobs,
            )
            return payload

        return await guard(run)

    async def memory_preview(request: Request) -> JSONResponse:
        body = await _body(request)
        return await guard(lambda: {"memory": memory.build(connections.get(project_path(request)), body, preview=True)})

    async def apply_summary(request: Request) -> JSONResponse:
        body = await _body(request)

        def run():
            job_id = body.get("jobId")
            if jobs is None or not isinstance(job_id, str):
                raise read_module.InvalidError("缺少摘要分析作业")
            job = jobs.maybe_get(job_id)
            if job is None:
                raise records_module.NotFoundError("摘要分析结果不存在")
            return beat_summary.apply(project_path(request), job, edits=body.get("edits"), connections=connections, jobs=jobs)

        return await guard(run)

    async def apply_seed(request: Request) -> JSONResponse:
        body = await _body(request)

        def run():
            job_id = body.get("jobId")
            if jobs is None or not isinstance(job_id, str) or body.get("confirm") is not True:
                raise read_module.InvalidError("请先确认开场预览")
            job = jobs.maybe_get(job_id)
            if job is None:
                raise records_module.NotFoundError("开场预览不存在")
            return story_seed.apply(project_path(request), job, body.get("index"), body.get("opening"), jobs=jobs)

        return await guard(run)

    async def apply_generated(request: Request) -> JSONResponse:
        body = await _body(request)

        def run():
            job_id = body.get("jobId")
            if jobs is None or not isinstance(job_id, str) or body.get("confirm") is not True:
                raise read_module.InvalidError("请先确认生成预览")
            job = jobs.maybe_get(job_id)
            if job is None:
                raise records_module.NotFoundError("生成结果不存在")
            return story_generate.apply(project_path(request), job, connections=connections, jobs=jobs,
                                        edits=body.get("edits"), selected=body.get("selected"))

        return await guard(run)

    async def record_plan(request: Request) -> JSONResponse:
        def run():
            db = connections.get(project_path(request))
            return records_module.record_delete_plan(
                db, request.path_params["type"], _int_param(request.path_params["id"])
            )

        return await guard(run)

    async def remove_record(request: Request) -> JSONResponse:
        body = await _body(request)

        def run():
            payload = records_module.record_delete(
                project_path(request),
                request.path_params["type"],
                _int_param(request.path_params["id"]),
                body,
                connections=connections,
                jobs=jobs,
            )
            return payload

        return await guard(run)

    async def table_plan(request: Request) -> JSONResponse:
        def run():
            db = connections.get(project_path(request))
            return records_module.delete_plan(
                db, request.path_params["table"], request.path_params["pk"]
            )

        return await guard(run)

    async def remove_row(request: Request) -> JSONResponse:
        body = await _body(request)

        def run():
            payload = records_module.delete_row(
                project_path(request),
                request.path_params["table"],
                request.path_params["pk"],
                body,
                connections=connections,
                jobs=jobs,
            )
            return payload

        return await guard(run)

    async def remove_rows(request: Request) -> JSONResponse:
        body = await _body(request)
        return await guard(lambda: {"plans": records_module.delete_rows(
            project_path(request), request.path_params["table"], body.get("rows"),
            connections=connections, jobs=jobs,
        )})

    async def merge(request: Request) -> JSONResponse:
        body = await _body(request)
        return await guard(lambda: merge_records.merge_records(project_path(request), request.path_params["type"], body,
                                                              connections=connections, jobs=jobs))

    async def clips(request: Request) -> JSONResponse:
        try:
            episode = _int_param(request.path_params["id"])
        except read_module.InvalidError as exc:
            return _fail(exc)
        if request.method == "GET":
            return await guard(lambda: timeline.clip_spans(connections.get(project_path(request)), episode))
        body = await _body(request)
        return await guard(lambda: timeline.save_spans(project_path(request), episode, body.get("changes"),
                                                      connections=connections, jobs=jobs))

    async def chapter(request: Request) -> JSONResponse:
        path = project_path(request)
        if request.method == "GET":
            return await guard(lambda: writing.library(connections.get(path)))
        body = await _body(request)
        if body.get("action") == "preview":
            return await guard(lambda: {"revision": data.revision(connections.get(path))})
        return await guard(lambda: writing.save(path, body, connections=connections, jobs=jobs))

    async def list_annotations(request: Request) -> JSONResponse:
        return await guard(lambda: author_notes.list_notes(connections.get(project_path(request))))

    async def mutate_annotations(request: Request) -> JSONResponse:
        action = request.path_params["action"]
        if action not in ("add", "edit", "delete", "clear"):
            return _fail(read_module.InvalidError("批注操作无效"))
        body = await _body(request)
        return await guard(lambda: author_notes.mutate(project_path(request), action, body,
                                                       jobs=jobs, connections=connections))

    return [
        Route("/api/projects/{projectId}/writing", chapter, methods=["GET", "POST"]),
        Route("/api/projects/{projectId}/annotations", list_annotations, methods=["GET"]),
        Route("/api/projects/{projectId}/annotations/{action}", mutate_annotations, methods=["POST"]),
        Route("/api/projects/{projectId}/timeline/{id}", clips, methods=["GET", "POST"]),
        Route("/api/projects/{projectId}/merge-records/{type}", merge, methods=["POST"]),
        Route("/api/projects/{projectId}/memory", memory_preview, methods=["POST"]),
        Route("/api/projects/{projectId}/beat-summary/apply", apply_summary, methods=["POST"]),
        Route("/api/projects/{projectId}/story-seed/apply", apply_seed, methods=["POST"]),
        Route("/api/projects/{projectId}/story-generate/apply", apply_generated, methods=["POST"]),
        Route("/api/projects/{projectId}/records/{type}/{id}", get_record, methods=["GET"]),
        Route("/api/projects/{projectId}/records/{type}", create_record, methods=["POST"]),
        Route("/api/projects/{projectId}/records/{type}/{id}/save", save_record, methods=["POST"]),
        Route("/api/projects/{projectId}/records/{type}/{id}/delete-plan", record_plan, methods=["GET"]),
        Route("/api/projects/{projectId}/records/{type}/{id}", remove_record, methods=["DELETE"]),
        Route("/api/projects/{projectId}/tables/{table}/delete-rows", remove_rows, methods=["POST"]),
        Route("/api/projects/{projectId}/tables/{table}/{pk}/delete-plan", table_plan, methods=["GET"]),
        Route("/api/projects/{projectId}/tables/{table}/{pk}", remove_row, methods=["DELETE"]),
    ]
