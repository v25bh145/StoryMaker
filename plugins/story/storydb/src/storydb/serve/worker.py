"""作业 worker：一个作业一个进程，stdout 只跑协议。

协议约定（与 `jobs.JobManager._drain` 成对）：

- 每行一个 JSON 对象，必须自带 `type`。
- 启动时把**原始 stdout** 复制成协议流，再把 fd 1 指到 stderr；此后库里的
  `print()`、第三方库的杂散输出都进日志文件，不会污染协议。
- 退出码：0 成功、1 失败、3 被取消。

worker 只做三件事：装 sink、跑作业、把终态写出去。它不碰作业表。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
import traceback
from pathlib import Path
from typing import Any, Sequence

from . import observe
from ..errors import StoryDBError
from ..fsutil import atomic_write_text

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_CANCELLED = 3


def emit(payload: dict[str, Any]) -> None:
    """写一行协议事件。调用方负责保证 payload 可 JSON 序列化。"""
    line = json.dumps(payload, ensure_ascii=False, default=str)
    with _protocol_lock:
        if _RESULT_PATH and payload.get("type") == "result":
            atomic_write_text(_RESULT_PATH, json.dumps(payload.get("result"), ensure_ascii=False, default=str))
        _PROTOCOL.write(line + "\n")
        _PROTOCOL.flush()


class _Sink:
    """把 observe 事件转成协议行，并在取消文件出现时返回 False。"""

    def __init__(self, cancel_file: Path | None, commit_file: Path | None, destination: Path) -> None:
        self.cancel_file = cancel_file
        self.commit_file = commit_file
        self.destination = destination

    def __call__(self, event: dict[str, Any]) -> bool:
        kind = event["type"]
        if kind == "commit" and self.commit_file and Path(event["destination"]).resolve() == self.destination:
            # Publish the fence before checking for a competing stop request.
            self.commit_file.touch()
        if kind in {"phase", "call", "commit"} and self.cancel_file and self.cancel_file.exists():
            if not self.commit_file or kind == "commit" or not self.commit_file.exists():
                return False
        if kind == "commit":
            return True
        try:
            emit(event)
        except BrokenPipeError:
            return False
        return True


def run_fake(job: dict[str, Any]) -> None:
    """假作业：分段推进，用来测进度、日志、失败与取消，不需要模型。"""
    args = job.get("args") or {}
    steps = max(1, int(args.get("steps", 3)))
    delay = float(args.get("sleep", 0.02))
    if args.get("noise"):
        print("noise from fake worker")
    for index in range(1, steps + 1):
        observe.emit_phase("fake", done=index, total=steps)
        observe.emit_call(f"step.{index}", scope="fake", cached=False, attempt=1)
        time.sleep(delay)
    if args.get("fail"):
        raise StoryDBError("假作业按参数失败", details={"step": "fake"})
    emit({"type": "usage", "usage": {"calls": steps}})
    result: dict[str, Any] = {"steps": steps}
    out_dir = args.get("out_dir")
    if out_dir:
        # 给 UI 的「渲染完成 → 打开第一集」提供可复现的产物，不必真调模型。
        target = Path(str(out_dir))
        target.mkdir(parents=True, exist_ok=True)
        written = []
        for name in ("第01集-开场.md", "第02集-转折.md"):
            file = target / name
            file.write_text(f"# {name}\n\n假作业产物。\n", encoding="utf-8")
            written.append(str(file))
        result.update({"out_dir": str(target), "files": written})
    emit({"type": "result", "result": result})


#: 视频阶段名（与 `video/pipeline.py` 的 P0..R6 对齐，供 e2e/调试观察进度）。
VIDEO_PHASES = (
    "probe",
    "dialogue",
    "shots",
    "keyframes",
    "vision",
    "scenes",
    "beats",
    "entities",
    "persist",
)


def run_fake_video(job: dict[str, Any]) -> None:
    """假视频作业：阶段与结果形状照真链路，但不读视频、不调模型。

    只在 `STORYDB_FAKE_VIDEO=1` 时启用（e2e 用）；真跑还是走 `runners.run_build_video`。
    """
    args = job.get("args") or {}
    delay = float(args.get("sleep", 0.05))
    for index, phase in enumerate(VIDEO_PHASES, start=1):
        observe.emit_phase(phase, done=index, total=len(VIDEO_PHASES))
        time.sleep(delay)
    for step in ("probe", "dialogue", "vision", "persist"):
        observe.emit_call(f"video.{step}", scope="video", cached=False, attempt=1)
    usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0, "calls": 4}
    emit({"type": "usage", "usage": usage})
    kind = str(job.get("kind") or "build_video")
    base = {
        "db_path": job.get("db_path"),
        "manuscript_id": int(args.get("manuscript_id", 1)),
        "episode_id": 1,
        "episode_no": int(args.get("episode_no", 1)),
        "beats": 20,
        "entities": 6,
        "cues": 30,
        "cue_source": "subtitle",
        "warnings": [],
        "usage": usage,
        "elapsed_sec": round(delay * len(VIDEO_PHASES), 3),
    }
    if kind == "video_add_episode":
        base.update(
            {
                "new_db_path": job.get("db_path"),
                "applied": {"T3_2_scene": 12, "T3_4_shot": 48, "T3_3_scene_beat": 20},
                "conflicts": [],
                "validation": {"schema": "ok"},
            }
        )
    else:
        base.update({"scenes": 12, "shots": 48})
    emit({"type": "result", "result": base})


def resolve_runner(kind: str) -> Any:
    """按需 import 执行体：fake 不碰 api，作业启动才不会因重依赖拖慢取消。"""
    if kind == "fake":
        return run_fake
    if kind in {"build_video", "video_add_episode"} and os.environ.get("STORYDB_FAKE_VIDEO") == "1":
        return run_fake_video
    from .runners import RUNNERS

    return RUNNERS.get(kind)


def _read_record(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def main(argv: Sequence[str] | None = None) -> int:
    global _PROTOCOL, _RESULT_PATH
    parser = argparse.ArgumentParser(prog="storydb.serve.worker")
    parser.add_argument("--job-file", required=True, help="作业记录 json 的路径")
    args = parser.parse_args(argv)

    record = _read_record(Path(args.job_file))
    _RESULT_PATH = Path(record["resultFile"]) if record.get("resultFile") else None
    if checkpoint := record.get("checkpointDir"):
        os.environ["STORYDB_JOB_CHECKPOINT"] = checkpoint
        if record["kind"] == "build_text":
            record["args"].setdefault("work_dir", str(Path(checkpoint) / "work"))
    # 先把原始 fd 1 存起来做协议，再把 fd 1 换成 stderr。
    _PROTOCOL = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    cancel_file = Path(record["cancelFile"]) if record.get("cancelFile") else None
    commit_file = Path(record["commitFile"]) if record.get("commitFile") else None
    destination = record["args"].get("out_db") if record["kind"] == "template" else None

    runner = resolve_runner(str(record.get("kind")))
    if runner is None:
        emit({"type": "error", "error": {"code": "E_JOB_KIND", "message": f"未知作业类型 {record.get('kind')}"}})
        return EXIT_FAILED

    observe.set_sink(_Sink(cancel_file, commit_file, Path(destination or record["dbPath"]).resolve()))
    try:
        instructions = (record.get("args") or {}).get("skill_instructions") or ""
        if not isinstance(instructions, str) or len(instructions) > 110_000:
            raise StoryDBError("技能文本格式无效或超过长度上限")
        observe.set_job_skills(instructions)
        observe.emit_phase("准备任务")
        from ..model_api import WORKER_MODELS

        record["models"] = json.loads(os.environ.pop(WORKER_MODELS, "{}"))
        result = runner(record)
        if result is not None:
            emit({"type": "result", "result": result})
    except observe.Cancelled:
        emit({"type": "cancelled", "reason": "cancelled"})
        return EXIT_CANCELLED
    except BaseException as exc:  # noqa: BLE001 - worker 的职责就是把一切写成事件
        code = getattr(exc, "code", None) or "E_WORKER"
        emit({"type": "error", "error": {"code": str(code), "message": str(exc)}})
        traceback.print_exc()
        return EXIT_FAILED
    finally:
        observe.set_sink(None)
        observe.set_job_skills("")
    emit({"type": "finished", "state": "succeeded"})
    return EXIT_OK


_PROTOCOL: Any = None
_RESULT_PATH: Path | None = None
_protocol_lock = threading.Lock()

if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
