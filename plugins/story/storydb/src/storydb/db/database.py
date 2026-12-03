"""SQLite 打开/创建与 schema 资源。"""
from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from storydb.errors import SchemaError

SCHEMA_VERSION = 25
_SCHEMA_PATH = Path(__file__).with_name("schema.sql")


def schema_sql() -> str:
    try:
        return _SCHEMA_PATH.read_text(encoding="utf-8")
    except OSError as exc:
        raise SchemaError("内置 schema.sql 无法读取", details={"path": str(_SCHEMA_PATH)}) from exc


def sqlite_file_uri(path: Path) -> str:
    uri = path.absolute().as_uri()
    # SQLite rejects non-local URI authorities. Keep a Windows UNC host in the path.
    return "file://" + uri[5:] if not uri.startswith("file:///") else uri


def _connect(path: Path, *, readonly: bool) -> sqlite3.Connection:
    # serve 层把同一个只读连接复用在 uvicorn 的线程池里（同步端点 + 键集分页），
    # 因此放开线程亲和性；sqlite3 以 serialized 模式编译时跨线程调用是安全的。
    # 写连接仍然各自打开，由 serve 的写锁保证同一库不并发写。
    if readonly:
        uri = sqlite_file_uri(path) + "?mode=ro"
        connection = sqlite3.connect(uri, uri=True, isolation_level=None, check_same_thread=False)
    else:
        connection = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    connection.execute("PRAGMA busy_timeout = 5000")
    return connection


def _schema_version(connection: sqlite3.Connection) -> int:
    row = connection.execute("PRAGMA user_version").fetchone()
    return int(row[0]) if row else 0


def _verify_new_schema(connection: sqlite3.Connection) -> None:
    version = _schema_version(connection)
    if version != SCHEMA_VERSION:
        raise SchemaError(
            "schema 版本不匹配",
            details={"expected": SCHEMA_VERSION, "actual": version},
        )
    table = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='T0_1_meta'"
    ).fetchone()
    if not table:
        raise SchemaError("schema 缺少 T0_1_meta")


class StoryDB:
    """一个故事一个 .db；只负责连接生命周期与事务，不承载领域写入。"""

    def __init__(self, connection: sqlite3.Connection, path: Path, *, readonly: bool) -> None:
        self.connection = connection
        self.path = path
        self.readonly = readonly
        self._closed = False
        self._in_transaction = False

    @property
    def closed(self) -> bool:
        return self._closed

    def execute(self, sql: str, parameters: tuple[Any, ...] = ()) -> sqlite3.Cursor:
        return self.connection.execute(sql, parameters)

    def executescript(self, script: str) -> sqlite3.Cursor:
        return self.connection.executescript(script)

    def commit(self) -> None:
        self.connection.commit()

    def rollback(self) -> None:
        self.connection.rollback()

    @contextmanager
    def transaction(self) -> Iterator[None]:
        """显式事务；嵌套调用复用外层，不提交半截。"""
        if self.readonly:
            raise SchemaError("只读连接不能开启写事务")
        if self._in_transaction:
            yield
            return
        self.connection.execute("BEGIN IMMEDIATE")
        self._in_transaction = True
        try:
            yield
        except BaseException:
            self.connection.rollback()
            raise
        else:
            self.connection.commit()
        finally:
            self._in_transaction = False

    def schema_version(self) -> int:
        return _schema_version(self.connection)

    def table_names(self) -> tuple[str, ...]:
        rows = self.connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        ).fetchall()
        return tuple(str(row[0]) for row in rows)

    def meta(self) -> dict[str, Any] | None:
        row = self.connection.execute("SELECT * FROM T0_1_meta WHERE id=1").fetchone()
        return dict(row) if row else None

    def close(self) -> None:
        if not self._closed:
            self.connection.close()
            self._closed = True

    def __enter__(self) -> "StoryDB":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()


def open_db(
    path: str | Path,
    *,
    readonly: bool = False,
    create: bool = False,
    overwrite: bool = False,
    verify_version: bool = True,
    migrate: bool = True,
) -> StoryDB:
    """打开已有 DB；create=True 时新建 schema。只读模式允许打开旧版本 DB。

    写模式遇到 v13–v17 时默认先迁移到当前 schema；v18–v21 需手动调用 migrate_db。
    """
    target = Path(path).expanduser()
    if create:
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            if not overwrite:
                raise SchemaError("目标 DB 已存在", details={"path": str(target)})
            target.unlink()
        connection = _connect(target, readonly=False)
        try:
            connection.executescript(schema_sql())
            _verify_new_schema(connection)
        except BaseException:
            connection.close()
            target.unlink(missing_ok=True)
            raise
        return StoryDB(connection, target, readonly=False)

    if not target.exists():
        raise SchemaError("DB 不存在", details={"path": str(target)})
    if target.is_dir():
        raise SchemaError("DB 路径是目录", details={"path": str(target)})
    connection = _connect(target, readonly=readonly)
    if not readonly and verify_version:
        version = _schema_version(connection)
        if version != SCHEMA_VERSION:
            connection.close()
            if migrate and version in (13, 14, 15, 16, 17):
                from .migrate import migrate_db
                migrate_db(target)
                connection = _connect(target, readonly=False)
                version = _schema_version(connection)
            if version != SCHEMA_VERSION:
                connection.close()
                raise SchemaError(
                    "schema 版本不匹配",
                    details={"expected": SCHEMA_VERSION, "actual": version, "path": str(target)},
                )
    return StoryDB(connection, target, readonly=readonly)


def create_db(path: str | Path, *, overwrite: bool = False) -> StoryDB:
    return open_db(path, create=True, overwrite=overwrite)
