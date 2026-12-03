import pytest

from storydb.db.database import open_db
from storydb.serve import merge_records, read, records, timeline
from storydb.serve.runners import run_init_story


@pytest.fixture
def project(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    connections = read.ConnectionCache()
    try:
        yield path, {"connections": connections, "jobs": None}
    finally:
        connections.close()


def test_merge_preserves_profile_and_resolves_duplicate_related_fields(project):
    path, session = project
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T1_2_entity(id, name, kind, description) VALUES (1, '来源', 'character', '甲'), (2, '目标', 'character', '乙')")
        db.execute("UPDATE T1_4_character_profile SET occupation = '医生' WHERE entity_id = 1")
        db.execute("INSERT INTO T2_1_beat(id, ordinal, title) VALUES (1, 1, '开场')")
        db.execute("INSERT INTO T2_2_beat_entity(beat_id, entity_id, role) VALUES (1, 1, 'actor'), (1, 2, 'witness')")
    pair = {"sourceId": 1, "targetId": 2}
    preview = merge_records.merge_records(path, "entity", {**pair, "preview": True}, **session)
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT count(*) FROM T1_2_entity").fetchone()[0] == 2
    role = next(field for field in preview["conflicts"] if field["column"] == "role")
    assert role["target"] == "witness" and role["source"] == "actor"
    choices = {"record:name": "合并角色", "record:description": "共同介绍", role["key"]: role["source"]}
    merge_records.merge_records(path, "entity", {**pair, "revision": preview["revision"], "choices": choices}, **session)
    with open_db(path, readonly=True) as db:
        assert tuple(db.execute("SELECT id, name, description FROM T1_2_entity").fetchone()) == (2, "合并角色", "共同介绍")
        assert tuple(db.execute("SELECT entity_id, occupation FROM T1_4_character_profile").fetchone()) == (2, "医生")
        assert tuple(db.execute("SELECT entity_id, role FROM T2_2_beat_entity").fetchone()) == (2, "actor")
        assert not list(db.execute("PRAGMA foreign_key_check"))


def test_relative_insertion_and_atomic_timeline_writes(project):
    path, session = project
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T3_5_draft(id,title,form) VALUES (1,'草稿','script')")
        db.execute("INSERT INTO T3_1_episode(id,no,title,draft_id) VALUES (1,1,'章节',1)")
        db.execute("INSERT INTO T3_2_scene(id,episode_id,ordinal,slugline) VALUES (1,1,1,'码头')")
        db.execute("INSERT INTO T3_4_shot(id,scene_id,ordinal,start_ms,end_ms,time_ms) VALUES (1,1,1,0,2000,2000)")
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (1,1,'甲'), (2,2,'乙')")
    inserted = records.record_create(path, "beat", {"fields": {"title": "之间"}, "position": {"beforeId": 2},
                                                    "track": {"episodeId": 1, "start": 250, "end": 750}}, **session)
    beat_id = inserted["id"]
    records.record_create(path, "shot", {"fields": {"scene_id": 1, "start_ms": 2000, "end_ms": 3000},
                                        "position": {"beforeId": 1}}, **session)
    batch = [
        {"id": 1, "type": "shot", "start": 500, "end": 2200, "base": {"start": 0, "end": 2000}},
        {"id": beat_id, "type": "beat", "start": 550, "end": 1150, "base": {"start": 250, "end": 750}},
        {"id": 1, "type": "scene", "start": 350, "end": 3200, "base": None},
    ]
    invalid = {**batch[1], "base": None}
    with pytest.raises(records.StaleError):
        timeline.save_spans(path, 1, [batch[0], invalid], **session)
    with open_db(path, readonly=True) as db:
        assert [row[0] for row in db.execute("SELECT title FROM T2_1_beat ORDER BY ordinal")] == ["甲", "之间", "乙"]
        assert tuple(db.execute("SELECT start_ms, end_ms FROM T3_4_shot WHERE id = 1").fetchone()) == (0, 2000)
    timeline.save_spans(path, 1, batch, **session)
    with open_db(path, readonly=True) as db:
        assert timeline.clip_spans(db, 1)["spans"] == {
            f"beat:{beat_id}": {"start": 550, "end": 1150}, "scene:1": {"start": 350, "end": 3200},
        }
        assert tuple(db.execute("SELECT ordinal,start_ms,end_ms,time_ms FROM T3_4_shot WHERE id = 1").fetchone()) == (2, 500, 2200, 1700)
