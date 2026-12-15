from contextlib import nullcontext
import sqlite3
from types import SimpleNamespace

import pytest

from storydb.db import create_db, open_db
from storydb.serve import data, read, records, writing


@pytest.fixture
def chapter(tmp_path):
    path = tmp_path / "test.db"
    with create_db(path) as db:
        writing._create(db, {"title": "稿件", "chapter": "第一章"})
        db.execute("INSERT INTO T3_2_scene(episode_id,ordinal) VALUES (1,1),(1,2)")
        db.execute("INSERT INTO T3_4_shot(scene_id,ordinal,start_ms,end_ms,time_ms) VALUES (2,1,0,20,20)")
    return path


def commit(path, **changes):
    with open_db(path) as db:
        revision = data.revision(db)
    payload = dict(action="commit", confirm=True, episode=1, revision=revision,
                   notes=[dict(id="abc", body="确认位置", quote="甲", start=1, stop=2)],
                   blocks=[dict(owner="scene:1", md="甲"), dict(owner="shot:1", md="乙")])
    payload.update(changes)
    jobs = SimpleNamespace(write_guard=lambda *args, **kwargs: nullcontext())
    return writing.save(path, payload, jobs=jobs, connections=read.ConnectionCache())


def test_mixed_chapter_and_first_last_shot(chapter):
    commit(chapter)
    with open_db(chapter) as db:
        result = writing.library(db)
        assert [s["body_md"] for s in result["scenes"]] == ["甲", ""]
        assert result["shots"][0]["body_md"] == "乙"
        assert db.execute("SELECT word_count FROM T3_5_manuscript").fetchone()[0] == 2
        db.execute("INSERT INTO T3_4_shot(scene_id,ordinal,start_ms,end_ms,time_ms) VALUES (1,1,0,10,10)")
        assert db.execute("SELECT body_md FROM T3_2_scene WHERE id=1").fetchone()[0] == ""
        assert db.execute("SELECT body_md FROM T3_4_shot WHERE scene_id=1").fetchone()[0] == "甲"
        db.execute("DELETE FROM T3_4_shot WHERE scene_id=1")
        assert db.execute("SELECT body_md FROM T3_2_scene WHERE id=1").fetchone()[0] == "甲"
        db.execute("DELETE FROM T3_1_episode")
        assert not writing.library(db)["notes"]


def test_stale_cross_chapter_and_unconfirmed_writes_rejected(chapter):
    with open_db(chapter) as db:
        writing._create(db, {"book": 1, "chapter": "第二章"})
        db.execute("INSERT INTO T3_2_scene(episode_id,ordinal) VALUES (2,1)")
    with pytest.raises(records.StaleError):
        commit(chapter, revision="old")
    with pytest.raises(read.InvalidError):
        commit(chapter, confirm=False)
    with pytest.raises(read.InvalidError):
        commit(chapter, blocks=[dict(owner="scene:3", md="错章")])
    with pytest.raises(read.InvalidError):
        commit(chapter, blocks=[dict(owner="scene:2", md="场下有镜")])
    with pytest.raises(read.InvalidError):
        commit(chapter, notes=[{}])
    with open_db(chapter) as db:
        assert all(not row["body_md"] for row in writing.library(db)["scenes"])
        assert not db.execute("SELECT body_md FROM T3_4_shot").fetchone()[0]


def test_incomplete_payload_cannot_clear_an_existing_chapter(chapter):
    commit(chapter)
    for invalid in ({"blocks": []}, {"notes": "invalid"},
                    {"notes": [dict(id="bad", body="批注", quote="甲", start=4, stop=2)]}):
        with pytest.raises(read.InvalidError):
            commit(chapter, **invalid)
    with open_db(chapter) as db:
        result = writing.library(db)
        assert result["scenes"][0]["body_md"] == "甲"
        assert result["notes"][0]["id"] == "abc"


def test_raw_edits_cannot_duplicate_or_overwrite_a_scene_body(chapter):
    commit(chapter)
    with open_db(chapter) as db:
        with pytest.raises(sqlite3.IntegrityError, match="已有镜头"):
            db.execute("UPDATE T3_2_scene SET body_md='重复' WHERE id=2")
        with pytest.raises(sqlite3.IntegrityError, match="已有正文"):
            db.execute("""INSERT INTO T3_4_shot(scene_id,ordinal,start_ms,end_ms,time_ms,body_md)
                          VALUES (1,1,0,10,10,'覆盖')""")
        assert db.execute("SELECT body_md FROM T3_2_scene WHERE id=1").fetchone()[0] == "甲"
        assert db.execute("SELECT count(*) FROM T3_4_shot").fetchone()[0] == 1


def test_organize_shots_and_scenes_keep_body_in_chapter(chapter):
    commit(chapter)
    with open_db(chapter) as db, db.transaction():
        operations = [
            dict(op="update", table="T3_2_scene", pk={"id": 1}, values={"slugline": "海湾"}, reason="标明场地"),
            dict(op="insert", table="T3_4_shot", ref="arrival",
                 values=dict(scene_id=1, ordinal=1, start_ms=0, end_ms=50), reason="靠岸"),
            dict(op="delete", table="T3_4_shot", pk={"id": 1}, reason="移除旧镜头"),
        ]
        job = SimpleNamespace(kind="story_generate", state="succeeded",
                              args={"writing": dict(episode=1, purpose="organize")},
                              result=dict(path=str(chapter), revision="v1",
                                          changes=[dict(key=f"operation:{i}") for i in range(3)],
                                          plan=dict(operations=operations,
                                                    placement=[dict(paragraph=1, owner="@arrival"),
                                                               dict(paragraph=2, owner="scene:2")])))
        body = dict(episode=1, revision="v1", jobId="job", selected=[f"operation:{i}" for i in range(3)],
                    blocks=[dict(owner="scene:1", md="甲"), dict(owner="shot:1", md="乙")], notes=[])
        placements = writing._apply_preview(db, chapter, body, SimpleNamespace(maybe_get=lambda key: job))
        writing._write_chapter(db, body, placements)
        result = writing.library(db)
        assert result["scenes"][0]["slugline"] == "海湾"
        assert [s["body_md"] for s in result["scenes"]] == ["", "乙"]
        assert [s["body_md"] for s in result["shots"]] == ["甲"]


def test_organize_cannot_touch_another_chapter_or_override_body(chapter):
    with open_db(chapter) as db:
        writing._create(db, {"book": 1, "chapter": "第二章"})
        for operation in (
            dict(op="delete", table="T3_4_shot", pk={"id": 1}),
            dict(op="update", table="T3_2_scene", pk={"id": 1}, values={"slugline": "越界"}),
            dict(op="insert", table="T3_2_scene", values={"episode_id": 1, "ordinal": 3}),
            dict(op="delete", table="T3_1_episode", pk={"id": 1}),
            dict(op="insert", table="T3_2_scene", values={"episode_id": 2, "ordinal": 1, "body_md": "覆盖"}),
        ):
            with pytest.raises(read.InvalidError):
                writing.story_generate._execute(db, {"operations": [{**operation, "reason": "test"}]}, episode=2)
