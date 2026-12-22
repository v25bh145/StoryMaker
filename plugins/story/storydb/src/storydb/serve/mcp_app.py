"""MCP 面：11 个 async 工具，建作业或读结果，绝不堵事件循环。

为什么不复用 `mcp/server.py` 的九个同步工具：mcp 1.30 的同步工具在事件循环里就地
执行（`mcp/server/fastmcp/utilities/func_metadata.py` 的 `else: fn(**kwargs)`），
一次 build 会把 `/api/health` 连同 SSE 一起卡住，而 dsh 的工具调用硬上限只有 60s。
所以这里只做「校验参数 → 建作业 / 读作业 → 立即返回」，等不等由 `wait_seconds` 说。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Mapping

from ..errors import StoryDBError
from ..model_api import checked_models, worker_model_env
from . import preflight
from . import read as read_module
from .jobs import JobManager, JobNotFound
from .read import ConnectionCache, InvalidError
from .runners import trim_warnings

#: dsh 的工具调用硬上限是 60s（`dsh-mcp-client/lib/index.js:766`），留 15s 余量。
MAX_WAIT_SECONDS = 45

JOB_TOOLS = ("build_text", "build_video", "video_add_episode", "arrange", "render", "template")
READ_TOOLS = ("job_status", "job_cancel", "jobs", "overview", "review_queue")


def _error(exc: BaseException) -> dict[str, Any]:
    return {
        "ok": False,
        "error": {
            "code": getattr(exc, "code", "E_INTERNAL"),
            "message": str(exc),
            "details": getattr(exc, "details", {}),
        },
    }


def _wait_seconds(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise InvalidError("wait_seconds 必须是数字", details={"waitSeconds": value})
    seconds = int(value)
    if seconds < 0:
        raise InvalidError("wait_seconds 不能为负", details={"waitSeconds": seconds})
    if seconds > MAX_WAIT_SECONDS:
        raise InvalidError(
            f"wait_seconds 上限 {MAX_WAIT_SECONDS}s",
            details={"waitSeconds": seconds, "max": MAX_WAIT_SECONDS},
        )
    return seconds


def _require_str(args: Mapping[str, Any], key: str) -> str:
    value = args.get(key)
    if not isinstance(value, str) or not value:
        raise InvalidError(f"{key} 必填", details={"field": key})
    return value


def _job_payload(job: Any) -> dict[str, Any]:
    return {
        "ok": True,
        "jobId": job.id,
        "kind": job.kind,
        "state": job.state,
        "phase": job.phase,
        "progress": job.progress,
        "result": job.result,
        "error": job.error,
        "cancelRequested": bool(job.cancel_requested),
        "createdAt": job.created_at,
        "startedAt": job.started_at,
        "finishedAt": job.finished_at,
    }


def create_server(*, jobs: JobManager, connections: ConnectionCache, name: str = "storydb") -> Any:
    try:
        from mcp.server.fastmcp import FastMCP
    except ImportError as exc:  # pragma: no cover - 可选依赖
        raise RuntimeError("MCP 适配层需要 mcp 1.x；请安装 `storydb[mcp]`") from exc

    server = FastMCP(name)

    async def run_job(kind: str, db_path: str, args: dict[str, Any], wait_seconds: int, models: dict[str, Any] | None) -> dict[str, Any]:
        try:
            seconds = _wait_seconds(wait_seconds)
            config = checked_models(models)
            if kind in preflight.VIDEO_KINDS:
                preflight.check_video(args, config)
            job = jobs.submit(kind, db_path, args, env_extra=worker_model_env(config))
        except StoryDBError as exc:
            return _error(exc)
        if seconds == 0:
            return _job_payload(job)
        return _job_payload(await jobs.settle(job.id, seconds))

    # ------------------------------------------------------------ 写作业
    @server.tool()
    async def build_text(
        source: str,
        db_path: str,
        kind: str | None = None,
        overwrite: bool = False,
        work_dir: str | None = None,
        wait_seconds: int = 0,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """从 txt/epub 抽取原型层并忠实编排（T0/T1/T2/T3）。长作业，返回 jobId。"""
        return await run_job(
            "build_text",
            db_path,
            {"source": source, "db_path": db_path, "kind": kind, "overwrite": overwrite, "work_dir": work_dir},
            wait_seconds,
            models,
        )

    @server.tool()
    async def build_video(
        source: str,
        db_path: str | None = None,
        overwrite: bool = False,
        work_dir: str | None = None,
        manuscript_title: str | None = None,
        episode_no: int = 1,
        skip_ocr: bool = False,
        skip_vlm: bool = False,
        wait_seconds: int = 0,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """从视频文件建库（探测 / 台词 / 切镜 / 聚场 / 聚拍）。长作业，返回 jobId。"""
        db = db_path or str(Path(source).with_suffix(".db"))
        return await run_job(
            "build_video",
            db,
            {
                "source": source,
                "db_path": db_path,
                "overwrite": overwrite,
                "work_dir": work_dir,
                "manuscript_title": manuscript_title,
                "episode_no": episode_no,
                "skip_ocr": skip_ocr,
                "skip_vlm": skip_vlm,
            },
            wait_seconds,
            models,
        )

    @server.tool()
    async def video_add_episode(
        source: str,
        db_path: str,
        manuscript_id: int,
        work_dir: str | None = None,
        wait_seconds: int = 0,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """把新一集视频并入已有库。长作业，返回 jobId。"""
        return await run_job(
            "video_add_episode",
            db_path,
            {"source": source, "db_path": db_path, "manuscript_id": manuscript_id, "work_dir": work_dir},
            wait_seconds,
            models,
        )

    @server.tool()
    async def arrange(
        db_path: str,
        prompt: str,
        mode: str = "text",
        episode_count: int | None = None,
        report_path: str | None = None,
        wait_seconds: int = 0,
        models: dict[str, Any] | None = None,
        form: str | None = None,
    ) -> dict[str, Any]:
        """在已有原型库上追加一份编排 manuscript。长作业，返回 jobId。"""
        return await run_job(
            "arrange",
            db_path,
            {
                "db_path": db_path,
                "prompt": prompt,
                "mode": mode,
                "form": form,
                "episode_count": episode_count,
                "report_path": report_path,
            },
            wait_seconds,
            models,
        )

    @server.tool()
    async def render(
        db_path: str,
        manuscript_ids: list[int],
        prompt: str,
        out_dir: str,
        include_heading: bool = True,
        wait_seconds: int = 0,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """按 manuscript 逐集生成正文。长作业，返回 jobId。"""
        return await run_job(
            "render",
            db_path,
            {
                "db_path": db_path,
                "manuscript_ids": list(manuscript_ids),
                "prompt": prompt,
                "out_dir": out_dir,
                "include_heading": include_heading,
            },
            wait_seconds,
            models,
        )

    @server.tool()
    async def template(
        action: str,
        db_path: str,
        out_db: str,
        prompt: str = "",
        wait_seconds: int = 0,
        models: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """抽象模板（action=abstract）或套用模板（action=instantiate）。长作业，返回 jobId。"""
        if action not in ("abstract", "instantiate"):
            return _error(InvalidError("action 只能是 abstract 或 instantiate", details={"action": action}))
        return await run_job(
            "template",
            db_path,
            {"action": action, "db_path": db_path, "template_db": db_path, "out_db": out_db, "prompt": prompt},
            wait_seconds,
            models,
        )

    # ------------------------------------------------------------ 读作业
    @server.tool()
    async def job_status(job_id: str) -> dict[str, Any]:
        """查一个作业的当前状态与（若已完成的）裁剪结果。"""
        try:
            return _job_payload(jobs.get(job_id))
        except StoryDBError as exc:
            return _error(exc)

    @server.tool()
    async def job_cancel(job_id: str) -> dict[str, Any]:
        """请求取消作业：1.5s 宽限后升级为 terminate/kill。"""
        try:
            jobs.cancel(job_id)
        except JobNotFound as exc:
            return _error(exc)
        return _job_payload(jobs.get(job_id))

    @server.tool(name="jobs")
    async def jobs_list(limit: int = 20) -> dict[str, Any]:
        """最近的作业（新到旧）。"""
        items = [
            {
                "jobId": job.id,
                "kind": job.kind,
                "dbPath": job.db_path,
                "state": job.state,
                "phase": job.phase,
                "progress": job.progress,
                "createdAt": job.created_at,
                "finishedAt": job.finished_at,
            }
            for job in jobs.list(limit=max(1, min(int(limit), 100)))
        ]
        return {"ok": True, "items": items}

    @server.tool()
    async def overview(db_path: str) -> dict[str, Any]:
        """按故事表统计一本库的概览。"""
        try:
            return {"ok": True, **read_module.overview(connections.get(db_path))}
        except StoryDBError as exc:
            return _error(exc)

    @server.tool()
    async def review_queue(db_path: str, issue: str | None = None, after: int = 0, limit: int = 50) -> dict[str, Any]:
        """审阅队列（默认 50 行，带键集游标）。"""
        try:
            payload = read_module.review(connections.get(db_path), issue=issue, after=after, limit=limit)
            return {"ok": True, **payload}
        except StoryDBError as exc:
            return _error(exc)

    return server


__all__ = ["create_server", "MAX_WAIT_SECONDS", "JOB_TOOLS", "READ_TOOLS", "trim_warnings"]
