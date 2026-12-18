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


def test_insert_chapter_after_anchor_only_shifts_its_manuscript(chapter):
    jobs = SimpleNamespace(write_guard=lambda *args, **kwargs: nullcontext())
    connections = read.ConnectionCache()

    def create(**body):
        return writing.save(chapter, {"action": "create", **body}, jobs=jobs, connections=connections)

    last = create(book=1, chapter="原第二章")
    other = create(title="另一稿件", chapter="另一稿件第一章")
    with pytest.raises(records.StaleError):
        create(book=1, after=other["episode"], chapter="错误位置")
    middle = create(book=1, after=1, chapter="新第二章")
    with open_db(chapter) as db:
        rows = [(e["id"], e["manuscript_id"], e["no"]) for e in writing.library(db)["episodes"]]
    assert rows == [
        (1, 1, 1),
        (middle["episode"], 1, 2),
        (last["episode"], 1, 3),
        (other["episode"], other["book"], 1),
    ]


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


@pytest.mark.parametrize("kind,stage", [("build_text", "R1 parse"), ("build_video", "分析画面内容")])
def test_import_progress_is_monotone_until_finalization(kind, stage):
    from storydb.serve.jobs import _progress

    progress = {}
    values = []
    for name, done in [(stage, 0), (stage, 1), (stage, 2), ("R2b merge entities", 1),
                       ("叙事结构判定", 2), (stage, 1), ("保存故事库", 2)]:
        progress = _progress(kind, dict(stage=name, done=done, total=2), progress)
        values.append(progress["percent"])
    assert values == sorted(values)
    assert values[0] < values[1] < values[2] < values[-1] < 100


@pytest.mark.parametrize("split", [True, False])
def test_compact_import_keeps_body_and_validates_both_judgments(tmp_path, split):
    import json
    from storydb.api import build_text_story
    from storydb.llm.fake import FakeLLM
    from storydb.serve.runners import _build_options

    source = tmp_path / "海雾.txt"
    source.write_text("程青登上了渡船。\n\n天已经黑了，码头被海雾淹没。", encoding="utf-8")

    def parse(request):
        payload = json.loads(request.messages[1]["content"])
        assert "程青" in payload["sentences"]
        return {"entities": [["e1", "character", "程青", 5, "渡船乘客"]],
                "beats": [["b1", payload["sentence_start"], payload["sentence_end"], "登船", "程青登船", "外 码头 夜"]],
                "beat_entities": [["b1", "e1", "actor"]]}

    facts = dict(facts=[], knowledge=[], world_rules=[])
    causality = dict(beat_edges=[], state_changes=[])
    model = FakeLLM({
        "extract.parse": [parse],
        "judge.foreshadow": [dict(foreshadows=[], foreshadow_events=[])],
        "judge.facts": [facts, facts] if split else [{**facts, **causality}],
        "judge.causality": [causality],
        "judge.timeline": [dict(timelines=[], beats=[], plotlines=[], beat_plotlines=[])],
        "judge.chapters": [dict(manuscripts=[dict(volume_index=0, title="海雾", form="novel",
                                                  premise="登船", theme_line="离开")], chapters=[])],
    })
    result = build_text_story(source, tmp_path / "story.db", llm=model, options=_build_options({}))
    assert len(model.requests_for("judge.causality")) == int(split)
    assert not model.requests_for("judge.scenes")
    assert not model.requests_for("judge.cast")
    with open_db(result.db_path, readonly=True) as db:
        assert writing.library(db)["scenes"][0]["body_md"].strip() == source.read_text().strip()
        assert db.execute("SELECT count(*) FROM T2_2_beat_entity").fetchone()[0] == 1


