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


def test_chapter_defaults_and_nested_body_selection(tmp_path):
    from storydb.serve import memory
    path = tmp_path / "book.db"
    run_init_story({"args": {"db_path": str(path), "title": "访客"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T3_5_manuscript(id,title,form) VALUES (1,'稿','novel')")
        db.execute("INSERT INTO T3_1_episode(id,no,title,manuscript_id) VALUES (1,1,'一章',1),(2,2,'二章',1)")
        db.execute("INSERT INTO T3_2_scene(id,episode_id,ordinal,body_md) VALUES (1,1,1,'甲'),(2,1,2,''),(3,2,1,'乙')")
        db.execute("INSERT INTO T3_4_shot(id,scene_id,ordinal,start_ms,end_ms,time_ms) VALUES (1,2,1,0,10,10),(2,2,2,10,20,10)")
        db.execute("UPDATE T3_4_shot SET body_md='镜头'||id")
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (1,1,'第一拍'),(2,2,'第二拍')")
        db.execute("INSERT INTO T3_3_scene_beat(scene_id,beat_id) VALUES (1,1),(2,1),(3,2)")
        db.execute("INSERT INTO T1_2_entity(id,kind,name) VALUES (1,'character','客人')")
        db.execute("INSERT INTO T2_2_beat_entity(beat_id,entity_id,role) VALUES (1,1,'actor')")
        def bodies(*pins):
            context = memory.build(db, {"memory": {"pins": list(pins), "bodies": True}})
            return {e["key"]: e["details"]["body_md"] for e in context["entries"] if "body_md" in e["details"]}
        assert bodies("manuscript:1", "episode:1") == {"episode:1": "甲\n\n镜头1\n\n镜头2"}
        assert bodies("manuscript:1", "episode:1", "scene:2", "shot:2") == {"shot:2": "镜头2"}
        assert bodies("scene:1", "scene:2", "shot:1") == {"scene:1": "甲", "shot:1": "镜头1"}
        db.execute("INSERT INTO T3_1_episode(id,no,title,manuscript_id) VALUES (3,3,'空章',1)")
        assert not bodies("manuscript:1", "episode:3")
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (3,3,'共用第一场')")
        db.execute("INSERT INTO T3_3_scene_beat(scene_id,beat_id) VALUES (1,3)")
        assert bodies("beat:1", "beat:3") == {"beat:1": "甲\n\n镜头1\n\n镜头2"}
        assert bodies("beat:1") == {"beat:1": "甲\n\n镜头1\n\n镜头2"}
        args = {"writing": {"episode": 1, "purpose": "assist"}, "memory": {"bodies": True}}
        context = memory.build(db, args, preview=True)
        assert {"manuscript:1", "episode:1", "scene:1", "scene:2", "shot:1", "beat:1", "entity:1"} <= set(context["defaultPins"])
        assert "beat:2" not in context["defaultPins"] and "乙" not in str(context)
        assert memory.build(db, args)["entries"] == context["entries"]
        args["memory"]["pins"] = []
        assert not memory.build(db, args)["entries"]


def test_unlimited_selection_and_position(tmp_path):
    from storydb.serve import memory
    path = tmp_path / "book.db"
    run_init_story({"args": {"db_path": str(path), "title": "访客"}})
    with open_db(path) as db, db.transaction():
        keys = [f"beat:{n}" for n in range(1, 206)]
        for n in range(1, 206):
            db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (?,?,?)", (n, n, str(n)))
        result = memory.build(db, {"memory": {"beatId": 204, "exclude": ["beat:2"]}})
        assert {e["key"] for e in result["entries"]} == set(keys[:-1]) - {"beat:2"}
        options = {"pins": keys, "edits": {k: {"title": "临时标题"} for k in keys}}
        assert len(memory.build(db, {"memory": options})["entries"]) == 205
        assert not memory.build(db, {"memory": {**options, "exclude": keys}})["entries"]


def test_auto_selection_filters_unknown_excluded_and_hidden(tmp_path):
    from storydb.serve.context_selection import select
    path = tmp_path / "book.db"
    run_init_story({"args": {"db_path": str(path), "title": "访客"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (1,1,'未显示的标题'),(2,2,'未来'),(3,3,'排除')")
    job = {"dbPath": str(path), "args": {"prompt": "复习", "memory": {"beatId": 1, "exclude": ["beat:3"]}}}
    llm = FakeLLM({"story.context": [{"keys": ["beat:1", "beat:2", "beat:3", "beat:1", "beat:99"]}]})
    assert select(job, llm=llm) == {"keys": ["beat:1"]}
    assert all(s not in llm.calls[0].messages[1]["content"] for s in ("未显示的标题", "未来", "排除"))


def test_cascaded_knowledge_delete_is_only_counted_once(tmp_path):
    from storydb.errors import LLMOutputError
    from storydb.serve import read
    from storydb.serve.jobs import Job, JobManager

    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T1_2_entity(id,kind,name) VALUES (1,'character','证人')")
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (112,1,'作证')")
        db.execute("INSERT INTO T2_5_fact(id,statement) VALUES (103,'供词获证实')")
        db.execute("INSERT INTO T2_6_knowledge(id,fact_id,entity_id,since_beat_id) VALUES (70,103,1,112)")
    job = Job(id="cascade", kind="story_generate", db_path=str(path), args={"prompt": "删除事实和知晓记录"})
    parent = {"op": "delete", "table": "T2_5_fact", "pk": {"id": 103}, "reason": "移除旧供词"}
    child = {"op": "delete", "table": "T2_6_knowledge", "pk": {"id": 70}, "reason": "清理知晓记录"}
    invalid = {"operations": [parent, {**child, "pk": {"id": 71}}]}
    with pytest.raises(LLMOutputError, match="删除找不到"):
        story_generate.analyze(job.as_dict(), llm=FakeLLM({"story.generate": [invalid] * 3}))
    llm = FakeLLM({"story.generate": [{"operations": [parent, child]}]})
    job.result = story_generate.analyze(job.as_dict(), llm=llm)
    assert len(llm.calls) == 1
    change, = job.result["changes"]
    assert change["impacts"]["cascade"][0]["table"] == "T2_6_knowledge"
    job.state = "succeeded"
    jobs = JobManager(tmp_path / "jobs")
    cache = read.ConnectionCache()
    try:
        assert story_generate.apply(path, job, connections=cache, jobs=jobs) == {"applied": 1}
    finally:
        cache.close()
        jobs.shutdown()
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT count(*) FROM T2_6_knowledge").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM T2_5_fact").fetchone()[0] == 0
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


@pytest.mark.parametrize("inline", [False, True])
def test_assistant_modes_and_paragraph_suggestions(tmp_path, inline):
    import json
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T3_5_manuscript(id,title,form) VALUES(1,'风筝','novel')")
        db.execute("INSERT INTO T3_1_episode(id,manuscript_id,no,title) VALUES(1,1,1,'放飞')")
        db.execute("INSERT INTO T3_2_scene(id,episode_id,ordinal,body_md) VALUES(1,1,1,'已入库')")
    blocks = [{"md": f"草稿第{i}段", "owner": "scene:1", "id": str(i)} for i in range(1, 5)]
    args = {"prompt": "补写开头，改写第二段，删除第三段"}
    task = "story.prose" if inline else "story.generate"
    if inline:
        args["writing"] = {"purpose": "assist", "episode": 1,
                           "current": [dict(b, paragraph=i) for i, b in enumerate(blocks, 1)]}
    else:
        args["draft"] = {"episode": 1, "blocks": blocks}
    request = {"dbPath": str(path), "args": args}
    plan = {"suggestions": [
        {"op": "before", "paragraph": 1, "text": "起风了。", "reason": "环境"},
        {"op": "replace", "paragraph": 2, "text": "风筝升空。", "reason": "放飞"},
        {"op": "delete", "paragraph": 3, "reason": "删去重复"},
        {"op": "replace", "paragraph": 4, "text": "草稿第4段", "reason": "未变化"},
    ]}
    if not inline:
        plan["operations"] = [{"op": "insert", "table": "T2_1_beat", "values": {"title": "放飞"}, "reason": "放飞"}]
    answer = {"reply": "仅讨论。"}
    llm = FakeLLM({task: [answer, plan]})
    result = story_generate.analyze(request, llm=llm)
    assert len(llm.calls) == 2
    payload = json.loads(llm.calls[0].messages[1]["content"])
    assert payload["输出方式"] == "修改内容"
    assert payload["章节" if inline else "正文草稿"]["current"][0]["md"] == "草稿第1段"
    assert [s["op"] for s in result["suggestions"]] == ["before", "replace", "delete"]
    assert result["suggestions"][2]["original"] == "草稿第3段"
    if not inline:
        assert result["draft"]["blocks"] == blocks
        assert result["changes"][0]["after"]["title"] == "放飞"
    for mode, responses in [("auto", [answer]), ("reply", [plan, answer])]:
        args["mode"] = mode
        llm = FakeLLM({task: responses})
        result = story_generate.analyze(request, llm=llm)
        assert len(llm.calls) == len(responses)
        assert result["reply"] == "仅讨论。" and not result.get("suggestions") and not result.get("changes")
    if not inline:
        args["memory"] = {"view": "reader"}
        llm = FakeLLM({task: [answer]})
        story_generate.analyze(request, llm=llm)
        assert "草稿第1段" not in llm.calls[0].messages[1]["content"]
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT body_md FROM T3_2_scene").fetchone()[0] == "已入库"


def test_new_manuscript_adaptation_uses_pinned_chapter_over_open_draft(tmp_path):
    from storydb.serve import read
    from storydb.serve.jobs import Job, JobManager

    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T3_5_manuscript(id,title,form) VALUES(1,'原作','script')")
        db.execute("INSERT INTO T3_1_episode(id,manuscript_id,no,title) VALUES(1,1,1,'序幕'),(6,1,6,'尾声')")
        db.execute("INSERT INTO T3_2_scene(id,episode_id,ordinal,body_md) VALUES(1,1,1,'两家世仇'),(6,6,1,'结局')")
    blocks = [{"md": f"尾声草稿{i}", "owner": "scene:6", "id": str(i)} for i in range(240)]
    args = {"prompt": "新建新稿件类型为短篇小说，并新建第一章。将短剧的第一章正文改编为第三人称小说。",
            "draft": {"episode": 6, "blocks": blocks},
            "memory": {"pins": ["manuscript:1", "episode:1"], "bodies": True}}
    llm = FakeLLM({"story.generate": [dict(title="旧怨", chapter="开场", form="short_story", body="他们相遇了。")]})
    result = story_generate.analyze({"dbPath": str(path), "args": args}, llm=llm)
    payload = llm.calls[0].messages[1]["content"]
    assert "两家世仇" in payload and "尾声草稿" not in payload and "结局" not in payload
    assert not result.get("suggestions")
    job = Job(id="adapt", kind="story_generate", db_path=str(path), args=args)
    job.state, job.result = "succeeded", result
    jobs, cache = JobManager(tmp_path / "jobs"), read.ConnectionCache()
    try:
        with pytest.raises(read.InvalidError, match="一起写入"):
            story_generate.apply(path, job, jobs=jobs, connections=cache, selected=["book"])
        ids = story_generate.apply(path, job, jobs=jobs, connections=cache,
                                   edits={"chapter": {"body_md": "两家人相遇了。"}})
    finally:
        jobs.shutdown()
        cache.close()
    with open_db(path, readonly=True) as db:
        assert [tuple(r) for r in db.execute(
            "SELECT m.form,e.no,s.body_md FROM T3_5_manuscript m JOIN T3_1_episode e ON e.manuscript_id=m.id "
            "JOIN T3_2_scene s ON s.episode_id=e.id ORDER BY e.id"
        )] == [("script", 1, "两家世仇"), ("script", 6, "结局"), ("short_story", 1, "两家人相遇了。")]
        assert ids["applied"] == 2
    args = {"prompt": "润色当前正文", "draft": args["draft"]}
    suggestions = [dict(op="replace", paragraph=i, text=f"改写{i}", reason="润色") for i in range(1, 241)]
    llm = FakeLLM({"story.generate": [{"suggestions": suggestions}]})
    result = story_generate.analyze({"dbPath": str(path), "args": args}, llm=llm)
    assert len(result["suggestions"]) == 240


@pytest.mark.parametrize("prompt", ["不要新建稿件，只改写当前章节", "新建角色并改写小说的第一段", "将剧本改编成小说，保留当前稿件"])
def test_editing_existing_draft_does_not_create_manuscript(prompt):
    from storydb.serve import adaptation
    assert not adaptation.requested(prompt)
