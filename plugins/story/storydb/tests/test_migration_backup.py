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


def test_v25_preserves_parent_episode_counts_and_annotations(tmp_path):
    path = tmp_path / "manuscript.db"
    with create_db(path) as db:
        db.connection.executescript("""
            DROP TRIGGER body_scene_guard;
            DROP TRIGGER body_first_shot;
            DROP TRIGGER body_last_shot;
            DROP TRIGGER body_move_shot;
            DROP TABLE _story_body_note;
            ALTER TABLE T3_2_scene DROP COLUMN body_md;
            ALTER TABLE T3_4_shot DROP COLUMN body_md;
            ALTER TABLE T3_1_episode RENAME COLUMN manuscript_id TO draft_id;
            ALTER TABLE T3_5_manuscript RENAME COLUMN parent_manuscript_id TO parent_draft_id;
            ALTER TABLE T3_5_manuscript RENAME TO T3_5_draft;
            CREATE TABLE _story_annotation (node_id INTEGER, type TEXT, field TEXT, body TEXT);
            INSERT INTO T3_5_draft(id,title,form,parent_draft_id) VALUES (1,'原稿','novel',NULL),(2,'续稿','novel',1);
            INSERT INTO T3_1_episode(id,draft_id,no,title) VALUES (1,2,1,'起航');
            INSERT INTO T3_2_scene(episode_id,ordinal,word_count) VALUES (1,1,91);
            INSERT INTO _story_annotation VALUES (2,'draft','parent_draft_id','核对稿件');
            PRAGMA user_version=25;
        """)
    migrate.migrate_db(path)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT parent_manuscript_id,word_count FROM T3_5_manuscript WHERE id=2").fetchone() == (1, 91)
        assert db.execute("SELECT manuscript_id FROM T3_1_episode").fetchone() == (2,)
        assert db.execute("SELECT body_md FROM T3_2_scene").fetchone() == ("",)
        assert db.execute("SELECT type,field,body FROM _story_annotation").fetchone() == (
            "manuscript", "parent_manuscript_id", "核对稿件")
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