def test_video_text_once_across_cuts(tmp_path):
    from storydb.video import pipeline
    from storydb.video.models import BeatSpan, Cue, SceneSpan, Shot, ShotEvidence
    from storydb.types import VideoBuildOptions

    path = tmp_path / "video.db"
    scenes = [SceneSpan(0, 0, 1, summary="场景")]
    beats = [BeatSpan(0, 0, 0, title="登船", summary="拍摘要")]
    shots = [Shot(0, 0, 1000), Shot(1, 1000, 2000)]
    evidence = {0: ShotEvidence(description="登船"), 1: ShotEvidence(description="离港")}
    options = VideoBuildOptions(compact_import=True)
    prototype, source, _ = pipeline._fallback_prototype({}, beats, scenes, "海雾", options)
    pipeline._write_stage(path, tmp_path / "海雾.mp4", shots, evidence, scenes, beats, prototype, source, options,
                          cues=[Cue(500, 1500, "出发", speaker="甲"), Cue(1550, 1800, "好")])
    with open_db(path, readonly=True) as db:
        library = writing.library(db)
        assert [r["body_md"] for r in library["shots"]] == ["登船\n\n甲：出发", "离港\n\n好"]
        assert library["scenes"][0]["body_md"] == ""
        assert db.execute("SELECT word_count FROM T3_5_manuscript").fetchone()[0] == 9


def test_organize_sends_delta_once_and_validates_sparse_output(chapter):
    from storydb.llm.fake import FakeLLM
    from storydb.serve.story_generate import analyze

    md = "新内容" * 333
    blocks = [{"paragraph": i, "owner": "scene:1", "md": md if i == 1 else f"其他段落{i}"} for i in range(1, 201)]
    args = {"prompt": "整理正文", "writing": {"episode": 1, "purpose": "organize", "blocks": blocks,
            "delta": {"changed": [{"after": {"paragraph": 1, "md": md}}], "removed": []}}}
    llm = FakeLLM({"story.generate": [{"operations": [["update", "T3_2_scene", {"id": 1},
                                                      {"slugline": "新场景"}, "场景改变"]]}]})
    result = analyze({"dbPath": chapter, "args": args}, llm=llm)
    sent = llm.calls[0].messages[1]["content"]
    assert len(llm.calls) == 1 and sent.count(md) == 1 and "其他段落200" in sent
    assert result["changes"][0]["action"] == "update"
    with open_db(chapter, readonly=True) as db:
        assert writing.library(db)["scenes"][0]["slugline"] != "新场景"


def test_organize_keeps_whole_chapter_and_repairs_only_identifiable_links(chapter):
    import json
    from storydb.llm.fake import FakeLLM
    from storydb.serve.story_generate import analyze

    with open_db(chapter) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (1,1,'登船'),(2,2,'靠岸')")
        db.execute("INSERT INTO T3_3_scene_beat(scene_id,beat_id) VALUES (1,1),(2,2)")
        db.execute("INSERT INTO T2_3_beat_edge(from_beat_id,to_beat_id,kind,description) VALUES (1,2,'causes','原依据')")
    before = "甲" * 4000 + "原内容" + "乙" * 3000
    after = before.replace("原内容", "新内容")
    tail = "末段" * 350
    writing = {"episode": 1, "purpose": "organize",
               "blocks": [{"paragraph": 1, "owner": "scene:1", "md": after},
                          {"paragraph": 2, "owner": "shot:1", "md": tail}],
               "delta": {"changed": [{"before": {"paragraph": 1, "md": before},
                                      "after": {"paragraph": 1, "md": after}}]}}
    llm = FakeLLM({"story.generate": [{"operations": [
        ["insert", "T2_8_foreshadow_beat", None, {"foreshadow_id": None, "beat_id": 1, "status": "paid"}, "回收"],
        ["insert", "T2_9_relation_beat", None, {"relation_id": None, "beat_id": 1}, "关系"],
        ["insert", "T2_11_beat_plotline", None, {"plotline_id": None, "beat_id": 1}, "主线"],
        ["insert", "T2_3_beat_edge", None,
         {"from_beat_id": 1, "to_beat_id": 2, "kind": "causes", "description": "新依据"}, "因果"],
    ]}]})
    result = analyze({"dbPath": chapter, "args": {"prompt": "整理", "writing": writing}}, llm=llm)
    assert len(llm.calls) == 1
    payload = json.loads(llm.calls[0].messages[1]["content"])
    assert len(payload["现有记录"]["T3_3_scene_beat"]) == 2
    sent = payload["章节增量及引用"]
    assert sent["delta"]["changed"][0]["before"]["md"] == before
    assert sent["blocks"] == writing["blocks"] and sent["blocks"][1]["md"] == tail
    assert result["reply"].count("已略过") == 3
    assert len(result["changes"]) == 1 and result["changes"][0]["action"] == "update"
    assert result["plan"]["operations"][0]["values"] == {"description": "新依据"}
    with open_db(chapter, readonly=True) as db:
        assert db.execute("SELECT description FROM T2_3_beat_edge").fetchone()[0] == "原依据"


