import json
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from storydb.db.database import open_db
from storydb.llm.fake import FakeLLM
from storydb.serve import beat_summary, read
from storydb.serve.app import create_app
from storydb.serve.jobs import Job, JobManager
from storydb.serve.runners import run_init_story


def test_summary_previews_then_applies_transactionally(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "测试故事"}})
    job = Job(
        id="preview", kind="beat_summary", db_path=str(path),
        args={"db_path": str(path), "summary": "  小宁带来了信。  ", "skill_prompt": "按照简明风格描述。"},
    )
    llm = FakeLLM({"beat.summary": [{
        "beat": {"title": "来信", "function_tag": "冲突"},
        "nodes": [{"type": "entity", "op": "insert", "ref": "@person", "row": {"name": "小宁", "kind": "character"}, "reason": "摘要里出现的新人物"}],
        "related": [{"table": "T2_2_beat_entity", "op": "insert", "row": {"beat_id": "@beat", "entity_id": "@person"}, "reason": "小宁在该拍出场"}],
    }]})
    job.result = beat_summary.analyze(job.as_dict(), llm=llm)
    job.state = "succeeded"
    assert [item["action"] for item in job.result["changes"]] == ["insert", "insert", "insert"]
    assert "按照简明风格描述" not in llm.calls[0].messages[-1]["content"]
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT count(*) FROM T2_1_beat").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM T1_2_entity").fetchone()[0] == 0
    jobs = JobManager(tmp_path / "state", max_workers=1)
    connections = read.ConnectionCache()
    try:
        jobs._jobs[job.id] = job
        app = create_app(token="test", state_dir=tmp_path / "state", jobs=jobs, connections=connections, skip_session_manager=True)
        with TestClient(app, headers={"Authorization": "Bearer test"}) as client:
            route = f"/api/projects/{read.encode_project_id(str(path))}/beat-summary/apply"
            first = client.post(route, json={"jobId": job.id})
            assert first.status_code == 200, first.text
            second = client.post(route, json={"jobId": job.id})
            assert second.status_code == 409, second.text
        db = connections.get(path)
        beat = db.execute("SELECT title, summary FROM T2_1_beat").fetchone()
        assert tuple(beat) == ("来信", "  小宁带来了信。  ")
        assert db.execute("SELECT count(*) FROM T2_2_beat_entity").fetchone()[0] == 1
    finally:
        connections.close()
        jobs.shutdown()


