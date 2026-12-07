"""`/api/*` 路由：健康、关闭、作业、事件流。

只做协议转换：解析参数、调 `JobManager`、把异常翻译成状态码。领域逻辑在
worker 里，鉴权在 `BearerAuth` 里。
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Callable

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from ..errors import StoryDBError
from ..model_api import checked_models, worker_model_env
from . import health as health_module
from .errors_map import error_payload
from . import preflight
from .jobs import JobBusy, JobError, JobManager, JobNotFound
from .sse import event_stream


async def _body(request: Request) -> dict[str, Any]:
    try:
        payload = await request.json()
    except Exception:  # noqa: BLE001 - 空 body / 坏 JSON 都当空字段处理
        return {}
    return payload if isinstance(payload, dict) else {}


def build_routes(
    *,
    token: str,
    state_dir: Path,
    health: Callable[[], dict[str, Any]] = health_module.health_payload,
    on_shutdown: Callable[[], None] | None = None,
    jobs: JobManager | None = None,
) -> list[Route]:
    async def health_endpoint(request: Request) -> JSONResponse:
        payload = dict(health())
        payload.setdefault("ok", True)
        payload["stateDir"] = str(state_dir)
        if jobs is not None:
            payload["jobs"] = len(jobs.list(limit=1000))
        return JSONResponse(payload)

    async def shutdown_endpoint(request: Request) -> JSONResponse:
        if on_shutdown is not None:
            on_shutdown()
        return JSONResponse({"ok": True, "stopping": True}, status_code=202)

    async def events_endpoint(request: Request):
        return await event_stream(request, jobs)

    async def jobs_create(request: Request) -> JSONResponse:
        if jobs is None:
            return JSONResponse(error_payload(JobError("未启用作业表")), status_code=503)
        body = await _body(request)
        kind = body.get("kind")
        db_path = body.get("dbPath") or body.get("db_path")
        if not kind:
            return JSONResponse(error_payload(JobError("缺少 kind", details={"field": "kind"})), status_code=400)
        if not db_path and (kind in {"fake"}):
            db_path = str(Path(state_dir) / "jobs" / "fake.db")
        if not db_path:
            return JSONResponse(error_payload(JobError("缺少 dbPath", details={"field": "dbPath"})), status_code=400)
        args = body.get("args") or {}
        try:
            if not isinstance(args, dict):
                raise JobError("args 必须是对象")
            models = checked_models(body.get("models"))
            if str(kind) in preflight.VIDEO_KINDS:
                preflight.check_video(args, models)
            job = jobs.submit(str(kind), str(db_path), args, env_extra=worker_model_env(models))
        except JobBusy as exc:
            return JSONResponse(error_payload(exc), status_code=409)
        except StoryDBError as exc:
            return JSONResponse(error_payload(exc), status_code=400)
        return JSONResponse({"ok": True, "job": job.as_dict()}, status_code=202)

    def job_payload(job: Any, *, detail: bool = False) -> dict[str, Any]:
        payload = job.as_dict()
        payload["provider"] = "story"
        if detail:
            payload["logAvailable"] = jobs is not None and jobs.log_path(job.id).is_file()
        return payload

    async def jobs_index(request: Request) -> JSONResponse:
        if jobs is None:
            return JSONResponse({"ok": True, "jobs": [], "total": 0})
        try:
            limit = int(request.query_params.get("limit", "50"))
            offset = int(request.query_params.get("offset", "0"))
        except ValueError:
            return JSONResponse(error_payload(JobError("limit/offset 必须是整数")), status_code=400)
        if limit < 1 or limit > 200 or offset < 0:
            return JSONResponse(error_payload(JobError("limit 必须在 1..200，offset 不能为负")), status_code=400)
        q = request.query_params.get("q") or None
        state = request.query_params.get("state") or None
        selected = jobs.list(limit=limit, offset=offset, q=q, state=state)
        return JSONResponse(
            {
                "ok": True,
                "jobs": [job_payload(job) for job in selected],
                "total": jobs.count(q=q, state=state),
            }
        )

    async def job_detail(request: Request) -> JSONResponse:
        if jobs is None:
            return JSONResponse(error_payload(JobNotFound("未启用作业表")), status_code=404)
        job_id = request.path_params["jobId"]
        try:
            job = jobs.get(job_id)
        except JobNotFound as exc:
            return JSONResponse(error_payload(exc), status_code=404)
        return JSONResponse({"ok": True, "job": job_payload(job, detail=True)})

    async def job_logs(request: Request) -> JSONResponse:
        if jobs is None:
            return JSONResponse(error_payload(JobNotFound("未启用作业表")), status_code=404)
        job_id = request.path_params["jobId"]
        if not re.fullmatch(r"[a-f0-9]{12}", job_id):
            return JSONResponse(error_payload(JobError("非法作业 id", details={"jobId": job_id})), status_code=400)
        try:
            jobs.get(job_id)
        except JobNotFound as exc:
            return JSONResponse(error_payload(exc), status_code=404)
        try:
            tail = int(request.query_params.get("tail", "200"))
        except ValueError:
            return JSONResponse(error_payload(JobError("tail 必须是整数")), status_code=400)
        if tail < 1:
            return JSONResponse(error_payload(JobError("tail 必须大于 0")), status_code=400)
        tail = min(tail, 2000)
        path = jobs.log_path(job_id)
        if not path.is_file():
            return JSONResponse(error_payload(JobNotFound("日志不存在", details={"jobId": job_id})), status_code=404)
        size = path.stat().st_size
        limit_bytes = 1024 * 1024
        read_size = min(size, limit_bytes)
        with path.open("rb") as handle:
            handle.seek(size - read_size)
            data = handle.read()
        text = data.decode("utf-8", errors="replace")
        if read_size < size:
            text = text.split("\n", 1)[-1]
        lines = text.splitlines()
        truncated = size > read_size or len(lines) > tail
        body = "\n".join(lines[-tail:])
        return JSONResponse(
            {
                "ok": True,
                "text": body,
                "truncated": truncated,
                "bytes": size,
                "lines": len(body.splitlines()),
            }
        )

    async def job_cancel(request: Request) -> JSONResponse:
        if jobs is None:
            return JSONResponse(error_payload(JobNotFound("未启用作业表")), status_code=404)
        job_id = request.path_params["jobId"]
        try:
            job = jobs.cancel(job_id)
        except JobNotFound as exc:
            return JSONResponse(error_payload(exc), status_code=404)
        return JSONResponse({"ok": True, "job": job.as_dict()}, status_code=202)

    async def job_control(request: Request) -> JSONResponse:
        if jobs is None:
            return JSONResponse(error_payload(JobError("未启用作业表")), status_code=503)
        body = await _body(request)
        job_id = request.path_params["jobId"]
        try:
            if request.url.path.endswith("/pause"):
                job = jobs.pause(job_id)
            else:
                current = jobs.get(job_id)
                models = checked_models(body.get("models")) if "models" in body else None
                if current.kind in preflight.VIDEO_KINDS and models is not None:
                    preflight.check_video(current.args, models)
                job = jobs.resume(job_id, env_extra=worker_model_env(models) if models is not None else None)
        except JobNotFound as exc:
            return JSONResponse(error_payload(exc), status_code=404)
        except StoryDBError as exc:
            return JSONResponse(error_payload(exc), status_code=400)
        return JSONResponse({"ok": True, "job": job.as_dict()}, status_code=202)

    async def job_workers(request: Request) -> JSONResponse:
        if jobs is None:
            return JSONResponse(error_payload(JobError("未启用作业表")), status_code=503)
        try:
            jobs.set_workers((await _body(request)).get("maxWorkers"))
        except JobError as exc:
            return JSONResponse(error_payload(exc), status_code=400)
        return JSONResponse({"ok": True, "maxWorkers": jobs.max_workers})

    async def job_events(request: Request) -> JSONResponse:
        """事件分页读：给宿主的快照补齐用，SSE 才是常规通道。"""
        if jobs is None:
            return JSONResponse({"ok": True, "events": [], "job": None})
        job_id = request.path_params["jobId"]
        try:
            job = jobs.get(job_id)
        except JobNotFound as exc:
            return JSONResponse(error_payload(exc), status_code=404)
        try:
            after = int(request.query_params.get("after", "0"))
        except ValueError:
            after = 0
        events = list(jobs.read_events(job_id, after_seq=after))
        return JSONResponse({"ok": True, "job": job.as_dict(), "events": events})

    return [
        Route("/api/health", health_endpoint, methods=["GET"]),
        Route("/api/shutdown", shutdown_endpoint, methods=["POST"]),
        Route("/api/events", events_endpoint, methods=["GET"]),
        Route("/api/jobs", jobs_create, methods=["POST"]),
        Route("/api/jobs", jobs_index, methods=["GET"]),
        Route("/api/jobs/concurrency", job_workers, methods=["POST"]),
        Route("/api/jobs/{jobId}", job_detail, methods=["GET"]),
        Route("/api/jobs/{jobId}/logs", job_logs, methods=["GET"]),
        Route("/api/jobs/{jobId}/cancel", job_cancel, methods=["POST"]),
        Route("/api/jobs/{jobId}/pause", job_control, methods=["POST"]),
        Route("/api/jobs/{jobId}/resume", job_control, methods=["POST"]),
        Route("/api/jobs/{jobId}/events", job_events, methods=["GET"]),
    ]
