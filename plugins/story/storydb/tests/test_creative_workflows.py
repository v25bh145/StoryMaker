from copy import deepcopy
import json

import pytest

from storydb.db import open_db
from storydb.db.migrate import migrate_db
from storydb.llm import FakeLLM, LLMResponse
from storydb.prompts import PromptRegistry
from storydb.extract.runner import _validate
from storydb.serve import continuity, memory, read, story_generate, story_seed
from storydb.serve.jobs import Job, JobManager
from storydb.serve.runners import run_init_story
from storydb.template.service import _normalize_instance
from tests.test_template import _instance_output


def init(tmp_path):
    path = tmp_path / "story.db"
    run_init_story({"args": {"db_path": str(path), "title": "故事"}})
    return path


def test_v24_view_migration_preserves_tables_and_records(tmp_path):
    path = init(tmp_path)
    with open_db(path) as db:
        db.execute("CREATE VIEW v_overview AS SELECT title FROM T0_1_meta")
        db.execute("CREATE TABLE author_notes(note TEXT)")
        db.execute("INSERT INTO author_notes VALUES ('作者自建记录')")
        db.execute("PRAGMA user_version=24")
    migrate_db(path)
    with open_db(path, readonly=True) as db:
        assert db.schema_version() == 25
        assert [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='view'")] == ["v_review_queue"]
        assert db.execute("SELECT note FROM author_notes").fetchone()[0] == "作者自建记录"
        assert db.execute("SELECT title FROM T0_1_meta").fetchone()[0] == "故事"


def test_template_normalizes_aliases_and_allows_long_foreshadow_sequences():
    result = _instance_output()
    result["entities"].append({"name": "飞船", "kind": "vehicle", "description": "主角乘坐的船"})
    source = result["foreshadows"][0]["subject"]
    result["foreshadow_beats"] = [
        {"foreshadow": source, "status": status, "beat": beat, "meaning": "伏笔详情"}
        for beat, status in enumerate(["start", *(["emphasized"] * 21), "payoff"], 1)
    ]
    normalized = _normalize_instance(result)
    for task in ("template.instantiate", "template.diagnose"):
        _validate(normalized, PromptRegistry().get(task).schema)
    assert normalized["entities"][-1]["kind"] == "item"
    assert [normalized["foreshadow_beats"][i]["status"] for i in (0, -1)] == ["planted", "paid"]


def test_prompt_delete_previews_cascade_and_repairs_soft_reference(tmp_path):
    path = init(tmp_path)
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (12,1,'保留'), (15,3,'删除')")
        db.execute("INSERT INTO T1_2_entity(id,name,kind) VALUES (8,'仍保留的共用角色','character')")
        db.execute("INSERT INTO T2_2_beat_entity(beat_id,entity_id) VALUES (15,8)")
        db.execute("INSERT INTO T2_5_fact(statement,reader_reveal_beat_id) VALUES ('尚未揭示',15)")
        db.execute("INSERT INTO T2_6_knowledge(fact_id,entity_id,since_beat_id) VALUES (1,8,15)")
    job = Job(id="deletion", kind="story_generate", db_path=str(path), args={"prompt": "删除第三拍和关联"})
    plan = {"operations": [{"op": "delete", "table": "T2_1_beat", "pk": {"id": 15}, "reason": "用户要求"}]}
    job.result = story_generate.analyze(job.as_dict(), llm=FakeLLM({"story.generate": [plan]}))
    job.state = "succeeded"
    [change] = job.result["changes"]
    assert change["action"] == "delete" and change["before"]["title"] == "删除"
    assert change["impacts"]["cascade"][0]["table"] == "T2_2_beat_entity"
    assert change["impacts"]["softRefs"][0]["count"] == 1
    assert change["impacts"]["dependent"][0]["count"] == 1
    with open_db(path) as db:
        assert db.execute("SELECT COUNT(*) FROM T2_1_beat").fetchone()[0] == 2
    jobs = JobManager(tmp_path / "state")
    cache = read.ConnectionCache()
    try:
        story_generate.apply(path, job, connections=cache, jobs=jobs)
    finally:
        cache.close()
        jobs.shutdown()
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT id FROM T2_1_beat").fetchone()[0] == 12
        assert db.execute("SELECT id FROM T1_2_entity").fetchone()[0] == 8
        assert db.execute("SELECT reader_reveal_beat_id FROM T2_5_fact").fetchone()[0] == -1
        assert db.execute("SELECT COUNT(*) FROM T2_6_knowledge").fetchone()[0] == 0
    assert story_generate.analyze(job.as_dict(), llm=FakeLLM({"story.generate": [{"operations": []}]}))["changes"] == []


def test_memory_only_unlocks_a_fact_after_the_reader_or_character_learns_it(tmp_path):
    path = init(tmp_path)
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T1_2_entity(id,name,kind) VALUES (3,'主角','character')")
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (40,4,'不知'), (2,5,'获知'), (7,6,'读者获知')")
        db.execute("INSERT INTO T2_5_fact(id,statement,reader_reveal_beat_id) VALUES (5,'秘密',7)")
        db.execute("INSERT INTO T2_6_knowledge(entity_id,fact_id,since_beat_id,state) VALUES (3,5,2,'knows')")
        def entries(beat_id, view):
            return {row["key"]: row for row in memory.build(db, {
                "memory": {"beatId": beat_id, "view": view, "povId": 3, "pins": ["fact:5"],
                           "edits": {"fact:5": {"statement": "给任务的临时事实"}}},
            })["entries"]}
        assert "fact:5" not in entries(40, "character")
        assert entries(2, "character")["fact:5"]["details"]["statement"] == "给任务的临时事实"
        assert "fact:5" not in entries(2, "reader")
        assert entries(7, "reader")["fact:5"]["label"] == "给任务的临时事实"
        assert db.execute("SELECT statement FROM T2_5_fact WHERE id=5").fetchone()[0] == "秘密"


def test_seed_preview_writes_only_selected_opening_and_links_cast(tmp_path):
    path = tmp_path / "new.db"
    opening = {"title": "信", "scene": "码头", "summary": "船将离港",
               "characters": [{"name": "阿宁", "description": "送信人"}],
               "beats": [{"title": "落潮", "goal": "投信", "obstacle": "船将离开", "outcome": "阿宁发现暗号"}]}
    result = {"openings": [{**opening, "summary": f"方案 {n}"} for n in range(3)]}
    job = Job(id="seed", kind="story_seed", db_path=str(path), args={"prompt": "从一封信开始", "kind": "novel"})
    job.result = story_seed.analyze(job.as_dict(), llm=FakeLLM({"story.seed": [result]}))
    job.state = "succeeded"
    assert not path.exists()
    edited = {**deepcopy(result["openings"][1]), "title": "潮声",
              "beats": [{"title": "收信", "description": "保留模型给出的拍摘要。"}]}
    jobs = JobManager(tmp_path / "state")
    try:
        story_seed.apply(str(path), job, 1, edited, jobs=jobs)
        with pytest.raises(read.StoryDBError, match="已经存在"):
            story_seed.apply(str(path), job, 1, edited, jobs=jobs)
    finally:
        jobs.shutdown()
    with open_db(path, readonly=True) as db:
        assert db.execute("SELECT title FROM T0_1_meta").fetchone()[0] == "潮声"
        assert db.execute("SELECT summary FROM T3_2_scene").fetchone()[0] == "方案 1"
        assert db.execute("SELECT COUNT(*) FROM T3_3_scene_beat").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM T2_2_beat_entity").fetchone()[0] == 1
        assert tuple(db.execute("SELECT summary,goal,obstacle,outcome FROM T2_1_beat").fetchone()) == (
            "保留模型给出的拍摘要。", None, None, None,
        )


def test_continuity_detects_bad_causal_order_and_links_model_evidence(tmp_path):
    path = init(tmp_path)
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title,story_time_order) VALUES (1,1,'原因',3), (2,2,'结果',1)")
        db.execute("INSERT INTO T2_3_beat_edge(from_beat_id,to_beat_id,kind) VALUES (1,2,'causes')")
    finding = {"kind": "early_knowledge", "beatId": 1, "evidenceBeatIds": [2], "detail": "提前知道", "suggestion": "调整"}
    result = continuity.analyze({"dbPath": str(path), "args": {}},
                                llm=FakeLLM({"continuity.review": [{"findings": [finding]}]}))
    assert result["findings"] == [finding]
    assert result["issues"][0]["issue"] == "cause_after_effect"



