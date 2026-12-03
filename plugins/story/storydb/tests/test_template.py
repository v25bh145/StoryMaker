"""模板抽象与实例化的离线垂直切片。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from storydb import (
    FakeLLM,
    TemplateOptions,
    abstract_template,
    build_story,
    instantiate_template,
)
from storydb.db import open_db
from storydb.errors import TemplateLeakageError, TemplateValidationError
from storydb.template.convert import prototype_from_output
from storydb.template.validate import load_lexicon, validate_instance
from tests.test_build import SOURCE, responses


def _source_with_place() -> dict:
    """在源库里加一个地点实体，用来验证「地点名只记警告」。"""
    data = responses()
    structure = data["extract.parse"][0]
    structure["entities"].append(
        {
            "key": "e3",
            "kind": "location",
            "name": "房间",
            "description": "室内空间",
            "importance": 2,
        }
    )
    return data


def _source_with_generic_name() -> dict:
    """源库把亲属称呼直接当人物名，模板用它做功能位名不该算泄漏。"""
    data = responses()
    structure = data["extract.parse"][0]
    structure["entities"].append(
        {
            "key": "e4",
            "kind": "character",
            "name": "姐姐",
            "description": "亲属",
            "importance": 2,
        }
    )
    return data


def _source_with_item() -> dict:
    """在源库里加一个具体物件，用来验证「拍里出现具体事物名」是硬失败。"""
    data = responses()
    structure = data["extract.parse"][0]
    structure["entities"].append(
        {
            "key": "e5",
            "kind": "item",
            "name": "志愿调查表",
            "description": "升学前填写的表格",
            "importance": 2,
        }
    )
    return data


def _template_output() -> dict:
    beats = []
    for ordinal in range(1, 11):
        beats.append(
            {
                "ordinal": ordinal,
                "title": f"关键节拍{ordinal}",
                "summary": f"功能位在压力下推进第{ordinal}步。",
                "function_tag": "推进",
                "goal": "夺回被剥夺的资源",
                "obstacle": "权力机构的阻拦",
                "outcome": "取得阶段性进展",
                "value_from": "匮乏",
                "value_to": "暂得",
                "emotion": 0,
                "tension": 5,
                "story_time_text": f"阶段{ordinal}",
                "story_time_order": ordinal,
                "characters": [{"key": "c1", "role": "actor"}],
                "plotlines": ["p1"],
            }
        )
    return {
        "meta": {
            "title": "被剥夺者夺回资源",
            "kind": "template",
            "language": "zh",
            "logline": "一个被剥夺者联合盟友，向掌权者讨回生存资源。",
            "premise": "资源被垄断，主角必须穿越对立空间。",
            "synopsis": "主角在盟友帮助下逐步接近权力中心。",
            "theme_line": "尊严来自夺回选择权",
        },
        "characters": [
            {
                "key": "c1",
                "name": "主角A",
                "role": "protagonist",
                "description": "被剥夺者，执拗",
                "importance": 5,
                "want": "夺回资源",
                "need": "学会信任",
            },
            {
                "key": "c2",
                "name": "对手B",
                "role": "antagonist",
                "description": "资源垄断者",
                "importance": 5,
                "want": "维持秩序",
                "need": "承认恐惧",
            },
            {
                "key": "c3",
                "name": "盟友C",
                "role": "ally",
                "description": "掌握通道的人",
                "importance": 4,
            },
        ],
        "entities": [
            {
                "key": "l1",
                "kind": "location",
                "name": "主舞台",
                "description": "资源被集中展示的空间",
                "importance": 4,
            },
            {
                "key": "i1",
                "kind": "item",
                "name": "关键道具",
                "description": "进入权力中心的凭证",
                "importance": 3,
            },
            {
                "key": "s1",
                "kind": "concept",
                "name": "象征物",
                "description": "被反复看见的旧物",
                "importance": 2,
            },
        ],
        "relations": [
            {"from": "c1", "to": "c3", "kind": "同盟", "strength": 4, "label": "并肩者"},
            {"from": "c1", "to": "c2", "kind": "对抗", "strength": 5, "label": "压迫者"},
        ],
        "plotlines": [
            {"key": "p1", "name": "主角的冲突", "kind": "main", "premise": "从匮乏到夺回"},
            {"key": "p2", "name": "主角的成长", "kind": "growth"},
        ],
        "beats": beats,
        "edges": [
            {"from": 1, "to": 2, "kind": "causes", "note": "第一次尝试"},
            {"from": 2, "to": 3, "kind": "enables", "note": "获得线索"},
            {"from": 9, "to": 10, "kind": "causes", "note": "最终对决"},
        ],
        "foreshadows": [
            {
                "subject": "隐喻",
                "kind": "hidden_identity",
                "importance": 2,
                "plant_beat": 2,
                "payoff_beat": 9,
                "note": "身份揭示改变力量对比",
            },
            {
                "subject": "旧伤",
                "kind": "unfinished_business",
                "importance": 4,
                "plant_beat": 3,
                "payoff_beat": 8,
                "note": "旧事重提",
            },
        ],
        "world_rules": [
            {"kind": "social", "name": "资源配额", "statement": "资源按身份分配。"}
        ],
        "themes": [
            {"name": "尊严", "statement": "夺回选择权。"},
            {"name": "距离", "statement": "关系会被时间拉开。"},
            {"name": "记忆", "statement": "记忆改写当下。"},
        ],
    }


def _instance_output() -> dict:
    beats = []
    for ordinal in range(1, 7):
        beats.append(
            {
                "ordinal": ordinal,
                "title": f"码头事件{ordinal}",
                "summary": f"沈砚在临江码头推进第{ordinal}步。",
                "function_tag": "推进",
                "goal": "拿回被扣的货",
                "obstacle": "裴照的封锁",
                "outcome": "接近账本",
                "value_from": "被压制",
                "value_to": "获得主动",
                "emotion": ordinal % 5 - 2,
                "tension": 3 + ordinal,
                "story_time_text": f"第{ordinal}天",
                "story_time_order": ordinal,
                "characters": [{"key": "c1", "role": "actor"}],
                "plotlines": ["p1"],
            }
        )
    data = {
        "meta": {
            "title": "临江账本",
            "kind": "short_story",
            "language": "zh",
            "logline": "码头搬运工沈砚追查被扣的货，发现账本背后的身份秘密。",
            "premise": "临江码头由裴照控制，沈砚只能从内部下手。",
            "synopsis": "沈砚联合阿沅，在六次交锋后拿到账本。",
            "theme_line": "真相需要代价",
        },
        "characters": [
            {
                "key": "c1",
                "name": "沈砚",
                "role": "protagonist",
                "description": "码头搬运工",
                "importance": 5,
                "want": "拿回货",
                "need": "面对自己的出身",
            },
            {
                "key": "c2",
                "name": "裴照",
                "role": "antagonist",
                "description": "码头管事",
                "importance": 5,
            },
            {
                "key": "c3",
                "name": "阿沅",
                "role": "ally",
                "description": "账房学徒",
                "importance": 4,
            },
        ],
        "entities": [
            {
                "key": "l1",
                "kind": "location",
                "name": "临江码头",
                "description": "货栈与吊机",
                "importance": 4,
            },
            {
                "key": "i1",
                "kind": "item",
                "name": "铜钥匙",
                "description": "打开账房的钥匙",
                "importance": 3,
            },
        ],
        "relations": [
            {"from": "c1", "to": "c3", "kind": "同盟", "strength": 4},
            {"from": "c1", "to": "c2", "kind": "对抗", "strength": 5},
        ],
        "plotlines": [{"key": "p1", "name": "追货", "kind": "main", "premise": "从失货到夺回"}, {"key": "p2", "name": "沈砚的出身", "kind": "growth", "premise": "从隐瞒到确认"}],
        "beats": beats,
        "edges": [
            {"from": 1, "to": 2, "kind": "causes", "note": "第一次试探"},
            {"from": 5, "to": 6, "kind": "causes", "note": "最终对峙"},
        ],
        "foreshadows": [
            {
                "subject": "沈砚的出身",
                "kind": "hidden_identity",
                "importance": 2,
                "plant_beat": 2,
                "payoff_beat": "5",
                "note": "身世揭开",
            }
        ],
        "world_rules": [
            {"kind": "social", "name": "码头规矩", "statement": "无凭证不得入账房。"}
        ],
        "themes": [{"name": "代价", "statement": "真相需要付出代价。"}],
    }
    return _rich_instance(data)


def _rich_instance(data: dict) -> dict:
    """给实例测试夹具补齐 v2 schema 要求的丰富字段，保持 6 拍不变。"""
    data["timelines"] = [
        {"key": "t1", "name": "码头失货", "kind": "main", "description": "前三天", "anchor_note": "以码头潮汐和账房开门为锚"},
        {"key": "t2", "name": "追账", "kind": "main", "description": "后三天", "anchor_note": "以账本页数和钥匙转手为锚"},
    ]
    for character in data["characters"]:
        character.setdefault("occupation", "码头工人" if character["key"] == "c1" else "码头管事" if character["key"] == "c2" else "账房学徒")
        character.setdefault("identity", f"{character['name']}，{character['occupation']}")
        character.setdefault("true_identity", "与公开身份一致")
        character.setdefault("appearance", f"{character['name']}常穿深色短打。")
        character.setdefault("voice", "说话不快，句子常停在半句。")
        character.setdefault("verbal_tics", "说话前先看手边的东西。")
        character.setdefault("backstory", f"{character['name']}在码头待了多年。")
        character.setdefault("want", "拿回被扣的货")
        character.setdefault("need", "面对自己的出身")
        character.setdefault("wound", "过去丢过一批货")
        character.setdefault("lie", "只要账本还在，事情就能查清")
        character.setdefault("arc_start", "相信规矩能解决问题")
        character.setdefault("arc_end", "接受规矩也会压人")
    data["entities"].extend([
        {"key": "f1", "kind": "faction", "name": "码头工会", "description": "地方势力", "importance": 3, "profile": {"goal": "维持码头秩序", "resources": "人手和人情", "ideology": "先顾自己人", "rules_text": "不公开撕破脸"}},
        {"key": "l2", "kind": "location", "name": "账房", "description": "堆账本的小屋", "importance": 3},
    ])
    data["aliases"] = [
        {"target": "c1", "alias": "砚哥", "type": "nickname", "from": "c3", "start_beat": "1", "note": "熟人之间的叫法"},
        {"target": "c2", "alias": "裴管事", "type": "title", "from": "c1", "start_beat": "1", "note": "场面上的称呼"},
        {"target": "c3", "alias": "沅姐", "type": "intimate", "from": "c1", "start_beat": "2", "note": "私下里的叫法"},
    ]
    for relation in data["relations"]:
        relation.setdefault("key", f"r{data['relations'].index(relation) + 1}")
        relation.setdefault("note", f"{relation['kind']}关系，平时不把话说尽。")
        relation.setdefault("directed", True)
        relation.setdefault("publicity", "public")
    data["relations"].append({"key": "r3", "from": "c3", "to": "c2", "kind": "旧识", "strength": 3, "label": "旧识", "directed": True, "publicity": "secret", "note": "阿沅认识裴照的旧名。"})
    data["relation_beats"] = [
        {"relation": "r1", "status": "start", "beat": 1, "publicity": "public", "meaning": "沈砚把阿沅拉进这件事。"},
        {"relation": "r2", "status": "start", "beat": 1, "publicity": "public", "meaning": "裴照扣货，两人正式对立。"},
        {"relation": "r2", "status": "changed", "beat": 5, "publicity": "public", "meaning": "账本出现后，裴照开始退让。"},
    ]
    data["alias_beats"] = [
        {"alias": "砚哥", "status": "start", "beat": 1, "meaning": "阿沅用旧称呼拉近距离。"},
        {"alias": "裴管事", "status": "start", "beat": 1, "meaning": "沈砚在众人面前维持礼数。"},
    ]
    for beat in data["beats"]:
        beat.setdefault("story_time_order", beat["ordinal"])
        beat["timeline"] = "t1" if beat["ordinal"] <= 3 else "t2"
        beat["location"] = "l1"
        beat["pov"] = "c1"
        beat["characters"] = [
            {"key": "c1", "role": "actor"},
            {"key": "c2" if beat["ordinal"] % 2 else "c3", "role": "mentioned"},
        ]
        beat["plotlines"] = [{"key": "p1", "meaning": f"这一拍把追货线推进到第{beat['ordinal']}步。"}]
    data["facts"] = [
        {"key": "fa1", "statement": "沈砚的父亲是码头旧账房。", "kind": "secret", "truth": True, "about": "c1", "reveal_beat": "4", "importance": 4, "note": "出身在账本里露出来。"},
        {"key": "fa2", "statement": "铜钥匙能打开账房。", "kind": "possession", "truth": True, "about": "i1", "reveal_beat": "4", "importance": 3, "note": "钥匙在第四拍转手。"},
        {"key": "fa3", "statement": "裴照扣了沈砚的货。", "kind": "event", "truth": True, "about": "c2", "reveal_beat": "2", "importance": 4, "note": "扣货是追账的起点。"},
    ]
    data["knowledge"] = [
        {"fact": "fa1", "entity": "c1", "state": "knows", "since_beat": 4, "learned_from": "第4拍在账本里确认。", "note": "沈砚在账本里确认出身。"},
        {"fact": "fa2", "entity": "c3", "state": "knows", "since_beat": 4, "learned_from": "第4拍看见钥匙转手。", "note": "阿沅看见钥匙。"},
        {"fact": "fa3", "entity": "c1", "state": "knows", "since_beat": 2, "learned_from": "第2拍听码头伙计说。", "note": "沈砚确认货被扣。"},
    ]
    data["state_changes"] = [
        {"entity": "c1", "beat": 2, "field": "status", "from": "被压制", "to": "主动", "reason": "他决定从账房下手。"}
    ]
    data["world_rules"] = [
        {"name": "码头规矩", "kind": "social", "statement": "无凭证不得入账房。", "cost": "被赶出去", "limits": "只对码头工人", "exceptions": "管事带路", "enforcement": "门口的守卫", "note": "第四拍靠钥匙绕开。"},
        {"name": "潮汐时间", "kind": "physical", "statement": "退潮才能开货舱。", "cost": "错过要等一天", "limits": "只影响货舱", "exceptions": "无", "enforcement": "潮水本身", "note": "第三拍利用退潮。"},
    ]
    data["themes"] = [
        {"name": "代价", "statement": "真相需要付出代价。", "motif": "铜钥匙", "note": "钥匙每次出现都换一只手。"},
        {"name": "记忆", "statement": "记忆改写当下。", "motif": "账本", "note": "账本既是证据也是负担。"},
    ]
    fs = data["foreshadows"][0]
    fs.setdefault("note", "身世揭开")
    fs["plant_meaning"] = "第二拍先看见钥匙，身份问题被埋下。"
    fs["payoff_meaning"] = "第五拍钥匙转手，身份线收束。"
    fs["emphasize_beats"] = [{"beat": 3, "meaning": "第三拍再次看见钥匙，身份线被点出。"}]
    return data


class TemplateTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "story.txt"
        self.source.write_text(SOURCE, encoding="utf-8")
        self.db = self.root / "story.db"
        build_story(self.source, self.db, llm=FakeLLM(responses()))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_abstract_then_instantiate(self) -> None:
        template_db = self.root / "template.db"
        result = abstract_template(
            self.db,
            template_db,
            llm=FakeLLM({"template.abstract": [_template_output()]}),
        )
        self.assertEqual(result.beat_count, 10)
        self.assertEqual(result.character_count, 3)
        self.assertEqual(result.role_counts["protagonist"], 1)
        with open_db(template_db, readonly=True) as db:
            meta = db.execute(
                "SELECT kind, title, language FROM T0_1_meta WHERE id=1"
            ).fetchone()
            self.assertEqual(meta["kind"], "template")
            self.assertEqual(meta["title"], "")
            self.assertEqual(meta["language"], "zh")
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T3_5_draft").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T2_1_beat").fetchone()[0], 10)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T1_8_world_rule").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM T2_3_beat_edge").fetchone()[0], 0)
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T1_2_entity "
                    "WHERE kind!='character' AND description IS NOT NULL"
                ).fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM T1_7_relation WHERE label IS NOT NULL").fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM T1_9_plotline WHERE premise IS NOT NULL").fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM T1_10_theme WHERE statement IS NOT NULL").fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM T2_4_foreshadow WHERE description IS NOT NULL").fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T2_8_foreshadow_beat WHERE description != ''"
                ).fetchone()[0],
                0,
            )

        out = self.root / "instance.db"
        output = _instance_output()
        del output["beats"][0]["story_time_order"]
        del output["edges"][0]["kind"]
        inst = instantiate_template(
            template_db,
            out,
            "改成民国码头短篇，主角是搬运工",
            llm=FakeLLM({"template.instantiate": [output]}),
        )
        self.assertEqual(inst.counts.beats, 6)
        with open_db(out, readonly=True) as db:
            self.assertEqual(db.execute("SELECT kind FROM T0_1_meta").fetchone()[0], "short_story")
            orders = [row[0] for row in db.execute("SELECT story_time_order FROM T2_1_beat")]
            self.assertEqual(len(set(orders)), 6)
            self.assertNotIn(None, orders)
            self.assertGreater(db.execute("SELECT count(*) FROM T2_3_beat_edge WHERE kind='echoes'").fetchone()[0], 0)
            names = {row[0] for row in db.execute("SELECT name FROM T1_2_entity")}
            self.assertIn("沈砚", names)
            self.assertNotIn("主角A", names)
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T1_2_entity"
                    " WHERE description IS NULL OR TRIM(description) = ''"
                ).fetchone()[0],
                0,
            )

    def test_convert_resolves_explicit_refs(self) -> None:
        raw = {
            "meta": {"kind": "novel", "title": "测试", "language": "zh", "logline": "", "premise": ""},
            "characters": [
                {"name": "陈屿", "role": "protagonist", "description": "主角", "importance": 5},
                {"name": "苏晚", "role": "love_interest", "description": "恋人", "importance": 4},
            ],
            "entities": [
                {"name": "邮局", "kind": "location", "description": "寄信的地方", "importance": 3},
                {"name": "陈屿家", "kind": "location", "description": "陈屿住的地方", "importance": 3},
                {"name": "磁带", "kind": "item", "description": "一盒旧磁带", "importance": 2},
            ],
            "timelines": [{"name": "主线", "kind": "main", "anchor_note": "以邮戳为锚"}],
            "plotlines": [{"name": "写信", "kind": "main", "premise": "两个人靠信保持联系"}],
            "beats": [
                {
                    "ordinal": 1,
                    "title": "寄信",
                    "summary": "陈屿把信塞进邮筒，数了三下。",
                    "story_time_text": "2001年7月",
                    "story_time_order": 1,
                    "timeline": "主线",
                    "location": "陈屿家",
                    "pov": "陈屿（写信时）",
                    "characters": ["陈屿", "苏晚"],
                    "plotlines": ["写信"],
                    "emotion": 0,
                    "tension": 3,
                }
            ],
            "facts": [
                {
                    "key": "f1",
                    "statement": "陈屿在书里发现苏晚的批注",
                    "kind": "event",
                    "about": ["陈屿"],
                    "truth": True,
                    "importance": 3,
                }
            ],
            "knowledge": [
                {
                    "fact": "f1",
                    "entity": "陈屿",
                    "state": "knows",
                    "since_beat": 1,
                }
            ],
            "world_rules": [
                {
                    "name": "邮局八点关门",
                    "kind": "social",
                    "statement": "邮局每天八点关门。",
                    "cost": "错过就要等第二天",
                    "limits": "只影响寄信",
                    "exceptions": "熟人可以敲后门",
                    "enforcement": "值班员锁门",
                    "note": "小城作息",
                }
            ],
        }
        prototype = prototype_from_output(raw, template=False)
        names = {entity.name: entity for entity in prototype.entities}
        self.assertEqual(names["陈屿"].kind, "character")
        self.assertEqual(names["陈屿家"].kind, "location")
        self.assertNotIn("陈屿和苏晚", names)
        self.assertNotIn("陈屿（写信时）", names)
        linked = {item.entity_key for item in prototype.beat_entities}
        self.assertIn(names["陈屿"].key, linked)
        self.assertIn(names["苏晚"].key, linked)
        self.assertEqual(prototype.facts[0].kind, "event")
        self.assertEqual(prototype.knowledge[0].state, "knows")
        self.assertEqual(prototype.world_rules[0].kind, "social")

    def test_instantiate_diagnoses_and_enriches_rich_output(self) -> None:
        template_db = self.root / "template-rich.db"
        abstract_template(
            self.db,
            template_db,
            llm=FakeLLM({"template.abstract": [_template_output()]}),
        )
        first = _instance_output()
        for edge in first["edges"]:
            edge.update({field: str(edge[field]) for field in ("from", "to")})
        reference = first["beats"][0]["plotlines"][0]
        reference["plotline"] = reference.pop("key")
        diagnosed = _instance_output()
        diagnosed["meta"]["title"] = "临江账本（诊断后）"
        diagnosed["beats"][0]["summary"] = "沈砚把湿透的货单摊在桌上，用铜钥匙压住一角。"
        llm = FakeLLM(
            {
                "template.instantiate": [first],
                "template.diagnose": [{"changes": {
                    "meta": diagnosed["meta"], "beats": diagnosed["beats"],
                }}],
            }
        )
        out = self.root / "instance-rich.db"
        inst = instantiate_template(
            template_db,
            out,
            "改成民国码头短篇，主角是搬运工",
            llm=llm,
            options=TemplateOptions(),
        )
        self.assertEqual(len(llm.requests_for("template.instantiate")), 1)
        self.assertEqual(len(llm.requests_for("template.diagnose")), 1)
        self.assertEqual(inst.counts.beats, 6)
        self.assertGreaterEqual(inst.counts.facts, 3)
        with open_db(out, readonly=True) as db:
            self.assertEqual(
                db.execute("SELECT title FROM T0_1_meta").fetchone()[0],
                "临江账本（诊断后）",
            )
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T2_1_beat "
                    "WHERE timeline_id IS NULL OR location_entity_id IS NULL OR pov_entity_id IS NULL"
                ).fetchone()[0],
                0,
            )
            self.assertGreaterEqual(
                db.execute("SELECT COUNT(*) FROM T2_2_beat_entity").fetchone()[0], 6
            )
            self.assertGreaterEqual(
                db.execute("SELECT COUNT(*) FROM T2_9_relation_beat").fetchone()[0], 3
            )
            self.assertGreaterEqual(
                db.execute("SELECT COUNT(*) FROM T2_10_alias_beat").fetchone()[0], 2
            )
            self.assertGreaterEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T2_8_foreshadow_beat WHERE status='emphasized'"
                ).fetchone()[0],
                1,
            )
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T2_11_beat_plotline WHERE description=''"
                ).fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T2_1_beat WHERE "
                    "COALESCE(function_tag,'')='' OR COALESCE(goal,'')='' OR "
                    "COALESCE(obstacle,'')='' OR COALESCE(outcome,'')='' OR "
                    "COALESCE(value_from,'')='' OR COALESCE(value_to,'')=''"
                ).fetchone()[0],
                0,
            )
            self.assertGreaterEqual(
                db.execute("SELECT COUNT(DISTINCT emotion) FROM T2_1_beat").fetchone()[0], 3
            )
            self.assertGreaterEqual(
                db.execute("SELECT COUNT(DISTINCT tension) FROM T2_1_beat").fetchone()[0], 4
            )
            self.assertGreaterEqual(
                db.execute(
                    "SELECT MAX(tension)-MIN(tension) FROM T2_1_beat"
                ).fetchone()[0],
                4,
            )
            self.assertGreaterEqual(
                db.execute("SELECT MAX(tension) FROM T2_1_beat").fetchone()[0], 8
            )
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T2_6_knowledge "
                    "WHERE learned_from IS NULL OR learned_from=''"
                ).fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T2_8_foreshadow_beat fb "
                    "JOIN T2_4_foreshadow f ON f.id=fb.foreshadow_id "
                    "WHERE fb.description='' OR fb.description=f.description"
                ).fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute(
                    "SELECT importance FROM T1_2_entity e "
                    "JOIN T1_4_character_profile p ON p.entity_id=e.id "
                    "WHERE p.role='protagonist'"
                ).fetchone()[0],
                5,
            )
            self.assertGreaterEqual(
                db.execute(
                    "SELECT COUNT(DISTINCT e.importance) FROM T1_2_entity e "
                    "JOIN T1_4_character_profile p ON p.entity_id=e.id"
                ).fetchone()[0],
                3,
            )
            self.assertGreaterEqual(
                db.execute(
                    "SELECT MAX(e.importance) FROM T1_2_entity e "
                    "JOIN T1_4_character_profile p ON p.entity_id=e.id"
                ).fetchone()[0],
                5,
            )
            self.assertGreaterEqual(
                db.execute(
                    "SELECT COUNT(*) FROM T2_9_relation_beat "
                    "WHERE publicity='public'"
                ).fetchone()[0],
                3,
            )

    def test_abstract_rejects_character_name_in_beat(self) -> None:
        data = _template_output()
        data["beats"][0]["summary"] = "张三在压力下推进第一步。"
        with self.assertRaises(TemplateLeakageError):
            abstract_template(
                self.db,
                self.root / "bad-beat.db",
                llm=FakeLLM({"template.abstract": [data]}),
                options=TemplateOptions(max_repair_attempts=0),
            )

    def test_abstract_warns_on_generic_place_words(self) -> None:
        db = self.root / "with-place.db"
        build_story(self.source, db, llm=FakeLLM(_source_with_place()))
        data = _template_output()
        data["beats"][0]["summary"] = "功能位在房间里推进第一步。"
        result = abstract_template(
            db,
            self.root / "place-template.db",
            llm=FakeLLM({"template.abstract": [data]}),
        )
        messages = [warning.message for warning in result.warnings]
        self.assertTrue(any("房间" in message for message in messages), messages)
        self.assertEqual(result.beat_count, 10)

    def test_abstract_repairs_rejected_output(self) -> None:
        bad = _template_output()
        bad["characters"][0]["name"] = "张三"
        llm = FakeLLM({"template.abstract": [bad, _template_output()]})
        result = abstract_template(self.db, self.root / "repaired.db", llm=llm)
        self.assertEqual(result.beat_count, 10)
        self.assertEqual(len(llm.calls), 2)
        self.assertIn("没有通过模板校验", llm.calls[1].messages[-1]["content"])

    def test_abstract_rejects_early_payoff(self) -> None:
        data = _template_output()
        data["foreshadows"][0]["plant_beat"] = 5
        data["foreshadows"][0]["payoff_beat"] = 3
        with self.assertRaises(TemplateValidationError):
            abstract_template(
                self.db,
                self.root / "bad-foreshadow.db",
                llm=FakeLLM({"template.abstract": [data]}),
                options=TemplateOptions(max_repair_attempts=0),
            )

    def test_abstract_rejects_source_names(self) -> None:
        data = _template_output()
        data["characters"][0]["name"] = "张三"
        with self.assertRaises(TemplateLeakageError):
            abstract_template(
                self.db,
                self.root / "bad.db",
                llm=FakeLLM({"template.abstract": [data]}),
                options=TemplateOptions(max_repair_attempts=0),
            )

    def test_abstract_rejects_concrete_item_in_beat(self) -> None:
        db = self.root / "with-item.db"
        build_story(self.source, db, llm=FakeLLM(_source_with_item()))
        data = _template_output()
        data["beats"][0]["summary"] = "功能位填写志愿调查表后推进第一步。"
        with self.assertRaises(TemplateLeakageError):
            abstract_template(
                db,
                self.root / "item-template.db",
                llm=FakeLLM({"template.abstract": [data]}),
                options=TemplateOptions(max_repair_attempts=0),
            )

    def test_abstract_requires_importance_differentiation(self) -> None:
        data = _template_output()
        for item in data["characters"] + data["entities"]:
            item["importance"] = 3
        with self.assertRaises(TemplateValidationError):
            abstract_template(
                self.db,
                self.root / "flat-importance.db",
                llm=FakeLLM({"template.abstract": [data]}),
                options=TemplateOptions(max_repair_attempts=0),
            )

    def test_abstract_requires_character_importance_differentiation(self) -> None:
        data = _template_output()
        for item in data["characters"]:
            item["importance"] = 3
        with self.assertRaises(TemplateValidationError):
            abstract_template(
                self.db,
                self.root / "flat-character-importance.db",
                llm=FakeLLM({"template.abstract": [data]}),
                options=TemplateOptions(max_repair_attempts=0),
            )

    def test_instantiate_rejects_non_template_db(self) -> None:
        with self.assertRaises(TemplateValidationError):
            instantiate_template(
                self.db,
                self.root / "not-template.db",
                "短篇",
                llm=FakeLLM({"template.instantiate": [_instance_output()]}),
            )

    def test_instantiate_rejects_placeholder_names(self) -> None:
        template_db = self.root / "template.db"
        abstract_template(
            self.db,
            template_db,
            llm=FakeLLM({"template.abstract": [_template_output()]}),
        )
        data = _instance_output()
        data["characters"][0]["name"] = "主角A"
        from storydb.errors import LLMOutputError
        with self.assertRaises(LLMOutputError):
            instantiate_template(
                template_db,
                self.root / "bad-instance.db",
                "短篇",
                llm=FakeLLM({"template.instantiate": [data] * 3}),
            )

    def test_instantiate_repairs_non_json_and_undeclared_group(self) -> None:
        template_db = self.root / "template.db"
        abstract_template(
            self.db, template_db, llm=FakeLLM({"template.abstract": [_template_output()]}),
        )
        invalid = _instance_output()
        invalid["beats"][0]["characters"].append({"key": "钻探队工友", "role": "actor"})
        invalid["scratch"] = "多余说明" * 7000
        repaired = _instance_output()
        repaired["entities"].append(
            {"key": "crew", "kind": "organization", "name": "钻探队工友",
             "description": "到码头卸设备的钻探班组", "importance": 2}
        )
        repaired["beats"][0]["characters"].append({"key": "crew", "role": "actor"})
        repaired["relations"][0].pop("publicity")
        repaired["relations"][0]["directed"] = "true"
        repaired["relation_beats"][0].pop("publicity")
        repaired["facts"][0]["truth"] = "false"
        repaired["foreshadows"][0]["payoff_beat"] = ""
        llm = FakeLLM({"template.instantiate": ["只返回了说明文字", invalid, repaired]})
        out = self.root / "repaired.db"
        instantiate_template(template_db, out, "短篇", llm=llm, options=TemplateOptions(diagnose=False))

        _, second, third = llm.requests_for("template.instantiate")
        self.assertIn("没有 JSON", second.messages[-1]["content"])
        self.assertIn("拍 1.characters[2] 引用不存在的人物：'钻探队工友'", third.messages[-1]["content"])
        for request in (second, third):
            self.assertNotIn("assistant", [message["role"] for message in request.messages])
        with open_db(out, readonly=True) as db:
            row = db.execute(
                "SELECT e.kind, be.role FROM T2_2_beat_entity be "
                "JOIN T1_2_entity e ON e.id=be.entity_id WHERE e.name=?",
                ("钻探队工友",),
            ).fetchone()
            self.assertEqual(tuple(row), ("organization", "actor"))
            self.assertEqual(db.execute("SELECT truth FROM T2_5_fact ORDER BY id LIMIT 1").fetchone()[0], 0)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_resolves_declared_alias_and_preserves_its_explicit_key(self) -> None:
        data = _instance_output()
        data["beats"][0]["pov"] = "砚哥（搬运工）"
        data["characters"][0]["aliases"] = ["砚哥"]
        data["aliases"].append({**data["aliases"][0], "key": "nickname"})
        data["alias_beats"].append({"alias": "nickname", "status": "end", "beat": 3, "meaning": "改用真名"})
        prototype = prototype_from_output(data)
        self.assertEqual(prototype.beats[0].pov_key, "c1")
        ending = next(event for event in prototype.alias_events if event.status == "end")
        self.assertEqual(next(alias.alias for alias in prototype.aliases if alias.key == ending.alias_key), "砚哥")

    def test_records_named_locations_and_alias_participants_from_the_story(self) -> None:
        data = _instance_output()
        data["beats"][0]["location"] = data["beats"][1]["location"] = "赤道发动机阵列控制中心"
        data["aliases"][0]["from"] = "食堂常客"
        data["aliases"].append({"target": "火星发动机", "alias": "总机", "type": "nickname"})
        prototype = prototype_from_output(data)
        entities = {entity.name: entity for entity in prototype.entities}
        place = entities["赤道发动机阵列控制中心"]
        self.assertEqual(place.kind, "location")
        self.assertEqual(prototype.beats[0].location_key, place.key)
        self.assertEqual(prototype.beats[1].location_key, place.key)
        self.assertEqual(prototype.aliases[0].from_key, entities["食堂常客"].key)
        self.assertEqual(prototype.aliases[-1].entity_key, entities["火星发动机"].key)

        data["beats"][0]["location"] = "l999"
        with self.assertRaisesRegex(TemplateValidationError, "引用不存在的地点：'l999'"):
            prototype_from_output(data)

    def test_rejects_duplicate_foreshadow_subject_before_persistence(self) -> None:
        data = _instance_output()
        data["foreshadows"].append(dict(data["foreshadows"][0]))
        with self.assertRaisesRegex(TemplateValidationError, "伏笔 subject 重复"):
            prototype_from_output(data)

    def test_convert_requires_character_description(self) -> None:
        data = _instance_output()
        data["characters"][0].pop("description", None)
        with self.assertRaises(TemplateValidationError):
            prototype_from_output(data)

    def test_validate_instance_rejects_blank_description(self) -> None:
        data = _instance_output()
        data["entities"].append(
            {"key": "i2", "kind": "item", "name": "无说明物", "description": "", "importance": 1}
        )
        with self.assertRaises(TemplateValidationError):
            prototype_from_output(data)

    def test_convert_rejects_timeline_kind_outside_schema(self) -> None:
        raw = {
            "meta": {"kind": "novel"},
            "timelines": [{"key": "t1", "name": "现在", "kind": "frame"}],
        }
        with self.assertRaises(TemplateValidationError):
            prototype_from_output(raw)

    def test_prompt_schemas_require_description_and_free_role(self) -> None:
        tasks = Path(__file__).resolve().parents[1] / "src/storydb/prompts/tasks"
        instantiate = json.loads(
            (tasks / "template_instantiate/output.schema.json").read_text(encoding="utf-8")
        )
        character_schema = instantiate["properties"]["characters"]["items"]
        entity_schema = instantiate["properties"]["entities"]["items"]
        self.assertIn("description", character_schema["required"])
        self.assertIn("description", entity_schema["required"])
        self.assertNotIn("enum", character_schema["properties"]["role"])

        abstract = json.loads(
            (tasks / "template_abstract/output.schema.json").read_text(encoding="utf-8")
        )
        abstract_character = abstract["properties"]["characters"]["items"]
        self.assertNotIn("enum", abstract_character["properties"]["role"])
        self.assertNotIn("description", abstract_character["properties"])

    def test_template_story_schemas_reject_non_database_work_forms(self) -> None:
        from jsonschema import Draft202012Validator
        from storydb.prompts import PromptRegistry

        registry = PromptRegistry()
        invalid = _instance_output()
        invalid["meta"]["kind"] = "story_prototype"
        for task in ("template.instantiate", "template.diagnose"):
            with self.subTest(task=task):
                validator = Draft202012Validator(registry.get(task).schema)
                self.assertTrue(validator.is_valid(_instance_output()))
                errors = list(validator.iter_errors(invalid))
                self.assertEqual([(list(error.path), error.validator) for error in errors],
                                 [(["meta", "kind"], "enum")])


if __name__ == "__main__":
    unittest.main()
