"""SQLite snapshots for StoryMaker's session history."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import tempfile
import time
import uuid
from contextlib import closing
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path

from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import JSONResponse
from starlette.routing import Route

from ..db.database import sqlite_file_uri
from ..errors import StoryDBError
from .errors_map import error_payload

HEADER = "x-story-history"
TOKEN = re.compile(r"[a-f0-9]{32}")


class HistoryError(StoryDBError):
    code = "E_STALE"


@dataclass
class RequestHistory:
    session: str
    entry: str | None = None


request_history: ContextVar[RequestHistory | None] = ContextVar("request_history", default=None)


class HistoryMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        session = Headers(scope=scope).get(HEADER) if scope["type"] == "http" else None
        if not session or not TOKEN.fullmatch(session):
            return await self.app(scope, receive, send)
        capture = RequestHistory(session)
        token = request_history.set(capture)

        async def send_result(message):
            if message["type"] == "http.response.start" and capture.entry:
                MutableHeaders(scope=message)[HEADER] = capture.entry
            await send(message)

        try:
            return await self.app(scope, receive, send_result)
        finally:
            request_history.reset(token)


def _connect(path, *, write=False):
    return closing(sqlite3.connect(sqlite_file_uri(path) + ("?mode=rw" if write else "?mode=ro"),
                                   uri=True, isolation_level=None, timeout=2))


def _revisions(connection):
    from . import author_notes

    full = hashlib.sha256()
    story = hashlib.sha256()
    for pragma in ("user_version", "application_id"):
        encoded = str(connection.execute(f"PRAGMA {pragma}").fetchone()[0]).encode() + b"\n"
        full.update(encoded)
        story.update(encoded)
    for line in connection.iterdump():
        encoded = line.encode() + b"\n"
        full.update(encoded)
        if line != 'DELETE FROM "sqlite_sequence";' and not author_notes.is_annotation_dump_line(line):
            story.update(encoded)
    return {"full": full.hexdigest(), "story": story.hexdigest(), "purge": author_notes.purge_token(connection)}


def _backup(source, target):
    deadline = time.monotonic() + 2

    def progress(code, remaining, total):
        if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) and time.monotonic() >= deadline:
            raise sqlite3.OperationalError("database is locked")

    source.backup(target, pages=256, progress=progress, sleep=0.05)


def _save_snapshot(source, target):
    scratch = target.with_suffix(".tmp")
    try:
        with closing(sqlite3.connect(scratch)) as dst:
            _backup(source, dst)
            revision = _revisions(dst)
        scratch.replace(target)
        return revision
    finally:
        scratch.unlink(missing_ok=True)


def _read_revision(path):
    if not path.exists():
        return None
    with _connect(path) as connection:
        connection.execute("BEGIN")
        return _revisions(connection)


def _publish_file(snapshot, path):
    # Publish a complete SQLite file without overwriting a file recreated at the same path.
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        copy = Path(temp) / "story.db"
        shutil.copyfile(snapshot, copy)
        os.link(copy, path)


class History:
    def __init__(self, state_dir):
        self.root = Path(state_dir) / "history"

    def _entry(self, session, entry):
        if not TOKEN.fullmatch(session) or not TOKEN.fullmatch(entry):
            raise HistoryError("历史记录编号无效")
        return self.root / session / entry

    def begin(self, session, path):
        entry = uuid.uuid4().hex
        folder = self._entry(session, entry)
        folder.mkdir(mode=0o700, parents=True)
        try:
            before = None
            if Path(path).exists():
                with _connect(Path(path)) as source:
                    before = _save_snapshot(source, folder / "before.db")
        except (OSError, sqlite3.Error) as exc:
            self.drop(session, entry)
            raise HistoryError("无法备份故事库，本次更改已取消") from exc
        return entry, before

    def finish(self, session, path, snapshot):
        entry, before = snapshot
        folder = self._entry(session, entry)
        try:
            after = _read_revision(Path(path))
        except (OSError, sqlite3.Error) as exc:
            raise HistoryError("故事库已修改，但无法记录撤销所需的快照") from exc
        if before == after:
            self.drop(session, entry)
            return None
        (folder / "entry.json").write_text(json.dumps({"path": str(path), "before": before, "after": after}), encoding="utf-8")
        return entry

    def drop(self, session, entry):
        folder = self._entry(session, entry)
        if folder.is_dir():
            shutil.rmtree(folder)

    def purged_entries(self, path):
        if not self.root.exists():
            return []
        from . import author_notes

        with _connect(path) as connection:
            purge = author_notes.purge_token(connection)
        if not purge:
            return []
        discarded = []
        for entry in self.root.glob("*/*/entry.json"):
            try:
                record = json.loads(entry.read_text(encoding="utf-8"))
            except FileNotFoundError:
                continue
            before, after = record.get("before"), record.get("after")
            if (record["path"] == str(path) and isinstance(before, dict) and isinstance(after, dict)
                    and after["purge"] != purge and before["story"] == after["story"]):
                discarded.append(entry.parent.name)
        return discarded

    def apply(self, session, entry, direction, *, jobs, connections):
        if direction not in ("undo", "redo"):
            raise HistoryError("历史操作无效")
        folder = self._entry(session, entry)
        try:
            record = json.loads((folder / "entry.json").read_text(encoding="utf-8"))
        except FileNotFoundError as exc:
            raise HistoryError("这一步的故事库快照已失效") from exc
        path = Path(record["path"])
        source, target = ("after", "before") if direction == "undo" else ("before", "after")
        with jobs.write_guard(path, owner="history", capture=False):
            connections.invalidate(path)
            try:
                self._apply(path, record, source, target, folder)
            except (OSError, sqlite3.Error) as exc:
                raise HistoryError("无法恢复故事库，请检查文件是否正被其他程序使用") from exc
            finally:
                connections.invalidate(path)
        return {"path": str(path), "exists": record[target] is not None, "created": record["before"] is None}

    @staticmethod
    def _apply(path, record, source, target, folder):
        from . import author_notes

        if not path.exists():
            if record[source] is not None:
                raise HistoryError("故事库已被移走，无法恢复这一步")
            _publish_file(folder / f"{target}.db", path)
            return
        with _connect(path, write=True) as dst:
            # Retain the SQLite lock between the revision check and the backup.
            # A second connection cannot write and race with the restore.
            dst.execute("PRAGMA locking_mode = EXCLUSIVE")
            dst.execute("BEGIN EXCLUSIVE")
            revisions = _revisions(dst)
            expected = record[source]
            # A permanent purge stays in effect when replaying an older story snapshot.
            purge = revisions["purge"]
            purged = bool(purge and isinstance(expected, dict) and purge != expected["purge"])
            if purged:
                other = record[target]
                if isinstance(other, dict) and expected["story"] == other["story"]:
                    raise HistoryError("批注已全部删除，此操作无法恢复")
                matches = revisions["story"] == expected["story"]
            else:
                matches = revisions["full"] == (expected["full"] if isinstance(expected, dict) else expected)
            if not matches:
                raise HistoryError("故事库已被其他程序修改，无法恢复这一步")
            dst.execute("COMMIT")
            # Capture the redo image only when its original state is about to be replaced.
            if source == "after" and not (folder / "after.db").exists():
                _save_snapshot(dst, folder / "after.db")
            if record[target] is not None:
                with _connect(folder / f"{target}.db") as src:
                    if purged:
                        with tempfile.TemporaryDirectory(dir=folder) as scratch, closing(
                            sqlite3.connect(Path(scratch) / "restored.db"),
                        ) as cleaned:
                            _backup(src, cleaned)
                            with cleaned:
                                author_notes.discard_snapshot_notes(cleaned, author_notes.purge_state(dst))
                            _backup(cleaned, dst)
                    else:
                        _backup(src, dst)
                return
            if dst.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]:
                raise HistoryError("故事库正在使用，无法撤销建库操作")
            if os.name != "nt":
                path.unlink()
                return
            original = path.stat()
        current = path.stat()
        if not os.path.samestat(original, current) or original.st_mtime_ns != current.st_mtime_ns:
            raise HistoryError("故事库已被其他程序修改，无法恢复这一步")
        path.unlink()


def build_history_routes(jobs, connections):
    async def apply(request):
        try:
            result = jobs.history.apply(
                request.path_params["session"], request.path_params["entry"], request.path_params["direction"],
                jobs=jobs, connections=connections,
            )
        except StoryDBError as exc:
            return JSONResponse(error_payload(exc), status_code=409)
        return JSONResponse({"ok": True, **result})

    async def drop(request):
        try:
            jobs.history.drop(request.path_params["session"], request.path_params["entry"])
        except StoryDBError as exc:
            return JSONResponse(error_payload(exc), status_code=400)
        return JSONResponse({"ok": True})

    return [
        Route("/api/history/{session}/{entry}", drop, methods=["DELETE"]),
        Route("/api/history/{session}/{entry}/{direction}", apply, methods=["POST"]),
    ]