def test_organize_forward_entity_name_and_protected_text(chapter):
    from storydb.llm.fake import FakeLLM
    from storydb.serve import story_generate

    commit(chapter)
    args = {"prompt": "整理", "writing": {"purpose": "organize", "episode": 1,
            "blocks": [{"paragraph": 1, "owner": "scene:1", "md": "金属片"}],
            "delta": {"changed": [{"after": {"paragraph": 1, "md": "金属片"}}], "removed": []}}}
    link = {"beat_id": {"ref": "b1"}, "entity_id": {"ref": "金属片"}}
    scene = {"beat_id": {"ref": "b1"}, "scene_id": 1}
    llm = FakeLLM({"story.generate": [{"operations": [
        ["insert", "T2_2_beat_entity", None, link, "发现"],
        ["insert", "T1_2_entity", None, {"name": "金属片", "kind": "item"}, "物品", "item_1"],
        ["insert", "T2_1_beat", None, {"title": "发现", "summary": "发现物品"}, "情节", "b1"],
        ["insert", "T3_3_scene_beat", None, scene, "关联"],
        ["insert", "T3_3_scene_beat", None, scene, "重复关联"],
        ["update", "T3_2_scene", {"id": 1}, {"body_md": "覆盖", "word_count": 333, "slugline": "舱内"}, "地点"],
        ["update", "T3_4_shot", {"id": 1}, {"body_md": "覆盖"}, "原文"],
        ["update", "T3_1_episode", {"id": 1}, {"word_count": 42}, "字数"],
    ]}]})
    result = story_generate.analyze({"dbPath": chapter, "args": args}, llm=llm)
    assert len(llm.calls) == 1 and len(result["changes"]) == 5
    assert "编辑器" in result["reply"]
    with open_db(chapter) as db:
        assert db.execute("SELECT count(*) FROM T1_2_entity").fetchone()[0] == 0
        story_generate._execute(db, result["plan"], episode=1)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert tuple(db.execute("SELECT body_md,slugline FROM T3_2_scene WHERE id=1").fetchone()) == ("甲", "舱内")
        assert db.execute("SELECT body_md FROM T3_4_shot WHERE id=1").fetchone()[0] == "乙"
        assert db.execute("SELECT name FROM T1_2_entity JOIN T2_2_beat_entity ON id=entity_id").fetchone()[0] == "金属片"


def test_organize_existing_entity_and_ambiguous_name():
    from storydb.serve.organize import ENTITY, expand

    item = {"name": "金属片", "kind": "item"}
    catalog = {ENTITY: [{"id": 12, **item}]}
    link = ["insert", "T2_2_beat_entity", None, {"beat_id": 5, "entity_id": "@金属片"}, "关联"]
    result = expand({"operations": [link]}, catalog)
    assert result["operations"][0]["values"]["entity_id"] == 12
    assert expand(result, catalog) == result
    catalog[ENTITY].append({"id": 13, "name": "金属片", "kind": "character"})
    result = expand({"operations": [link]}, catalog)
    assert not result["operations"] and "复核" in result["reply"]
    result = expand({"operations": [link, ["insert", ENTITY, None, item, "物品", "金属片"]]}, catalog)
    assert len(result["operations"]) == 1 and result["operations"][0]["values"]["entity_id"] == 12


def test_prose_uses_snapshot_for_original(chapter):
    from storydb.llm.fake import FakeLLM
    from storydb.serve.story_generate import analyze

    paragraph = {"paragraph": 1, "md": "一枚金属片。"}
    args = {"prompt": "润色", "writing": {"purpose": "assist", "episode": 1, "current": [paragraph],
            "delta": {"changed": [{"after": paragraph}]}}}
    llm = FakeLLM({"story.prose": [{"type": "edit", "reply": "", "suggestions": [
        {"paragraph": 1, "op": "replace", "text": "金属片闪着光。", "reason": "补细节"}]}]})
    result = analyze({"dbPath": chapter, "args": args}, llm=llm)
    assert result["suggestions"][0]["original"] == paragraph["md"]
    assert llm.calls[0].messages[1]["content"].count(paragraph["md"]) == 1