def test_continuity_splits_truncated_batch_and_checks_later_beats(tmp_path):
    path = init(tmp_path)
    with open_db(path) as db, db.transaction():
        db.connection.executemany("INSERT INTO T2_1_beat(ordinal,title) VALUES (?,?)", [(i, str(i)) for i in range(1, 12)])
    seen = []

    def respond(request):
        payload = json.loads(request.messages[1]["content"])
        ids = [row["ordinal"] for row in payload["待检查拍"]]
        seen.append(ids)
        return LLMResponse(text="", finish_reason="length") if len(ids) > 5 else {"findings": []}

    llm = FakeLLM({"continuity.review": [respond] * 4})
    result = continuity.analyze({"dbPath": str(path), "args": {}}, llm=llm)
    assert result["warnings"] == []
    assert seen == [list(range(1, 11)), list(range(1, 6)), list(range(6, 11)), [11]]


def test_explicit_insert_position_and_automatic_anchors(tmp_path):
    assert memory.requested_ordinals("删除第二〇拍和第十一拍") == {20, 11}
    path = init(tmp_path)
    with open_db(path) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (7,1,'起点'), (9,3,'目标'), (11,8,'末尾')")
        prompt = {"summary": "在第三拍提到的约定。"}
        assert memory.build(db, prompt)["scope"]["ordinal"] == 3
        assert memory.build(db, {**prompt, "memory": {"positionMode": "end"}})["scope"]["ordinal"] == 8
        assert memory.build(db, {**prompt, "position": {"beforeId": 7}})["scope"]["ordinal"] == 0
        assert memory.build(db, {**prompt, "position": {"afterId": 11}})["scope"]["ordinal"] == 8
    result = story_generate.analyze({"dbPath": str(path), "args": {"prompt": "删除第一拍及相关节点与关联"}})
    assert result["changes"][0]["before"]["id"] == 7
