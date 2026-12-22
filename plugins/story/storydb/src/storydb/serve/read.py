"""读接口与审阅写入。

两条规矩：

1. **先读对**：连接按 `(realpath, st_dev, st_ino)` 缓存。作业落库是
   `os.replace` 换了 inode，旧连接读旧 inode 不会报错、只会读到旧数据——
   这是"刷新一下又好了"那类幽灵 bug 的根，缓存键必须带 inode。
2. **写窄**：审阅队列只允许三类修复动作（见 `REVIEW_ACTIONS`），每类映射到
   一条明确的 DML；不做通用列补丁，白名单外一律 `E_INVALID`。
"""
from __future__ import annotations

import base64
import sqlite3
import os
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from ..db.database import SCHEMA_VERSION, StoryDB, open_db
from ..errors import StoryDBError
from .read_queries import BEAT_FLOW, OVERVIEW, RELATION_EDGES

DEFAULT_LIMIT = 100
MAX_LIMIT = 500
ENTITY_KINDS = (
    "character",
    "location",
    "faction",
    "item",
    "concept",
    "organization",
    "creature",
    "event",
    "other",
)


class ProjectNotFound(StoryDBError):
    code = "E_NOT_FOUND"


class InvalidError(StoryDBError):
    code = "E_INVALID"


class SchemaOldError(StoryDBError):
    code = "E_SCHEMA_OLD"


# ---------------------------------------------------------------- 项目标识
def encode_project_id(db_path: str | Path) -> str:
    raw = str(Path(db_path).expanduser().resolve()).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_project_id(project_id: str) -> str:
    padded = project_id + "=" * (-len(project_id) % 4)
    try:
        return base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
    except (ValueError, UnicodeDecodeError) as exc:
        raise InvalidError("项目标识无法解码", details={"projectId": project_id}) from exc


# ---------------------------------------------------------------- 连接缓存
class ConnectionCache:
    """按 inode 缓存只读连接；作业结束或迁移后由调用方 invalidate。"""

    def __init__(self, *, limit: int = 8) -> None:
        self.limit = max(1, limit)
        self._lock = threading.RLock()
        self._entries: dict[str, tuple[tuple[int, int], StoryDB]] = {}

    @staticmethod
    def _key(path: str | Path) -> str:
        return str(Path(path).expanduser().resolve())

    def get(self, db_path: str | Path) -> StoryDB:
        key = self._key(db_path)
        try:
            stat = os.stat(key)
        except FileNotFoundError as exc:
            raise ProjectNotFound("项目库不存在", details={"dbPath": key}) from exc
        identity = (int(stat.st_dev), int(stat.st_ino))
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None and entry[0] == identity:
                return entry[1]
            if entry is not None:
                entry[1].close()
                self._entries.pop(key, None)
            db = open_db(key, readonly=True)
            self._entries[key] = (identity, db)
            self._trim()
            return db

    def _trim(self) -> None:
        while len(self._entries) > self.limit:
            key = next(iter(self._entries))
            self._entries.pop(key)[1].close()

    def invalidate(self, db_path: str | Path | None = None) -> None:
        with self._lock:
            if db_path is None:
                for _, db in self._entries.values():
                    db.close()
                self._entries.clear()
                return
            entry = self._entries.pop(self._key(db_path), None)
            if entry is not None:
                entry[1].close()

    def close(self) -> None:
        self.invalidate(None)


# ---------------------------------------------------------------- 小工具
def _limit(value: Any) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return DEFAULT_LIMIT
    return max(1, min(number, MAX_LIMIT))


def _clamp_after(value: Any) -> int:
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


