"""作业表：写锁、worker 监管、事件日志、取消升级。

不变量：

- 一个库路径（realpath）同一时刻只允许一个**写**作业；冲突立即 `E_JOB_BUSY`，不排队。
- 事件只写一处：`<state-dir>/jobs/<id>.jsonl`。SSE 从文件尾读，重启也能续。
- 作业状态只由 `_drain` / `_finalize` 改，取消线程只改 `cancel_requested` 与发信号。
"""
from __future__ import annotations

import asyncio
import json
import os
import signal
import subprocess
import logging
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator

from ..errors import StoryDBError
from ..fsutil import fsync_dir, fsync_file
from . import cleanup as cleanup_module
from .kinds import KINDS, JobKind, register_kind
from .history import History, request_history

logger = logging.getLogger("storydb.serve.jobs")

JOBS_DIR = "jobs"
STOP_GRACE_SECONDS = 0.35
STOP_TERM_SECONDS = 0.30
TERMINAL_STATES = frozenset({"succeeded", "failed", "cancelled"})
ACTIVE_STATES = frozenset({"queued", "running", "pausing"})


class JobError(StoryDBError):
    code = "E_JOB"


class JobBusy(JobError):
    code = "E_JOB_BUSY"

    def __init__(self, db_path: str, job_id: str) -> None:
        super().__init__(
            f"{db_path} 上已有作业在写",
            details={"dbPath": db_path, "jobId": job_id},
        )
        self.job_id = job_id


class JobNotFound(JobError):
    code = "E_JOB_NOT_FOUND"




def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _work_dir(job: "Job") -> str | None:
    args = job.args or {}
    value = args.get("work_dir") or args.get("workDir")
    return str(value) if value else None


def resolve_db(db_path: str | Path) -> str:
    return str(Path(db_path).expanduser().resolve())


# Subtasks report local counts. Only successful worker finalization owns 100%.
_TEXT_STAGES = {
    "读取原文并筛选非正文": (0, 2), "R1 parse": (2, 48),
    "R1b coalesce short beats": (48, 49), "R2a merge beats": (49, 54),
    "R2b merge entities": (54, 64), "R2c dedupe entities by name": (64, 65),
    "R3 resolve locations": (65, 66), "R5 global passes": (66, 67),
    "叙事结构判定": (67, 96), "保存故事库": (97, 99),
}
_VIDEO_STAGES = {
    "读取视频": (0, 2), "提取台词": (2, 14), "筛选非剧情字幕": (14, 15),
    "识别镜头": (15, 16), "分析画面内容": (16, 55), "划分场景": (55, 63),
    "提取关键情节": (63, 70), "整理故事资料": (70, 76),
    "R2b merge entities": (76, 80), "R2c dedupe entities by name": (80, 81),
    "R3 resolve locations": (81, 82), "R5 global passes": (82, 83),
    "叙事结构判定": (83, 96), "保存故事库": (97, 99),
}


def _progress(kind, event, previous):
    result = {k: event[k] for k in ("done", "total", "note") if k in event}
    stage = event.get("stage")
    total, done = result.get("total"), result.get("done")
    fraction = done / total if total and total > 0 and done is not None else 0
    if kind in ("build_text", "build_video"):
        stages = _TEXT_STAGES if kind == "build_text" else _VIDEO_STAGES
        start, end = stages.get(stage, (0, 0))
        if stage in ("R1 parse", "R2a merge beats", "R2b merge entities", "叙事结构判定", "分析画面内容", "整理故事资料"):
            start += (end - start) * fraction
        result["percent"] = min(99, max(previous.get("percent", 0), int(start)))
    elif kind == "story_generate":
        result["percent"] = min(99, max(previous.get("percent", 0), int(100 * fraction)))
    return result


