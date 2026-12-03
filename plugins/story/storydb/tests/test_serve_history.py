import sqlite3
import time
from contextlib import closing

from starlette.testclient import TestClient

from storydb.serve.app import create_app
from storydb.serve.read import encode_project_id
from storydb.serve.runners import run_init_story

SESSION = "a" * 32
AUTH = {"Authorization": "Bearer test", "X-Story-History": SESSION}


def test_story_history_restores_records_and_cascades(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("INSERT INTO T2_1_beat(id, ordinal, title, summary) VALUES (1, 1, '相遇', '旧摘要')")
        db.execute("INSERT INTO T1_2_entity(id, name, kind) VALUES (1, '阿柳', 'character')")
        db.execute("INSERT INTO T2_2_beat_entity(beat_id, entity_id) VALUES (1, 1)")
    app = create_app(token="test", state_dir=tmp_path / "state", skip_session_manager=True)
    base = f"/api/projects/{encode_project_id(path)}"
    with TestClient(app, headers=AUTH) as client:
        saved = client.post(f"{base}/records/beat/1/save", json={"fields": {"summary": "新摘要"}})
        assert saved.is_success, saved.text
        edit = saved.headers["x-story-history"]
        deleted = client.request("DELETE", f"{base}/records/beat/1", json={})
        assert deleted.is_success, deleted.text
        deletion = deleted.headers["x-story-history"]

        def replay(identity, direction):
            response = client.post(f"/api/history/{SESSION}/{identity}/{direction}")
            assert response.is_success, response.text

        replay(deletion, "undo")
        restored = client.get(f"{base}/records/beat/1").json()
        assert restored["fields"]["summary"] == "新摘要"
        assert restored["related"]["T2_2_beat_entity"][0]["entity_id"] == 1
        replay(edit, "undo")
        assert client.get(f"{base}/records/beat/1").json()["fields"]["summary"] == "旧摘要"
        replay(edit, "redo")
        replay(deletion, "redo")
        assert client.get(f"{base}/records/beat/1").status_code == 404

        with closing(sqlite3.connect(path)) as db, db:
            db.execute("UPDATE T1_2_entity SET name = '外部修改' WHERE id = 1")
        response = client.post(f"/api/history/{SESSION}/{deletion}/undo")
        assert response.status_code == 409
        assert client.get(f"{base}/records/entity/1").json()["fields"]["name"] == "外部修改"


def test_story_history_restores_a_database_created_by_a_job(tmp_path):
    path = tmp_path / "new.db"
    app = create_app(token="test", state_dir=tmp_path / "state", skip_session_manager=True)
    with TestClient(app, headers=AUTH) as client:
        started = client.post("/api/jobs", json={
            "kind": "init_story", "dbPath": str(path), "args": {"db_path": str(path), "title": "新故事"},
        })
        assert started.is_success, started.text
        job = started.json()["job"]
        for _ in range(100):
            job = client.get(f"/api/jobs/{job['id']}").json()["job"]
            if job["state"] not in ("queued", "running"):
                break
            time.sleep(0.05)
        assert job["state"] == "succeeded", job
        assert job["historySession"] == SESSION
        assert path.exists()
        entry = f"/api/history/{SESSION}/{job['historyId']}"
        undone = client.post(f"{entry}/undo")
        assert undone.is_success, undone.text
        assert not path.exists()
        redone = client.post(f"{entry}/redo")
        assert redone.is_success, redone.text
        assert path.exists()



def test_bulk_delete_is_one_reversible_transaction(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO T1_2_entity(id, name, kind) VALUES (1, '阿柳', 'character'), (2, '阿林', 'character')")
    app = create_app(token="test", state_dir=tmp_path / "state", skip_session_manager=True)
    base = f"/api/projects/{encode_project_id(path)}"
    delete = f"{base}/tables/T1_2_entity/delete-rows"
    with TestClient(app, headers=AUTH) as client:
        failed = client.post(delete, json={"rows": [{"pk": 1}, {"pk": 3}]})
        assert not failed.is_success and "x-story-history" not in failed.headers
        assert client.get(f"{base}/records/entity/1").is_success

        deleted = client.post(delete, json={"rows": [{"pk": 1}, {"pk": 2}]})
        assert deleted.is_success, deleted.text
        assert all(client.get(f"{base}/records/entity/{row}").status_code == 404 for row in (1, 2))
        identity = deleted.headers["x-story-history"]
        assert client.post(f"/api/history/{SESSION}/{identity}/undo").is_success
        assert all(client.get(f"{base}/records/entity/{row}").is_success for row in (1, 2))