def _rows(db: StoryDB, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    return [dict(row) for row in db.execute(sql, params).fetchall()]


def _has_table(db: StoryDB, name: str) -> bool:
    row = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone()
    return row is not None


def _has_column(db: StoryDB, table: str, column: str) -> bool:
    return any(str(row["name"]) == column for row in db.execute(f"PRAGMA table_info({table})").fetchall())


def _require(db: StoryDB, *, feature: str, needed: int = 23) -> None:
    """版本不够、或结构实际缺失，都回 E_SCHEMA_OLD（宿主据此提示"可升级"）。"""
    version = db.schema_version()
    missing = (
        (feature == "shots" and not _has_table(db, "T3_4_shot"))
        or (feature == "manuscript_detail" and not _has_column(db, "T3_1_episode", "reversal"))
    )
    if version >= needed and not missing:
        return
    raise SchemaOldError(
        f"{feature} 需要 schema v{needed} 的结构，这本库是 v{version}",
        details={"feature": feature, "required": needed, "actual": version, "missingStructure": bool(missing)},
    )


# ---------------------------------------------------------------- 概览
def overview(db: StoryDB) -> dict[str, Any]:
    query = OVERVIEW if db.schema_version() >= 25 else "SELECT * FROM v_overview"
    if db.schema_version() == 25 and not _has_table(db, "T3_5_manuscript"):
        query = query.replace("T3_5_manuscript", "T3_5_draft")
    row = db.execute(query).fetchone()
    return dict(row) if row else {}


def projects_overview(cache: ConnectionCache, db_path: str) -> dict[str, Any]:
    db = cache.get(db_path)
    payload = overview(db)
    payload["schema"] = db.schema_version()
    payload["needsMigration"] = payload["schema"] < SCHEMA_VERSION
    return payload


# ---------------------------------------------------------------- 实体
def entities(db: StoryDB, *, kind: str | None = None, after: int = 0, limit: Any = None) -> dict[str, Any]:
    size = _limit(limit)
    params: list[Any] = [int(after)]
    sql = "SELECT id, kind, name, description, importance FROM T1_2_entity WHERE id > ?"
    if kind:
        sql += " AND kind = ?"
        params.append(kind)
    sql += " ORDER BY id LIMIT ?"
    params.append(size + 1)
    rows = _rows(db, sql, tuple(params))
    next_cursor = int(rows[size - 1]["id"]) if len(rows) > size else None
    return {"items": rows[:size], "next": next_cursor, "kind": kind}


def entity(db: StoryDB, entity_id: int) -> dict[str, Any]:
    row = db.execute("SELECT * FROM T1_2_entity WHERE id = ?", (int(entity_id),)).fetchone()
    if row is None:
        raise ProjectNotFound("实体不存在", details={"entityId": entity_id})
    aliases = _rows(
        db,
        "SELECT * FROM T1_3_alias WHERE target_entity_id = ? OR from_entity_id = ? ORDER BY id",
        (int(entity_id), int(entity_id)),
    )
    relations = _rows(
        db,
        f"SELECT * FROM ({RELATION_EDGES}) WHERE from_entity_id = ? OR to_entity_id = ? ORDER BY id",
        (int(entity_id), int(entity_id)),
    )
    beats = _rows(
        db,
        "SELECT b.id, b.ordinal, b.title, be.role, be.emotion "
        "FROM T2_2_beat_entity be JOIN T2_1_beat b ON b.id = be.beat_id "
        "WHERE be.entity_id = ? ORDER BY b.ordinal",
        (int(entity_id),),
    )
    profiles = {}
    for table in ("T1_4_character_profile", "T1_5_location_profile", "T1_6_faction_profile"):
        if not _has_table(db, table):
            continue
        found = db.execute(f"SELECT * FROM {table} WHERE entity_id = ?", (int(entity_id),)).fetchone()
        if found is not None:
            profiles[table] = dict(found)
    return {"entity": dict(row), "aliases": aliases, "relations": relations, "beats": beats, "profiles": profiles}


# ---------------------------------------------------------------- 关系 / 情节线
def relations(db: StoryDB, *, after: int = 0, limit: Any = None) -> dict[str, Any]:
    size = _limit(limit)
    projection = f"({RELATION_EDGES})" if db.schema_version() >= 25 else "v_relation_edges"
    rows = _rows(db, f"SELECT * FROM {projection} WHERE id > ? ORDER BY id LIMIT ?", (int(after), size + 1))
    next_cursor = int(rows[size - 1]["id"]) if len(rows) > size else None
    return {"items": rows[:size], "next": next_cursor}


def plotlines(db: StoryDB) -> dict[str, Any]:
    rows = _rows(
        db,
        "SELECT p.id, p.kind, p.name, p.premise, COUNT(bp.beat_id) AS beats "
        "FROM T1_9_plotline p LEFT JOIN T2_11_beat_plotline bp ON bp.plotline_id = p.id "
        "GROUP BY p.id ORDER BY p.id",
    )
    return {"items": rows}


# ---------------------------------------------------------------- 情节点
def beats(db: StoryDB, *, after: int = 0, limit: Any = None) -> dict[str, Any]:
    size = _limit(limit)
    rows = _rows(
        db,
        f"SELECT * FROM ({BEAT_FLOW}) WHERE ordinal > ? ORDER BY ordinal LIMIT ?",
        (int(after), size + 1),
    )
    next_cursor = int(rows[size - 1]["ordinal"]) if len(rows) > size else None
    return {"items": rows[:size], "next": next_cursor}


# ---------------------------------------------------------------- 稿件树
def manuscripts(db: StoryDB) -> dict[str, Any]:
    rows = _rows(
        db,
        "SELECT d.*, (SELECT COUNT(*) FROM T3_1_episode e WHERE e.manuscript_id = d.id) AS episodes "
        "FROM T3_5_manuscript d ORDER BY d.id",
    )
    return {"items": rows}


def manuscript_detail(db: StoryDB, manuscript_id: int) -> dict[str, Any]:
    row = db.execute("SELECT * FROM T3_5_manuscript WHERE id = ?", (int(manuscript_id),)).fetchone()
    if row is None:
        raise ProjectNotFound("稿件不存在", details={"manuscriptId": manuscript_id})
    _require(db, feature="manuscript_detail")
    episodes = _rows(
        db,
        "SELECT id, no, title, logline, hook, cliffhanger, reversal, duration_sec, word_count "
        "FROM T3_1_episode WHERE manuscript_id = ? ORDER BY no",
        (int(manuscript_id),),
    )
    scenes = _rows(
        db,
        "SELECT s.id, s.episode_id, s.ordinal, s.slugline, s.int_ext, s.time_of_day, s.summary, s.duration_sec, s.word_count "
        "FROM T3_2_scene s JOIN T3_1_episode e ON e.id=s.episode_id WHERE e.manuscript_id = ? ORDER BY s.episode_id, s.ordinal",
        (int(manuscript_id),),
    )
    beat_ids = _rows(
        db,
        "SELECT sb.scene_id, sb.beat_id FROM T3_3_scene_beat sb JOIN T3_2_scene s ON s.id=sb.scene_id JOIN T3_1_episode e ON e.id=s.episode_id WHERE e.manuscript_id = ? ORDER BY sb.scene_id, sb.beat_id",
        (int(manuscript_id),),
    )
    by_scene: dict[int, list[int]] = {}
    for item in beat_ids:
        by_scene.setdefault(int(item["scene_id"]), []).append(int(item["beat_id"]))
    by_episode: dict[int, list[dict[str, Any]]] = {}
    for scene in scenes:
        scene["beatIds"] = by_scene.get(int(scene["id"]), [])
        by_episode.setdefault(int(scene["episode_id"]), []).append(scene)
    for episode in episodes:
        episode["scenes"] = by_episode.get(int(episode["id"]), [])
    return {"manuscript": dict(row), "episodes": episodes}


def shots(db: StoryDB, *, scene_id: int | None = None) -> dict[str, Any]:
    _require(db, feature="shots")
    if scene_id is None:
        rows = _rows(db, "SELECT * FROM T3_4_shot ORDER BY scene_id, ordinal")
    else:
        rows = _rows(db, "SELECT * FROM T3_4_shot WHERE scene_id = ? ORDER BY ordinal", (int(scene_id),))
    return {"items": rows}


# ---------------------------------------------------------------- 审阅队列
def review(
    db: StoryDB, *, issue: str | None = None, after: int = 0, limit: Any = None,
    paged: bool = False, severity: str | None = None, q: str | None = None, source_type: str | None = None,
) -> dict[str, Any]:
    size = _limit(limit)
    source = "v_review_queue"
    if paged:
        conditions = []
        params = []
        for name, value in (("issue", issue), ("severity", severity), ("source", source_type)):
            if value:
                conditions.append(f"{name} = ?")
                params.append(value)
        if q:
            conditions.append("instr(lower(detail), lower(?)) > 0")
            params.append(q.strip())
        where = " WHERE " + " AND ".join(conditions) if conditions else ""
        offset = max(0, int(after))
        rows = _rows(
            db, f"SELECT * FROM {source}{where} ORDER BY CASE severity WHEN 'error' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, source, ref_id, issue LIMIT ? OFFSET ?",
            (*params, size + 1, offset),
        )
        return {"items": rows[:size], "next": offset + size if len(rows) > size else None, "issue": issue}
    if issue:
        rows = _rows(
            db, f"SELECT * FROM {source} WHERE issue = ? AND ref_id > ? ORDER BY ref_id LIMIT ?",
            (issue, int(after), size + 1),
        )
        return {"items": rows[:size], "next": int(rows[size - 1]["ref_id"]) if len(rows) > size else None, "issue": issue}
    rows = _rows(db, f"SELECT * FROM {source} ORDER BY source, ref_id LIMIT 500")
    return {"items": rows, "next": None, "issue": None}


def review_summary(db: StoryDB, *, source_type: str | None = None) -> dict[str, Any]:
    rows = _rows(db, "SELECT issue, severity, COUNT(*) AS count FROM v_review_queue "
                 "WHERE (? IS NULL OR source=?) GROUP BY issue, severity ORDER BY issue", (source_type or None, source_type or None))
    return {"items": rows}


# ---------------------------------------------------------------- 审阅写入
REVIEW_ACTIONS = {
    "open_relation": {
        "table": "T1_7_relation",
        "fields": ("endBeatId", "publicity"),
        "optional": ("publicity",),
        "doc": "补一条 T2_9_relation_beat(status='end')",
    },
    "unpaid_foreshadow": {
        "table": "T2_4_foreshadow",
        "fields": ("payoffBeatId",),
        "doc": "补一条 T2_8_foreshadow_beat(status='paid')",
    },
    "suspicious_kind": {
        "table": "T1_2_entity",
        "fields": ("kind",),
        "doc": "改 T1_2_entity.kind",
    },
}


@contextmanager
def _open_write(db_path: str) -> Iterator[StoryDB]:
    path = Path(db_path).expanduser().resolve()
    if not path.exists():
        raise ProjectNotFound("项目库不存在", details={"dbPath": str(path)})
    db = open_db(path, readonly=False, verify_version=False)
    try:
        version = db.schema_version()
        if version < SCHEMA_VERSION:
            raise SchemaOldError(
                f"写入需要 schema v{SCHEMA_VERSION}，这本库是 v{version}",
                details={"required": SCHEMA_VERSION, "actual": version},
            )
        yield db
    finally:
        db.close()


def _require_int(payload: dict[str, Any], field: str) -> int:
    value = payload.get(field)
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidError(f"{field} 必须是整数", details={"field": field})
    return int(value)


def apply_review(db_path: str, payload: dict[str, Any], *, jobs=None) -> dict[str, Any]:
    issue = payload.get("issue")
    spec = REVIEW_ACTIONS.get(str(issue))
    if spec is None:
        raise InvalidError(
            "只允许修这三类",
            details={"issue": issue, "allowed": sorted(REVIEW_ACTIONS)},
        )
    target_id = _require_int(payload, "targetId")
    optional = spec.get("optional", ())
    missing = [field for field in spec["fields"] if field not in payload and field not in optional]
    if missing:
        raise InvalidError("缺少字段", details={"issue": issue, "missing": missing})
    allowed = {"issue", "targetId", *spec["fields"]}
    extra = sorted(set(payload) - allowed)
    if extra:
        raise InvalidError(
            "白名单外的字段",
            details={"issue": issue, "extra": extra, "allowed": sorted(allowed)},
        )

    guard = jobs.write_guard(db_path) if jobs is not None else _null_guard()
    try:
        remaining = _apply(db_path, payload, issue, target_id, guard)
    except sqlite3.IntegrityError as exc:
        # 触发器（例如"关系结束不能早于开始"）拒绝的写入是客户端错误，不是 500。
        raise InvalidError(str(exc), details={"issue": issue, "targetId": target_id}) from exc
    return remaining


def _apply(db_path: str, payload: dict[str, Any], issue: str, target_id: int, guard) -> dict[str, Any]:
    with guard, _open_write(db_path) as db, db.transaction():
        if issue == "suspicious_kind":
            kind = payload["kind"]
            if kind not in ENTITY_KINDS:
                raise InvalidError("未知实体类型", details={"kind": kind, "allowed": list(ENTITY_KINDS)})
            updated = db.execute(
                "UPDATE T1_2_entity SET kind = ?, updated_at = datetime('now') WHERE id = ?",
                (kind, target_id),
            )
            if updated.rowcount == 0:
                raise ProjectNotFound("实体不存在", details={"targetId": target_id})
        elif issue == "open_relation":
            beat_id = _require_int(payload, "endBeatId")
            if db.execute("SELECT 1 FROM T1_7_relation WHERE id = ?", (target_id,)).fetchone() is None:
                raise ProjectNotFound("关系不存在", details={"targetId": target_id})
            if db.execute("SELECT 1 FROM T2_1_beat WHERE id = ?", (beat_id,)).fetchone() is None:
                raise ProjectNotFound("情节点不存在", details={"beatId": beat_id})
            publicity = str(payload.get("publicity") or "public")
            db.execute(
                "INSERT OR IGNORE INTO T2_9_relation_beat (relation_id, status, beat_id, publicity, description) "
                "VALUES (?, 'end', ?, ?, '')",
                (target_id, beat_id, publicity),
            )
        else:  # unpaid_foreshadow
            beat_id = _require_int(payload, "payoffBeatId")
            if db.execute("SELECT 1 FROM T2_4_foreshadow WHERE id = ?", (target_id,)).fetchone() is None:
                raise ProjectNotFound("伏笔不存在", details={"targetId": target_id})
            if db.execute("SELECT 1 FROM T2_1_beat WHERE id = ?", (beat_id,)).fetchone() is None:
                raise ProjectNotFound("情节点不存在", details={"beatId": beat_id})
            db.execute(
                "INSERT OR IGNORE INTO T2_8_foreshadow_beat (foreshadow_id, status, beat_id, description) "
                "VALUES (?, 'paid', ?, '')",
                (target_id, beat_id),
            )
    with _open_write(db_path) as check:
        remaining = check.execute(
            "SELECT COUNT(*) FROM v_review_queue WHERE issue = ? AND target_id = ?",
            (issue, target_id),
        ).fetchone()
    return {"issue": issue, "targetId": target_id, "remaining": int(remaining[0]) if remaining else 0}


@contextmanager
def _null_guard() -> Iterator[None]:
    yield


# ---------------------------------------------------------------- 迁移
def migrate(db_path: str, *, connections: ConnectionCache | None = None, jobs=None) -> dict[str, Any]:
    from ..db.migrate import migrate_db

    path = Path(db_path).expanduser().resolve()
    if not path.exists():
        raise ProjectNotFound("项目库不存在", details={"dbPath": str(path)})
    guard = jobs.write_guard(path, owner="migrate") if jobs is not None else _null_guard()
    with guard:
        migrate_db(path)
    if connections is not None:
        connections.invalidate(path)
    return {"dbPath": str(path), "schema": SCHEMA_VERSION}