@dataclass
class Job:
    id: str
    kind: str
    db_path: str
    args: dict[str, Any] = field(default_factory=dict)
    state: str = "queued"
    phase: str = ""
    progress: dict[str, Any] = field(default_factory=dict)
    activity: str = ""
    usage: dict[str, Any] | None = None
    warnings: list[dict[str, Any]] = field(default_factory=list)
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    seq: int = 0
    created_at: str = field(default_factory=_now)
    started_at: str | None = None
    finished_at: str | None = None
    cancel_requested: bool = False
    interrupted: bool = False
    resumable: bool = True
    auto_resume: bool = False
    attempts: int = 0
    pid: int | None = None
    history_id: str | None = None
    history_session: str | None = None

    @property
    def terminal(self) -> bool:
        return self.state in TERMINAL_STATES

    def progress_update(self) -> dict[str, Any]:
        return {
            "state": self.state,
            "phase": self.phase,
            "activity": self.activity,
            "progress": dict(self.progress),
            "cancelRequested": self.cancel_requested,
        }

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "historyId": self.history_id,
            "historySession": self.history_session,
            "kind": self.kind,
            "dbPath": self.db_path,
            "args": self.args,
            **self.progress_update(),
            "usage": self.usage,
            "warnings": self.warnings,
            "result": self.result,
            "error": self.error,
            "seq": self.seq,
            "createdAt": self.created_at,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "interrupted": self.interrupted,
            "resumable": self.resumable,
            "autoResume": self.auto_resume,
            "attempts": self.attempts,
            "pid": self.pid,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "Job":
        job = cls(
            id=str(raw["id"]),
            kind=str(raw["kind"]),
            db_path=str(raw.get("dbPath", "")),
            args=dict(raw.get("args") or {}),
        )
        job.history_id = raw.get("historyId")
        job.history_session = raw.get("historySession")
        job.state = str(raw.get("state", "queued"))
        job.phase = str(raw.get("phase", ""))
        job.progress = dict(raw.get("progress") or {})
        job.activity = str(raw.get("activity") or "")
        job.usage = raw.get("usage")
        job.warnings = list(raw.get("warnings") or [])
        job.result = raw.get("result")
        job.error = raw.get("error")
        job.seq = int(raw.get("seq", 0))
        job.created_at = str(raw.get("createdAt", job.created_at))
        job.started_at = raw.get("startedAt")
        job.finished_at = raw.get("finishedAt")
        job.cancel_requested = bool(raw.get("cancelRequested", False))
        job.interrupted = bool(raw.get("interrupted", False))
        job.pid = raw.get("pid")
        job.resumable = bool(raw.get("resumable", False))
        job.auto_resume = bool(raw.get("autoResume", False))
        job.attempts = int(raw.get("attempts", 0))
        return job


