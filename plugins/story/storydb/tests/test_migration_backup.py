from contextlib import closing
import sqlite3

import pytest

from storydb.db import migrate, create_db
from storydb.errors import SchemaError


def legacy(tmp_path):
    path = tmp_path / "old.db"
    with create_db(path) as db:
        db.execute("PRAGMA user_version=24")
        db.execute("INSERT INTO T1_2_entity(kind,name) VALUES('character','陆舟')")
    return path


def test_verified_backup_restores_old_schema_and_data(tmp_path):
    path = legacy(tmp_path)
    migrate.migrate_db(path)
    migrate.migrate_db(path)
    backup, = tmp_path.glob("*.backup")
    with closing(sqlite3.connect(backup)) as restored:
        assert restored.execute("PRAGMA user_version").fetchone()[0] == 24
        assert restored.execute("SELECT name FROM T1_2_entity").fetchone()[0] == "陆舟"


def test_migration_stops_if_backup_fails(tmp_path, monkeypatch):
    path = legacy(tmp_path)
    def fail(*args):
        raise OSError("disk full")
    monkeypatch.setattr(migrate, "_backup", fail)
    with pytest.raises(SchemaError, match="停止升级"):
        migrate.migrate_db(path)
    assert migrate.needs_migration(path)