def test_compact_rows_preserve_alignment_and_cast():
    from storydb.extract.compact import expand_parse, expand_judgment
    from storydb.video.semantics import _expand_shot_rows

    parsed = expand_parse({"entities": [["e1", "character", "甲", "4", "乘客", "主角", "{}", '["阿甲"]']],
                           "beats": [["b1", 1, 4, "发现", "摘要", "内 舱 夜", "e1", "当夜", "找人", "雾",
                                      "上船", -2, 4, "行动", "迟疑", "坚定", ["e1"]]]}, text=True)
    assert parsed["entities"][0]["aliases"] == ["阿甲"]
    assert parsed["beats"][0]["pov"] == "e1" and parsed["beats"][0]["emotion"] == -2
    assert parsed["beat_entities"] == [{"beat": "b1", "entity": "e1", "role": "actor"}]
    knowledge = expand_judgment({"knowledge": [["k1", "f1", "e1", "knows", "b1", "e2"]]})["knowledge"]
    assert knowledge[0]["since_beat"] == "b1" and knowledge[0]["fact"] == "f1"
    shot = _expand_shot_rows({"shots": [["7", "人推门", "近景平定", "客厅|内|夜|昏暗", ["女子|红衣|焦急"]]]})["shots"][0]
    assert shot["id"] == 7 and shot["location"]["name"] == "客厅" and shot["characters"][0]["name"] == "女子"


def test_organize_sparse_ref_variants_and_scene_number():
    from storydb.serve.organize import expand

    ops = [
        ["insert", "T1_2_entity", None, {"kind": "item", "name": "金属片"}, "物证"], {"ref": "e1"},
        ["insert", "T2_1_beat", None, {"title": "发现", "summary": "发现物证"}, "拍", {"ref": "b1"}],
        ["insert", "T2_2_beat_entity", None, {"entity_id": "@e1", "beat_id": "@b1"},
         {"entity_id": 12, "beat_id": "@b1"}, "关联"],
        ["insert", "T2_5_fact", None, {"statement": "物证上有刻字"}, "刻字"],
        ["insert", "T2_6_knowledge", None, {"fact_id": "@f1"}, "得知"],
        ["insert", "T3_2_scene", None, {"episode_id": 1, "ordinal": 1}, "切换"],
    ]
    targets = {("T2_6_knowledge", "fact_id"): "T2_5_fact"}
    rows = expand({"operations": ops}, targets=targets, next_scene=3)["operations"]
    assert [r.get("ref") for r in rows] == ["e1", "b1", None, None, "f1", None, None]
    assert rows[5]["values"]["fact_id"] == {"ref": "f1"}
    assert rows[-1]["values"]["ordinal"] == 3
    rows = expand({"operations": [*ops, ops[4]]}, targets=targets)["operations"]
    assert "ref" not in rows[4] and rows[5]["values"]["fact_id"] == "@f1"


def test_diagnosis_sparse_edits_preserve_original_and_reject_invalid_row():
    from storydb.template.service import _merge_diagnosis

    original = {"beats": [{"ordinal": 1, "title": "发现"}, {"ordinal": 2, "title": "发现"}]}
    result = _merge_diagnosis(original, {"edits": [["beats", 1, {"title": "进门"}]]})
    assert result["beats"][0]["title"] == "进门"
    assert original["beats"][0]["title"] == "发现" and result["beats"][1] == original["beats"][1]
    with pytest.raises(ValueError):
        _merge_diagnosis(original, {"edits": [["beats", 0, {"title": "进门"}]]})