class JobManager:
    def __init__(
        self,
        state_dir: str | Path,
        *,
        max_workers: int = 2,
        python: str | None = None,
        worker_module: str = "storydb.serve.worker",
        on_finish: "Callable[[Job], None] | None" = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self.state_dir = Path(state_dir).expanduser()
        self.dir = self.state_dir / JOBS_DIR
        self.dir.mkdir(parents=True, exist_ok=True)
        self.max_workers = max(1, int(max_workers))
        self.python = python or sys.executable
        self.worker_module = worker_module
        self._lock = threading.RLock()
        self._jobs: dict[str, Job] = {}
        self._owners: dict[str, str] = {}
        self.history = History(self.state_dir)
        self._history_jobs = {}
        self._env_extra: dict[str, dict[str, str]] = {}
        self._external: dict[str, str] = {}
        self._on_finish = on_finish
        self._on_progress = on_progress
        self._procs: dict[str, subprocess.Popen] = {}
        self._drainers: set[threading.Thread] = set()
        self._stopping = False

    # ---------------------------------------------------------------- 路径
    def record_path(self, job_id: str) -> Path:
        return self.dir / f"{job_id}.json"

    def events_path(self, job_id: str) -> Path:
        return self.dir / f"{job_id}.jsonl"

    def log_path(self, job_id: str) -> Path:
        return self.dir / f"{job_id}.log"

    def cancel_path(self, job_id: str) -> Path:
        return self.dir / f"{job_id}.cancel"

    def _commit_path(self, job_id: str) -> Path:
        return self.dir / f"{job_id}.commit"

    # ---------------------------------------------------------------- 查询
    def get(self, job_id: str) -> Job:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            raise JobNotFound(f"没有作业 {job_id}", details={"jobId": job_id})
        return job

    def maybe_get(self, job_id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(job_id)

    def _filtered(self, *, q: str | None = None, state: str | None = None) -> list[Job]:
        with self._lock:
            jobs = list(self._jobs.values())
        if state:
            jobs = [job for job in jobs if (
                "cancel_requested" if not job.terminal and job.cancel_requested else job.state
            ) == state]
        if q:
            needle = q.lower()

            def hit(job: Job) -> bool:
                if needle in job.id.lower() or needle in job.kind.lower() or needle in job.db_path.lower():
                    return True
                return bool(job.error and needle in str(job.error).lower())

            jobs = [job for job in jobs if hit(job)]
        jobs.sort(key=lambda item: item.created_at, reverse=True)
        return jobs

    def list(
        self,
        *,
        limit: int = 50,
        offset: int = 0,
        q: str | None = None,
        state: str | None = None,
    ) -> list[Job]:
        jobs = self._filtered(q=q, state=state)
        start = max(0, int(offset))
        return jobs[start : start + max(0, int(limit))]

    def progress_snapshot(self, *, limit: int = 50) -> list[dict[str, Any]]:
        """Capture the job state and its event sequence under the same lock."""
        with self._lock:
            return [job.as_dict() for job in self.list(limit=limit)]

    def count(self, *, q: str | None = None, state: str | None = None) -> int:
        return len(self._filtered(q=q, state=state))

    # ---------------------------------------------------------------- 提交
    def submit(
        self,
        kind: str,
        db_path: str | Path,
        args: dict[str, Any] | None = None,
        *,
        env_extra: dict[str, str] | None = None,
    ) -> Job:
        spec = KINDS.get(kind)
        if spec is None:
            raise JobError(f"未知作业类型 {kind}", details={"kind": kind, "known": sorted(KINDS)})
        path = resolve_db(db_path) if spec.writes or kind in {"beat_summary", "story_context", "story_generate", "story_seed", "continuity"} else ""
        job_id = uuid.uuid4().hex[:12]
        history = request_history.get()
        capture_job = history and kind in {"build_text", "build_video", "init_story", "video_add_episode", "arrange", "template", "render"}
        target = resolve_db((args or {}).get("out_db") or path) if kind == "template" else path
        with self._lock:
            if spec.writes:
                for destination in {path, target}:
                    owner = self._owners.get(destination) or self._external.get(destination)
                    if owner is not None:
                        raise JobBusy(destination, owner)
                if capture_job:
                    self._history_jobs[job_id] = (history.session, target, self.history.begin(history.session, target))
                for destination in {path, target}:
                    self._owners[destination] = job_id
            job = Job(id=job_id, kind=kind, db_path=path, args=dict(args or {}))
            if env_extra:
                self._env_extra[job.id] = dict(env_extra)
            self._jobs[job.id] = job
            self._append(job, {"type": "queued"})
            self._write_record(job)
            self._pump()
            return job

    def cancel(self, job_id: str) -> Job:
        with self._lock:
            job = self.get(job_id)
            if job.terminal or job.cancel_requested:
                return job
            stopping = job.state == "pausing"
            job.cancel_requested = True
            self._append(job, {"type": "cancel-requested"})
            self._write_record(job)
            self.cancel_path(job.id).touch()
            queued = job.state in {"queued", "paused"}
            proc = self._procs.get(job.id)
        if queued:
            self._finalize(job, 0, forced="cancelled")
            return job
        if proc is not None and not stopping:
            self._stop_worker(job, proc)
        return job

    def pause(self, job_id: str, *, auto_resume: bool = False) -> Job:
        with self._lock:
            job = self.get(job_id)
            if job.state not in {"queued", "running"} or job.cancel_requested:
                return job
            job.auto_resume = auto_resume
            job.state = "pausing" if job.state == "running" else "paused"
            self._append(job, {"type": job.state})
            self._write_record(job)
            if job.state == "pausing":
                self.cancel_path(job.id).touch()
                proc = self._procs.get(job.id)
                if proc is not None and not auto_resume:
                    self._stop_worker(job, proc)
            return job

    def resume(self, job_id: str, *, env_extra: dict[str, str] | None = None) -> Job:
        with self._lock:
            job = self.get(job_id)
            if job.state != "paused" or job.cancel_requested or self._stopping:
                return job
            if env_extra is not None:
                self._env_extra[job.id] = dict(env_extra)
            self.cancel_path(job.id).unlink(missing_ok=True)
            job.state = "queued"
            job.auto_resume = False
            job.cancel_requested = False
            job.error = None
            job.finished_at = None
            self._append(job, {"type": "queued"})
            self._write_record(job)
            self._pump()
            return job

    def set_workers(self, count: int) -> None:
        if type(count) is not int or not 1 <= count <= 8:
            raise JobError("并发任务数必须为 1 到 8")
        with self._lock:
            self.max_workers = count
            self._pump()

    def _result_path(self, job: Job) -> Path:
        return self.dir / f"{job.id}.result"

    def _saved_result(self, job: Job) -> dict | None:
        try:
            result = json.loads(self._result_path(job).read_text(encoding="utf-8"))
            return result if isinstance(result, dict) else None
        except (OSError, ValueError):
            return None

    # ---------------------------------------------------------------- 外部写者
    @contextmanager
    def write_guard(self, db_path: str | Path, owner: str = "review", *, capture: bool = True):
        """非作业的短写（审阅修复、通用编辑、迁移）走同一把写锁，避免和作业互相覆盖。"""
        path = resolve_db(db_path)
        with self._lock:
            current = self._owners.get(path) or self._external.get(path)
            if current is not None:
                raise JobBusy(path, current)
            self._external[path] = owner
        request = request_history.get() if capture else None
        try:
            snapshot = self.history.begin(request.session, path) if request else None
            try:
                yield
            finally:
                if snapshot is not None:
                    request.entry = self.history.finish(request.session, path, snapshot)
        finally:
            with self._lock:
                if self._external.get(path) == owner:
                    self._external.pop(path, None)

    async def settle(self, job_id: str, wait_seconds: int) -> "Job":
        """等作业到终态或等到上限；两种结局都返回作业本身（不抛超时）。

        用 `asyncio.sleep` 而不是 `time.sleep`：等待期间事件循环还要接 health 与 SSE。
        """
        deadline = time.monotonic() + max(0, wait_seconds)
        while True:
            job = self.get(job_id)
            if job.terminal or time.monotonic() >= deadline:
                return job
            await asyncio.sleep(0.1)

    def writing_job(self, db_path: str | Path) -> str | None:
        with self._lock:
            return self._owners.get(resolve_db(db_path)) or self._external.get(resolve_db(db_path))

    # ---------------------------------------------------------------- 调度
    def _pump(self) -> None:
        with self._lock:
            if self._stopping:
                return
            running = len(self._procs)
            for job in sorted(self._jobs.values(), key=lambda item: item.created_at):
                if running >= self.max_workers:
                    return
                if job.state != "queued" or job.cancel_requested:
                    continue
                running += 1
                self._start(job)

    def _start(self, job: Job) -> None:
        job.state = "running"
        job.attempts += 1
        job.started_at = job.started_at or _now()
        cleanup_module.sweep_project_dir(job.db_path)
        cleanup_module.sweep_work_dir(_work_dir(job))
        self._commit_path(job.id).unlink(missing_ok=True)
        record = self.record_path(job.id)
        self._write_record(job)
        self._append(job, {"type": "started"})
        log = self.log_path(job.id).open("a", encoding="utf-8")
        env = self._worker_env(job)
        env["PYTHONUNBUFFERED"] = "1"
        source = str(Path(__file__).resolve().parents[2])
        env["PYTHONPATH"] = source + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        python_flags = ["-B"] if sys.dont_write_bytecode else []
        proc = subprocess.Popen(
            [self.python, *python_flags, "-m", self.worker_module, "--job-file", str(record)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=log,
            text=True,
            bufsize=1,
            env=env,
            cwd=str(self.state_dir),
            start_new_session=os.name != "nt",
        )
        job.pid = proc.pid
        self._procs[job.id] = proc
        self._append(job, {"type": "worker", "pid": proc.pid})
        self._write_record(job)
        drainer = threading.Thread(target=self._drain, args=(job, proc, log), daemon=True)
        self._drainers.add(drainer)
        drainer.start()

    def _worker_env(self, job: Job) -> dict[str, str]:
        """Pass per-request secrets to the worker without writing them to the job record."""
        from ..model_api import WORKER_MODELS
        env = os.environ.copy()
        env.pop(WORKER_MODELS, None)
        env["STORYDB_STATE_DIR"] = str(self.state_dir)
        env["PYTHONUNBUFFERED"] = "1"
        source = str(Path(__file__).resolve().parents[2])
        env["PYTHONPATH"] = source + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        env.update(self._env_extra.get(job.id, {}))
        return env

    def _drain(self, job: Job, proc: subprocess.Popen, log) -> None:
        try:
            assert proc.stdout is not None
            for line in proc.stdout:
                text = line.strip()
                if not text:
                    continue
                try:
                    payload = json.loads(text)
                except ValueError:
                    self._append(job, {"type": "log", "message": text})
                    continue
                if isinstance(payload, dict):
                    self._ingest(job, payload)
                else:  # pragma: no cover - worker 只会写对象
                    self._append(job, {"type": "log", "message": text})
            proc.wait(timeout=30)
        except Exception as exc:  # pragma: no cover - 兜底
            self._append(job, {"type": "log", "message": f"读取 worker 输出失败：{exc}"})
        finally:
            try:
                log.close()
            except Exception:
                pass
        try:
            self._finalize(job, proc.returncode if proc.returncode is not None else 1)
        finally:
            with self._lock:
                self._drainers.discard(threading.current_thread())

    def _ingest(self, job: Job, payload: dict[str, Any]) -> None:
        kind = payload.get("type")
        # The process exit and manager finalization determine the terminal state.
        if kind in {"finished", "cancelled"}:
            return
        with self._lock:
            if kind == "phase":
                job.phase = str(payload.get("label") or payload.get("stage", ""))
                job.progress = _progress(job.kind, payload, job.progress)
                job.activity = str(payload.get("note") or job.phase)
            elif kind == "warning":
                job.warnings.append(payload)
            elif kind == "usage":
                job.usage = dict(payload.get("usage") or {})
            elif kind == "usage_delta":
                previous = job.usage or {}
                delta = payload.get("usage") or {}
                job.usage = {key: previous.get(key, 0) + delta.get(key, 0)
                             for key in ("prompt_tokens", "completion_tokens", "total_tokens", "calls")}
                payload = {"type": "usage", "usage": job.usage}
            elif kind == "result":
                job.result = payload.get("result")
            elif kind == "error":
                job.error = payload.get("error") or {"code": "E_WORKER", "message": "worker 未给出错误"}
            self._append(job, payload)

    def _finalize(self, job: Job, returncode: int, *, forced: str | None = None) -> None:
        with self._lock:
            if job.terminal:
                return
            saved = self._saved_result(job)
            self._commit_path(job.id).unlink(missing_ok=True)
            if job.state == "pausing" and not job.cancel_requested and returncode != 0 and saved is None:
                job.state = "paused"
                job.pid = None
                job.error = None
                self._procs.pop(job.id, None)
                self.cancel_path(job.id).unlink(missing_ok=True)
                self._append(job, {"type": "paused"})
                self._write_record(job)
                self._pump()
                return
            if saved is not None:
                job.result = saved
                job.error = None
                job.cancel_requested = False
                returncode = 0
                forced = None
            if forced == "cancelled" or job.cancel_requested or returncode == 3:
                job.state = "cancelled"
            elif job.error is not None or returncode != 0:
                job.state = "failed"
                if job.error is None:
                    job.error = {
                        "code": "E_WORKER_EXIT",
                        "message": f"worker 退出码 {returncode}",
                    }
            else:
                job.state = "succeeded"
            job.finished_at = _now()
            if job.state == "succeeded":
                job.progress = {**job.progress, "percent": 100}
            job.pid = None
            job.auto_resume = False
            capture = self._history_jobs.pop(job.id, None)
            if capture:
                session, target, before = capture
                try:
                    job.history_id = self.history.finish(session, target, before)
                    job.history_session = session
                except (StoryDBError, OSError):
                    logger.warning("无法记录故事库作业历史", exc_info=True)
            record = {"type": "cancelled" if job.state == "cancelled" else "finished", "state": job.state}
            if job.history_id:
                record.update(historyId=job.history_id, historySession=job.history_session, dbPath=target, kind=job.kind)
            if job.error is not None:
                record["error"] = job.error
            self._append(job, record)
            self._procs.pop(job.id, None)
            self._env_extra.pop(job.id, None)
            self._release_write(job)
            self._write_record(job)
            self.cancel_path(job.id).unlink(missing_ok=True)
            callback = self._on_finish
        if callback is not None:
            try:
                callback(job)
            except Exception:  # pragma: no cover - 回调不能毁掉作业表
                logger.warning("作业结束回调失败", exc_info=True)
        self._pump()

    def _release_write(self, job: Job) -> None:
        for path in (job.db_path, resolve_db(job.args["out_db"]) if job.kind == "template" and job.args.get("out_db") else job.db_path):
            if self._owners.get(path) == job.id:
                self._owners.pop(path, None)

    def _stop_worker(self, job: Job, proc: subprocess.Popen) -> None:
        threading.Thread(target=self._escalate, args=(job, proc), daemon=True).start()

    @staticmethod
    def _signal_worker(proc: subprocess.Popen, *, force: bool = False) -> None:
        if proc.poll() is not None:
            return
        try:
            if os.name != "nt":
                os.killpg(proc.pid, signal.SIGKILL if force else signal.SIGTERM)
            else:
                try:
                    stopped = subprocess.run(
                        ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                        capture_output=True, timeout=1.0, creationflags=subprocess.CREATE_NO_WINDOW,
                    )
                    if stopped.returncode != 0:
                        proc.kill()
                except (OSError, subprocess.TimeoutExpired):
                    proc.kill()
        except ProcessLookupError:  # pragma: no cover
            pass

    def _escalate(self, job: Job, proc: subprocess.Popen) -> None:
        """Allow a checkpoint to settle, then interrupt blocked I/O and child processes."""
        try:
            proc.wait(timeout=STOP_GRACE_SECONDS)
            return
        except subprocess.TimeoutExpired:
            pass
        if self._commit_path(job.id).exists():
            return
        self._signal_worker(proc)
        try:
            proc.wait(timeout=STOP_TERM_SECONDS)
        except subprocess.TimeoutExpired:
            self._signal_worker(proc, force=True)

    # ---------------------------------------------------------------- 事件
    def _append(self, job: Job, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            job.seq += 1
            event = {"jobId": job.id, "seq": job.seq, "ts": _now()}
            event.update(payload)
            update = payload.get("type") in {"queued", "started", "phase", "pausing", "paused", "cancel-requested", "finished", "cancelled"}
            if update:
                event.update(job.progress_update())
                event.setdefault("kind", job.kind)
                event.setdefault("dbPath", job.db_path)
            line = json.dumps(event, ensure_ascii=False)
            with self.events_path(job.id).open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")
            if update and self._on_progress is not None:
                try:
                    self._on_progress({**event, "progress": dict(event["progress"])})
                except Exception:
                    logger.warning("任务进度回调失败", exc_info=True)
        return event

    def read_events(self, job_id: str, *, after_seq: int = 0) -> Iterator[dict[str, Any]]:
        path = self.events_path(job_id)
        try:
            handle = path.open("r", encoding="utf-8")
        except FileNotFoundError:
            return iter(())
        def generator():
            with handle:
                for line in handle:
                    text = line.strip()
                    if not text:
                        continue
                    try:
                        event = json.loads(text)
                    except ValueError:  # pragma: no cover - 半行
                        continue
                    if int(event.get("seq", 0)) > after_seq:
                        yield event
        return generator()

    def _record_payload(self, job: Job) -> dict[str, Any]:
        """worker 需要的两个路径必须每次都在：_start 之后还会再写一次记录。"""
        payload = job.as_dict()
        payload["stateDir"] = str(self.state_dir)
        payload["cancelFile"] = str(self.cancel_path(job.id))
        payload["commitFile"] = str(self._commit_path(job.id))
        payload["resultFile"] = str(self._result_path(job))
        payload["checkpointDir"] = str(self.dir / job.id)
        return payload

    def _write_record(self, job: Job) -> None:
        path = self.record_path(job.id)
        tmp = path.with_name(path.name + ".tmp")
        with self._lock:
            tmp.write_text(json.dumps(self._record_payload(job), ensure_ascii=False), encoding="utf-8")
            fsync_file(tmp)
            os.replace(tmp, path)
            fsync_dir(path.parent)

    # ---------------------------------------------------------------- 恢复
    def recover(self) -> list[Job]:
        """恢复可续跑作业，兼容没有续跑检查点的旧记录。"""
        recovered: list[Job] = []
        for path in sorted(self.dir.glob("*.json")):
            if path.name.endswith(".json.tmp"):
                continue
            try:
                raw = json.loads(path.read_text(encoding="utf-8"))
                job = Job.from_dict(raw)
            except (OSError, ValueError, KeyError):
                continue
            with self._lock:
                self._jobs.setdefault(job.id, job)
                if not job.terminal:
                    for event in self.read_events(job.id, after_seq=job.seq):
                        job.seq = max(job.seq, int(event["seq"]))
                spec = KINDS.get(job.kind)
                if spec and job.resumable and job.state in ACTIVE_STATES | {"paused"}:
                    saved = self._saved_result(job)
                    if saved is not None:
                        job.result = saved
                        self._finalize(job, 0)
                        recovered.append(job)
                        continue
                    if job.cancel_requested:
                        self._finalize(job, 3, forced="cancelled")
                        recovered.append(job)
                        continue
                    job.auto_resume = job.auto_resume or job.state in {"queued", "running"}
                    job.state = "paused"
                    job.pid = None
                    job.error = None
                    if spec.writes:
                        target = resolve_db(job.args["out_db"]) if job.kind == "template" and job.args.get("out_db") else job.db_path
                        for destination in {job.db_path, target}:
                            self._owners[destination] = job.id
                    cleanup_module.sweep_project_dir(job.db_path)
                    cleanup_module.sweep_work_dir(_work_dir(job))
                    self._append(job, {"type": "paused"})
                    self._write_record(job)
                    self.cancel_path(job.id).unlink(missing_ok=True)
                    recovered.append(job)
                elif job.state in ACTIVE_STATES:
                    job.state = "failed"
                    job.interrupted = True
                    job.error = {
                        "code": "E_INTERRUPTED",
                        "message": "守护进程重启时作业仍在运行",
                    }
                    job.finished_at = _now()
                    job.pid = None
                    self._append(job, {"type": "error", "error": job.error})
                    self._append(job, {"type": "finished", "state": "failed"})
                    self._write_record(job)
                    self.cancel_path(job.id).unlink(missing_ok=True)
                    # 被 SIGKILL 的 worker 来不及跑 finally，这里替它收尾
                    cleanup_module.sweep_project_dir(job.db_path)
                    cleanup_module.sweep_work_dir(_work_dir(job))
                    recovered.append(job)
        return recovered

    # ---------------------------------------------------------------- 退出
    def shutdown(self) -> None:
        with self._lock:
            self._stopping = True
            for job in self._jobs.values():
                if job.resumable:
                    self.pause(job.id, auto_resume=True)
            procs = tuple(self._procs.items())
            drainers = tuple(self._drainers)
        # Give active checkpoints time to close the worker before stopping it.
        deadline = time.monotonic() + 1.0
        for _, proc in procs:
            while proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
        waiting = [proc for job_id, proc in procs if proc.poll() is None and not self._commit_path(job_id).exists()]
        for proc in waiting:
            self._signal_worker(proc)
        deadline = time.monotonic() + 0.3
        for proc in waiting:
            if proc.poll() is None:
                try:
                    proc.wait(timeout=max(0, deadline - time.monotonic()))
                except subprocess.TimeoutExpired:
                    self._signal_worker(proc, force=True)
                    proc.wait()
                except ProcessLookupError:
                    pass
        # The drainers persist each final state after handling the worker's output.
        for drainer in drainers:
            if drainer is not threading.current_thread():
                drainer.join()