def test_edit_summary_deletes_beat_scoped_relationships(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(id, ordinal, title, summary, obstacle) VALUES (1,1,'旧拍','两人出现。','旧阻碍')")
        db.execute("INSERT INTO T1_2_entity(id, name, kind) VALUES (1,'阿青','other'), (2,'小蓝','character')")
        db.execute("INSERT INTO T2_2_beat_entity(beat_id, entity_id) VALUES (1,1),(1,2)")
    llm = FakeLLM({"beat.summary": [{
        "beat": {"obstacle": None},
        "nodes": [{"type": "entity", "op": "delete", "id": 2, "reason": "只用于旧摘要"}],
        "related": [{"table": "T2_2_beat_entity", "delete": [{"beat_id": 1, "entity_id": 2, "reason": "删去出场"}]}],
    }]})
    args = {"db_path": str(path), "beat_id": 1, "summary": "只有阿青出现。"}
    job = Job(id="edit", kind="beat_summary", db_path=str(path), args=args)
    job.result = beat_summary.analyze(job.as_dict(), llm=llm)
    job.state = "succeeded"
    assert [item["action"] for item in job.result["changes"]] == ["update", "delete", "delete"]
    jobs = JobManager(tmp_path / "state", max_workers=1)
    connections = read.ConnectionCache()
    try:
        with open_db(path) as db, db.transaction():
            db.execute("UPDATE T2_1_beat SET title='另一个窗口改过' WHERE id=1")
        with pytest.raises(beat_summary.records.StaleError):
            beat_summary.apply(path, job, connections=connections, jobs=jobs)
        with open_db(path, readonly=True) as db:
            assert db.execute("SELECT count(*) FROM T2_2_beat_entity").fetchone()[0] == 2
            assert db.execute("SELECT obstacle FROM T2_1_beat").fetchone()[0] == "旧阻碍"
    finally:
        connections.close()
        jobs.shutdown()


@pytest.mark.parametrize("edited", [False, True])
def test_existing_summary_reuses_participant_and_foreshadow(tmp_path, edited):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(id, ordinal, title, summary, obstacle) VALUES (1,1,'收到信','阿青收到信。','找不到信封')")
        db.execute("INSERT INTO T1_2_entity(id, name, kind) VALUES (1,'阿青','character')")
        db.execute("INSERT INTO T2_2_beat_entity(beat_id, entity_id, role) VALUES (1,1,'witness')")
        db.execute("INSERT INTO T2_4_foreshadow(id, subject) VALUES (1,'信')")
        db.execute("INSERT INTO T2_8_foreshadow_beat(foreshadow_id, beat_id, status, description) VALUES (1,1,'planted','收到信')")

    summary = "阿青收到一封未署名的信。" if edited else "阿青收到信。"
    args = {"db_path": str(path), "beat_id": 1, "summary": summary,
            "beforeFields": {"summary": "阿青收到信。", "obstacle": "找不到信封"},
            "fields": {"obstacle": None} if edited else {}}
    job = Job(id="edit", kind="beat_summary", db_path=str(path), args=args)
    llm = FakeLLM({"beat.summary": [{
        "beat": {}, "summary": summary, "nodes": [],
        "related": [
            {"table": "T2_2_beat_entity", "op": "insert", "row": {"entity_id": 1}},
            {"table": "T2_8_foreshadow_beat", "op": "insert",
             "row": {"beat_id": "@beat", "foreshadow_id": 1, "status": "planted",
                     "description": "未署名" if edited else "收到信"}},
        ],
    }]})
    job.result = beat_summary.analyze(job.as_dict(), llm=llm)
    job.state = "succeeded"
    content = llm.calls[0].messages[-1]["content"]
    payload = json.loads(content[content.index("{"):])
    assert payload["修改前的拍"]["summary"] == "阿青收到信。"
    assert payload["修改后的拍"]["summary"] == summary
    assert payload["修改后的拍"]["obstacle"] == (None if edited else "找不到信封")
    changes = job.result["changes"]
    if edited:
        assert [item["action"] for item in changes] == ["update", "update"]
        assert changes[1]["key"] == "related:0"
        assert job.result["plan"]["related"][0]["op"] == "update"
        assert changes[1]["before"] == {"description": "收到信"}
        assert changes[1]["after"] == {"description": "未署名"}
        with open_db(path, readonly=True) as db:
            assert db.execute("SELECT description FROM T2_8_foreshadow_beat").fetchone()[0] == "收到信"
        jobs = JobManager(tmp_path / "state", max_workers=1)
        connections = read.ConnectionCache()
        try:
            beat_summary.apply(path, job, connections=connections, jobs=jobs)
            db = connections.get(path)
            assert tuple(db.execute("SELECT summary, obstacle FROM T2_1_beat").fetchone()) == (summary, None)
            assert [tuple(row) for row in db.execute("SELECT role FROM T2_2_beat_entity")] == [("witness",)]
            assert [tuple(row) for row in db.execute("SELECT description FROM T2_8_foreshadow_beat")] == [("未署名",)]
        finally:
            connections.close()
            jobs.shutdown()
    else:
        assert changes == []


@pytest.mark.parametrize("node", [
    {"op": "create", "ref": "@person", "entity": {"name": "小宁", "kind": "character"}},
    {"ref": "@person", "name": "小宁", "kind": "character", "description": "送信人", "importance": 3, "original": True},
])
def test_summary_normalizes_wrapped_and_flat_actions(tmp_path, node):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    llm = FakeLLM({"beat.summary": [{
        "beat": {"title": "来信"},
        "nodes": [node],
        "related": [{"table": "T2_2_beat_entity", "create": [{"entity_id": "@person"}], "update": [], "delete": []}],
    }]})
    result = beat_summary.analyze({"args": {"db_path": str(path), "summary": "小宁带来了一封信。"}}, llm=llm)
    assert len(llm.calls) == 1
    assert result["plan"]["nodes"][0]["row"]["name"] == "小宁"
    assert result["plan"]["related"][0]["row"] == {"beat_id": "@beat", "entity_id": "@person"}
    assert [item["action"] for item in result["changes"]] == ["insert", "insert", "insert"]


def test_summary_fills_blank_summary_while_preserving_written_fields(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    llm = FakeLLM({"beat.summary": [{
        "beat": {"title": "模型拟题", "outcome": "两人碰面"},
        "summary": "两人在码头碰面。", "nodes": [], "related": [],
    }]})
    args = {"db_path": str(path), "summary": "", "fields": {"title": "我的标题", "goal": "会合"}}
    result = beat_summary.analyze({"args": args}, llm=llm)
    beat = result["changes"][0]["after"]
    assert (beat["title"], beat["goal"], beat["outcome"], beat["summary"]) == ("我的标题", "会合", "两人碰面", "两人在码头碰面。")


def test_review_flags_missing_summary_and_can_filter_message(tmp_path):
    path = tmp_path / "audit.db"
    run_init_story({"args": {"db_path": str(path), "title": "审阅"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(ordinal,title,summary) VALUES (1,'码头来信','  '),(2,'离开','跨过码头。')")
    with open_db(path, readonly=True) as db:
        summary = read.review_summary(db)["items"]
        assert {"issue": "beat_missing_summary", "severity": "warn", "count": 1} in summary
        result = read.review(db, paged=True, severity="warn", q="码头", limit=1)
        assert len(result["items"]) == 1
        assert result["items"][0]["source"] == "beat"
        assert result["items"][0]["issue"] == "beat_missing_summary"
        assert result["next"] is None