def test_parallel_render_keeps_database_writes_ordered_and_checks_actual_seam(tmp_path, monkeypatch):
    import threading
    from storydb.render import service
    from storydb.render.context import EpisodeRow, ManuscriptRow, SceneRow
    from storydb.types import RenderOptions, Usage

    episodes = tuple(EpisodeRow(i, i, f"第{i}章", None, None, "悬念",
                                scenes=(SceneRow(i, 1, None, None, None, f"场{i}", None, None),))
                     for i in (1, 2))
    book = ManuscriptRow(1, "稿件", None, "novel", episodes)
    owner = threading.get_ident()
    both = threading.Barrier(2, timeout=5)
    written, seams = [], []

    def context(db, manuscript, episode, **kwargs):
        assert threading.get_ident() == owner
        return kwargs

    def generate(runner, payload, episode, **kwargs):
        both.wait()
        if episode.no == 2:
            assert payload["上章收尾计划"]["末场"] == ["场1"]
        return {"scenes": [{"scene_id": episode.no, "text": f"原文{episode.no}"}], "episode_summary": "概要"}

    def save(db, episode, texts):
        assert threading.get_ident() == owner
        written.append(episode.no)

    def check(runner, episode, texts, tail):
        seams.append((episode.no, tail.strip()))

    monkeypatch.setattr(service, "build_episode_payload", context)
    monkeypatch.setattr(service, "_ask_episode", generate)
    monkeypatch.setattr(service, "_update_words", save)
    monkeypatch.setattr(service, "_check_seam", check)
    result = service._render_manuscript(None, book, out_dir=tmp_path, prompt="渲染",
        runner=SimpleNamespace(prompt_versions={}, llm=None, usage=Usage()),
        options=RenderOptions(max_workers=2, include_heading=False, fail_fast=True), story_bible="", progress=(0, 2))
    assert written == [1, 2] and seams == [(2, "原文1")]
    assert result.status == "ok" and len(result.episodes) == 2


def test_organize_large_response_keeps_every_reviewable_change(chapter):
    from storydb.llm.fake import FakeLLM
    from storydb.serve.story_generate import analyze

    rows = [["insert", "T1_2_entity", None, {"name": f"物品{i}", "kind": "item"}, "出现"] for i in range(113)]
    rows += [["update", "T2_8_foreshadow_beat", {"foreshadow_id": 1, "status": "paid", "beat_id": 2},
              {"description": "错拍"}, "未匹配的伏笔"],
             ["update", "T1_10_theme", {"id": 900}, {"statement": "臆造"}, "不存在的主题"]]
    args = {"prompt": "整理", "writing": {"episode": 1, "purpose": "organize", "blocks": []}}
    llm = FakeLLM({"story.generate": [{"operations": rows}]})
    result = analyze({"dbPath": chapter, "args": args}, llm=llm)
    assert len(llm.calls) == 1 and len(result["changes"]) == 113
    assert result["reply"].count("已略过") == 2
    with open_db(chapter) as db, db.transaction():
        assert not db.execute("SELECT * FROM T1_2_entity").fetchall()
        writing.story_generate._execute(db, result["plan"], episode=1)
        assert db.execute("SELECT count(*) FROM T1_2_entity").fetchone()[0] == 113


