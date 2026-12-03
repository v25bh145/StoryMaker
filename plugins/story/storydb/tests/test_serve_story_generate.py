import os

import pytest
from starlette.testclient import TestClient

from storydb.db.database import open_db
from storydb.llm.fake import FakeLLM
from storydb.serve import read, story_generate
from storydb.serve.app import create_app
from storydb.serve.jobs import Job, JobManager
from storydb.serve.runners import run_init_story


def test_generated_preview_applies_linked_inserts_and_update_only_after_confirmation(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T1_2_entity(id, name, kind) VALUES (1,'阿岚','character')")
    job = Job(id="generation", kind="story_generate", db_path=str(path), args={"prompt": "安排两人相遇"})
    plan = {"operations": [
        {"table": "T1_2_entity", "op": "insert", "ref": "witness", "values": {"name": "小宁", "kind": "character"}, "reason": "新增证人"},
        {"table": "T2_1_beat", "op": "insert", "ref": "meeting", "values": {"title": "来信"}, "reason": "写出两人相遇"},
        {"table": "T2_2_beat_entity", "op": "insert", "values": {"beat_id": {"ref": "meeting"}, "entity_id": {"ref": "witness"}}, "reason": "挂接证人"},
        {"table": "T1_2_entity", "op": "update", "pk": {"id": 1}, "values": {"description": "寻找证人的调查员"}, "reason": "补充角色身份"},
    ]}
    job.result = story_generate.analyze(job.as_dict(), llm=FakeLLM({"story.generate": [plan]}))
    job.state = "succeeded"
    assert job.result["changes"][2]["after"] == {"beat_id": 1, "entity_id": 2}
    assert job.result["changes"][3]["before"]["description"] is None
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT count(*) FROM T2_1_beat").fetchone()[0] == 0
    jobs = JobManager(tmp_path / "state", max_workers=1)
    connections = read.ConnectionCache()
    jobs._jobs[job.id] = job
    try:
        app = create_app(token="test", state_dir=tmp_path / "state", jobs=jobs, connections=connections, skip_session_manager=True)
        with TestClient(app, headers={"Authorization": "Bearer test"}) as client:
            route = f"/api/projects/{read.encode_project_id(str(path))}/story-generate/apply"
            assert client.post(route, json={"jobId": job.id}).status_code == 400
            original_mode = path.stat().st_mode
            path.chmod(0o444)
            try:
                if not os.access(path, os.W_OK):
                    denied = client.post(route, json={"jobId": job.id, "confirm": True})
                    assert denied.status_code == 400, denied.text
                    assert denied.json()["error"]["code"] == "E_READONLY"
            finally:
                path.chmod(original_mode)
            applied = client.post(route, json={"jobId": job.id, "confirm": True})
            assert applied.status_code == 200, applied.text
            assert applied.json()["applied"] == 4
            assert client.post(route, json={"jobId": job.id, "confirm": True}).status_code == 409
    finally:
        jobs.shutdown()
        connections.close()
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT title FROM T2_1_beat").fetchone()[0] == "来信"
        assert db.execute("SELECT entity_id FROM T2_2_beat_entity").fetchone()[0] == 2
        assert db.execute("SELECT description FROM T1_2_entity WHERE id=1").fetchone()[0] == "寻找证人的调查员"


def test_generated_preview_rejects_reference_to_wrong_node_type(tmp_path):
    from storydb.errors import LLMOutputError

    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    plan = {"operations": [
        {"table": "T2_1_beat", "op": "insert", "ref": "beat", "values": {"title": "来信"}, "reason": "出场"},
        {"table": "T2_2_beat_entity", "op": "insert", "values": {"beat_id": {"ref": "beat"}, "entity_id": {"ref": "beat"}}, "reason": "关联"},
    ]}
    job = {"dbPath": str(path), "args": {"prompt": "新增一拍"}}
    with pytest.raises(LLMOutputError, match="类型不符"):
        story_generate.analyze(job, llm=FakeLLM({"story.generate": [plan] * 3}))
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT count(*) FROM T2_1_beat").fetchone()[0] == 0


def test_generated_ending_replaces_previous_ending_after_review(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(id, ordinal, title) VALUES (1,1,'埋设'), (2,2,'回收'), (3,3,'反转')")
        db.execute("INSERT INTO T2_4_foreshadow(id, subject) VALUES (1,'钥匙')")
        db.execute(
            "INSERT INTO T2_8_foreshadow_beat VALUES (1,'planted',1,'发现钥匙'), (1,'paid',2,'找到门锁')",
        )
    proposal = {
        "op": "insert", "table": "T2_8_foreshadow_beat",
        "values": {"foreshadow_id": 1, "beat_id": 3, "status": "subverted", "description": "钥匙是假的"},
        "reason": "调整钥匙伏笔的收尾",
    }
    duplicate = {**proposal, "values": {**proposal["values"], "beat_id": 2}}
    llm = FakeLLM({"story.generate": [{"operations": [proposal, duplicate]}, {"operations": [proposal]}]})
    job = Job(id="ending", kind="story_generate", db_path=str(path), args={"prompt": "调整钥匙的回收"})
    job.result = story_generate.analyze(job.as_dict(), llm=llm)
    job.state = "succeeded"
    assert len(llm.calls) == 2
    [change] = job.result["changes"]
    assert change["action"] == "update"
    assert change["before"] == {"beat_id": 2, "status": "paid", "description": "找到门锁"}
    assert change["after"] == {"beat_id": 3, "status": "subverted", "description": "钥匙是假的"}

    def ending():
        with open_db(path, readonly=True) as db:
            return [tuple(row) for row in db.execute(
                "SELECT beat_id, status, description FROM T2_8_foreshadow_beat WHERE status != 'planted'"
            )]

    assert ending() == [(2, "paid", "找到门锁")]
    jobs = JobManager(tmp_path / "state", max_workers=1)
    connections = read.ConnectionCache()
    try:
        with pytest.raises(read.InvalidError):
            story_generate.apply(path, job, connections=connections, jobs=jobs,
                                 edits={change["key"]: {"status": "emphasized"}})
        assert ending() == [(2, "paid", "找到门锁")]
        result = story_generate.apply(path, job, connections=connections, jobs=jobs,
                                      edits={change["key"]: {"description": "钥匙是道具"}})
        assert result == {"applied": 1}
        assert ending() == [(3, "subverted", "钥匙是道具")]
    finally:
        connections.close()
        jobs.shutdown()


def test_generated_plan_repairs_guessed_foreign_key_and_includes_explicit_reference(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T1_2_entity(id, name, kind) VALUES (1, '证人', 'character')")
        db.connection.executemany("INSERT INTO T1_2_entity(name, kind) VALUES (?, 'character')",
                                  [(f"角色 {number}",) for number in range(45)])
    beat = {"table": "T2_1_beat", "op": "insert", "ref": "meeting", "values": {"title": "到访"}, "reason": "新增拍"}
    link = {"table": "T2_2_beat_entity", "op": "insert", "reason": "关联人物",
            "values": {"beat_id": {"ref": "meeting"}, "entity_id": 999}}
    repaired = {**link, "values": {**link["values"], "entity_id": 1}}
    llm = FakeLLM({"story.generate": [{"operations": [beat, link]}, {"operations": [beat, repaired]}]})
    job = {"dbPath": str(path), "args": {"prompt": "让此人出现", "references": [{"type": "entity", "id": 1}]}}
    result = story_generate.analyze(job, llm=llm)
    assert len(llm.calls) == 2
    assert "T2_2_beat_entity.entity_id" in str(llm.calls[1])
    assert "证人" in str(llm.calls[0])
    assert result["changes"][1]["after"] == {"beat_id": 1, "entity_id": 1}
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT count(*) FROM T2_1_beat").fetchone()[0] == 0
