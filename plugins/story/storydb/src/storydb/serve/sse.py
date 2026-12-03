"""`/api/events`：SSE 事件流。

两种用法：

- 不带 `jobId`：先发一条 `snapshot`（作业快照），之后持续推送**所有作业**的新事件
  （按作业各自的 seq 增量读 jsonl），UI 的聚合器只维护一份作业表。
- 带 `jobId`：从 `jobs/<id>.jsonl` 按 `seq` 续推，支持 `Last-Event-ID` 头或
  `lastEventId` 查询参数。作业进入终态且事件读空后**主动关流**，让客户端
  的重连逻辑自然收敛（否则每个作业都要挂一个永不结束的连接）。
"""
from __future__ import annotations

import asyncio
import json
from typing import Any

from starlette.requests import Request
from starlette.responses import StreamingResponse

HEARTBEAT_SECONDS = 15.0
POLL_SECONDS = 0.05


def sse_frame(payload: dict[str, Any], *, event: str = "message", seq: int | None = None) -> str:
    lines: list[str] = []
    if seq is not None:
        lines.append(f"id: {seq}")
    lines.append(f"event: {event}")
    lines.append(f"data: {json.dumps(payload, ensure_ascii=False, default=str)}")
    return "\n".join(lines) + "\n\n"


def _resume_seq(request: Request) -> int:
    raw = request.headers.get("last-event-id") or request.query_params.get("lastEventId") or "0"
    try:
        return max(0, int(str(raw).strip()))
    except (TypeError, ValueError):
        return 0


def _events_response(generator) -> StreamingResponse:
    return StreamingResponse(
        generator,
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"},
    )


async def event_stream(request: Request, jobs=None) -> StreamingResponse:
    job_id = request.query_params.get("jobId") or request.query_params.get("job_id")
    if jobs is None or not job_id:
        return _events_response(_summary_stream(request, jobs))
    return _events_response(_job_stream(request, jobs, str(job_id)))


async def _summary_stream(request: Request, jobs) -> Any:
    """不分作业的实时流：先给快照，再持续推每本作业的新事件。

    快照让晚开的窗口也能看到已在跑的作业；之后只推增量，不重复历史。
    """
    snapshot = [job.as_dict() for job in jobs.list(limit=50)] if jobs is not None else []
    yield sse_frame({"type": "snapshot", "jobs": snapshot}, event="snapshot")
    # 快照里已经带了这些作业的当前状态，从它们各自的 seq 之后开始推增量；
    # 之后才出现的作业必须从 0 开始，否则会错过 queued/started，UI 永远停在「排队中」。
    offsets: dict[str, int] = {
        str(item.get("id")): int(item.get("seq") or 0) for item in snapshot if item.get("id")
    }
    idle = 0.0
    while not await request.is_disconnected():
        emitted = False
        try:
            records = jobs.list(limit=50)
        except Exception:  # pragma: no cover - 状态目录被清掉时流别炸
            records = []
        for job in records:
            job_id = job.id
            after = offsets.get(job_id, 0)
            batch = list(jobs.read_events(job_id, after_seq=after))
            for event in batch:
                seq = int(event.get("seq", after + 1))
                after = max(after, seq)
                offsets[job_id] = after
                emitted = True
                yield sse_frame(event, event=str(event.get("type", "message")), seq=seq)
        if emitted:
            idle = 0.0
        else:
            idle += POLL_SECONDS
            if idle >= HEARTBEAT_SECONDS:
                idle = 0.0
                yield ": keep-alive\n\n"
        await asyncio.sleep(POLL_SECONDS)


async def _job_stream(request: Request, jobs, job_id: str) -> Any:
    if jobs.maybe_get(job_id) is None:
        yield sse_frame(
            {"type": "error", "error": {"code": "E_JOB_NOT_FOUND", "message": f"没有作业 {job_id}"}},
            event="error",
        )
        return
    seq = _resume_seq(request)
    idle = 0.0
    while True:
        if await request.is_disconnected():
            return
        batch = list(jobs.read_events(job_id, after_seq=seq))
        for event in batch:
            seq = int(event.get("seq", seq + 1))
            yield sse_frame(event, event=str(event.get("type", "message")), seq=seq)
        job = jobs.maybe_get(job_id)
        if job is not None and job.terminal and not batch:
            return
        if batch:
            idle = 0.0
        else:
            idle += POLL_SECONDS
            if idle >= HEARTBEAT_SECONDS:
                idle = 0.0
                yield ": keep-alive\n\n"
        await asyncio.sleep(POLL_SECONDS)