def test_organize_splits_truncation_and_merges_refs_before_commit(chapter):
    import json
    from storydb.llm import FakeLLM, LLMResponse
    from storydb.serve.story_generate import analyze

    blocks = [{"paragraph": i, "md": f"正文{i}", "owner": "scene:1"} for i in range(1, 4)]
    args = {"prompt": "整理", "writing": {"episode": 1, "purpose": "organize", "blocks": blocks,
            "removedOwners": ["shot:1"], "delta": {"changed": [{"after": b} for b in blocks],
            "removed": [{"paragraph": 4, "md": "已删段落"}]}}}
    truncated = LLMResponse(text='{"operations":[["insert","T1_2_entity",null,{"name":"截断', finish_reason="length")

    def batch(n):
        return {"operations": [
            ["insert", "T1_2_entity", None, {"name": "主角", "kind": "character"}, "主角", "e"],
            ["insert", "T2_1_beat", None, {"title": f"情节{n}"}, "情节", "b"],
            ["insert", "T2_2_beat_entity", None, {"beat_id": "@b", "entity_id": "主角", "role": "actor"}, "出场"],
            ["insert", "T2_2_beat_entity", None, {"beat_id": "@b", "entity_id": "主角", "role": "actor"}, "重复出场"],
            ["insert", "T3_2_scene", None, {"episode_id": 1, "ordinal": 2+n, "slugline": f"新场{n}"}, "转场", "s"],
            ["insert", "T3_3_scene_beat", None, {"beat_id": "@b", "scene_id": "@s"}, "场拍"],
            ["update", "T3_2_scene", {"id": 1}, {"slugline": "起点"}, "开场"],
        ], "placement": [{"paragraph": n, "owner": "@s"}]}

    llm = FakeLLM({"story.generate": [truncated, truncated, batch(1), batch(2), batch(3)]})
    result = analyze({"dbPath": chapter, "args": args}, llm=llm)
    sends = [json.loads(call.messages[1]["content"]) for call in llm.calls]
    assert all(len(call.messages) == 2 for call in llm.calls)
    assert [s["本批范围"]["改动序号"] for s in sends[1:]] == [[1, 2], [1, 1], [2, 2], [3, 4]]
    for s in sends:
        assert s["章节增量及引用"]["blocks"] == blocks
        assert s["本次故事记忆"] == sends[0]["本次故事记忆"]
    assert sends[2]["章节增量及引用"]["removedOwners"] == []
    assert sends[4]["章节增量及引用"]["removedOwners"] == ["shot:1"]
    assert len(result["changes"]) == 14
    assert len(set(c["key"] for c in result["changes"])) == 14
    job = SimpleNamespace(kind="story_generate", state="succeeded", args=args, result=result)
    jobs = SimpleNamespace(write_guard=lambda *args, **kwargs: nullcontext(), maybe_get=lambda _: job)
    body = dict(action="commit", confirm=True, episode=1, revision=result["revision"], jobId="preview",
                selected=[c["key"] for c in result["changes"]], blocks=blocks, notes=[])
    writing.save(chapter, body, jobs=jobs, connections=read.ConnectionCache())
    with open_db(chapter, readonly=True) as db:
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("SELECT count(*) FROM T1_2_entity").fetchone()[0] == 1
        rows = db.execute("""SELECT s.body_md,b.title FROM T3_2_scene s JOIN T3_3_scene_beat sb ON s.id=sb.scene_id
                           JOIN T2_1_beat b ON b.id=sb.beat_id ORDER BY s.ordinal""")
        assert [tuple(r) for r in rows] == [(f"正文{i}", f"情节{i}") for i in range(1, 4)]


def test_organize_single_change_continues_and_never_saves_partial_output(chapter):
    from storydb.llm import FakeLLM, LLMResponse
    from storydb.serve.story_generate import analyze
    from storydb.errors import LLMRequestError

    change = {"after": {"paragraph": 1, "md": "开场"}}
    args = {"prompt": "整理", "writing": {"purpose": "organize", "episode": 1, "delta": {"changed": [change]}}}
    prefix = LLMResponse(text='{"operations":[["update","T3_2_scene",{"id":1},{"slugline":"新', finish_reason="length")
    llm = FakeLLM({"story.generate": [prefix, '场"},"转场"]]}']})
    result = analyze({"dbPath": chapter, "args": args}, llm=llm)
    assert len(llm.calls) == 2 and result["changes"][0]["after"]["slugline"] == "新场"
    args["writing"]["delta"]["removed"] = [{"paragraph": 2, "md": "删除"}]
    llm = FakeLLM({"story.generate": [prefix, result["plan"], LLMRequestError("断线")]})
    with pytest.raises(LLMRequestError, match="断线"):
        analyze({"dbPath": chapter, "args": args}, llm=llm)
    with open_db(chapter, readonly=True) as db:
        assert db.execute("SELECT slugline FROM T3_2_scene WHERE id=1").fetchone()[0] != "新场"


