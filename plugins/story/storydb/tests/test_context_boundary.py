import pytest

from storydb.db.database import open_db
from storydb.llm.fake import FakeLLM
from storydb.serve import observe, story_generate, beat_summary
from storydb.serve.runners import run_init_story


@pytest.mark.parametrize("view", ["reader", "character"])
@pytest.mark.parametrize("mode", ["auto", "reply"])
def test_restricted_request_is_projected_even_on_retry(tmp_path, view, mode, monkeypatch):
    path = tmp_path / "book.db"
    run_init_story({"args": {"db_path": str(path), "title": "访客"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T1_2_entity(id,kind,name,description) VALUES (1,'character','甲','秘密标记')")
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title,summary) VALUES (1,1,'见面','秘密标记'),(2,2,'秘密标记','揭露')")
        db.execute("INSERT INTO T2_5_fact(id,statement,reader_reveal_beat_id) VALUES (1,'秘密标记',2)")
        db.execute("INSERT INTO T2_6_knowledge(fact_id,entity_id,state,since_beat_id) VALUES (1,1,'knows',2)")
    monkeypatch.setattr(observe, "_job_skills", "秘密标记")
    args = {"prompt": "讲讲这里", "mode": mode, "references": [{"type":"beat","id":2}],
            "memory": {"beatId":1, "view":view, "povId":1, "pins":["beat:2","entity:1","fact:1"]}}
    llm = FakeLLM({"story.generate": ["{}", {"reply":"ok"}]})
    story_generate.analyze({"dbPath": str(path), "args":args}, llm=llm)
    assert len(llm.calls) == 2
    assert "秘密标记" not in str(llm.calls)
    if mode == "reply":
        assert "表结构" not in str(llm.calls) and "现有记录" not in str(llm.calls)
    with open_db(path, readonly=True) as db:
        assert "秘密标记" not in str(beat_summary._context(db, {**args, "summary":"分析", "beat_id":1}))
    args["memory"]["beatId"] = 2
    llm = FakeLLM({"story.generate": [{"reply":"ok"}]})
    story_generate.analyze({"dbPath": str(path), "args":args}, llm=llm)
    assert "秘密标记" in llm.calls[0].messages[1]["content"]