def test_organize_batch_variants_preserve_independent_changes_and_commit_choice(chapter):
    import json
    from storydb.llm import FakeLLM, LLMResponse
    from storydb.serve.story_generate import analyze

    with open_db(chapter) as db, db.transaction():
        db.execute("INSERT INTO T2_1_beat(id,ordinal,title,summary,outcome) VALUES (105,1,'相见','误会','离别')")
        db.execute("INSERT INTO T2_5_fact(id,statement) VALUES (102,'尚未醒来')")
    blocks = [{"paragraph": n, "md": f"第{n}段", "owner": "scene:1"} for n in (1, 2)]
    args = {"prompt": "整理", "memory": {"pins": ["beat:105", "fact:102", "scene:1"]},
            "writing": {"episode": 1, "purpose": "organize", "blocks": blocks,
                        "delta": {"changed": [{"after": b} for b in blocks]}}}
    first = {"operations": [
        ["update", "T2_1_beat", {"id": 105}, {"summary": "相认", "outcome": "离别"}, "见面"],
        ["update", "T2_5_fact", {"id": 102}, {"statement": "已经醒来", "description": "安好"}, "苏醒"],
    ]}
    second = {"operations": [
        {"operation": "update", "table": "T2_1_beat", "pk": {"id": 105},
         "fields": {"summary": "重逢", "outcome": "团聚", "emotion": 1}, "basis": "团聚"},
        ["update", "T2_5_fact", {"id": 102}, {"statement": "平安苏醒", "reveal_ordinal": 1}, "苏醒"],
        ["update", "T2_1_beat", {"id": 105}, {"summary": "重逢", "outcome": "离别"}, "重复"],
    ]}
    llm = FakeLLM({"story.generate": [LLMResponse(text='{"operations":[', finish_reason="length"), first, second]})
    result = analyze({"dbPath": chapter, "args": args}, llm=llm)
    assert len(llm.calls) == 3
    earlier = json.loads(llm.calls[-1].messages[1]["content"])["本批范围"]["此前已处理"]
    assert earlier[0] == ["T2_1_beat", {"id": 105}, {"summary": "相认"}]
    beat, fact = result["changes"]
    assert beat["after"] == {"summary": "相认", "outcome": "团聚", "emotion": 1}
    assert beat["alternatives"] == {"summary": ["相认", "重逢"]}
    assert fact["alternatives"] == {"statement": ["已经醒来", "平安苏醒"]}
    job = SimpleNamespace(kind="story_generate", state="succeeded", args=args, result=result)
    jobs = SimpleNamespace(write_guard=lambda *args, **kwargs: nullcontext(), maybe_get=lambda _: job)
    body = dict(action="commit", confirm=True, episode=1, revision=result["revision"], jobId="preview",
                selected=[beat["key"], fact["key"]], blocks=blocks, notes=[])
    for bad in ({"summary": -1}, {"summary": 2}, {"summary": True}, {"title": 0}, {"summary": "未审阅"}):
        with pytest.raises(read.InvalidError, match="字段版本"):
            writing.save(chapter, {**body, "variants": {beat["key"]: bad}}, jobs=jobs, connections=read.ConnectionCache())
    body["variants"] = {beat["key"]: {"summary": 1}}
    writing.save(chapter, body, jobs=jobs, connections=read.ConnectionCache())
    with open_db(chapter, readonly=True) as db:
        assert tuple(db.execute("SELECT summary,outcome,emotion FROM T2_1_beat WHERE id=105").fetchone()) == ("重逢", "团聚", 1)
        assert tuple(db.execute("SELECT statement,description FROM T2_5_fact WHERE id=102").fetchone()) == ("已经醒来", "安好")


@pytest.mark.parametrize("delete_first", [True, False])
def test_organize_disputed_deletion_never_replaces_update(chapter, delete_first):
    from storydb.llm import FakeLLM, LLMResponse
    from storydb.serve.story_generate import analyze

    blocks = [{"paragraph": n, "md": f"段落{n}", "owner": "scene:1"} for n in (1, 2)]
    args = {"prompt": "整理", "writing": {"episode": 1, "purpose": "organize", "blocks": blocks,
            "delta": {"changed": [{"after": b} for b in blocks]}}}
    delete = {"operations": [{"op": "delete", "table": "T3_2_scene", "pk": {"id": 1},
                              "values": None, "reason": "转换地点"}]}
    update = {"operations": [["update", "T3_2_scene", {"id": 1}, {"slugline": "车站"}]]}
    batches = [delete, update] if delete_first else [update, delete]
    llm = FakeLLM({"story.generate": [LLMResponse(text='{"operations":[', finish_reason="length"), *batches]})
    result = analyze({"dbPath": chapter, "args": args}, llm=llm)
    change, = result["changes"]
    assert change["action"] == "update" and change["after"] == {"slugline": "车站"}
    assert change["deleteReason"] == "转换地点" and "未说明修改依据" in change["reason"]
    assert len(result["plan"]["operations"]) == 1
