"""serve v2：15 类节点记录、关联表、删除计划。所有写测试只碰临时副本。"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from starlette.testclient import TestClient

from tests.story_fixtures import write_story

from storydb.serve import records as records_module
from storydb.serve.app import create_app
from storydb.serve.jobs import JobManager
from storydb.serve.read import ConnectionCache, encode_project_id



class ServeRecordsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.db = self.dir / "current.db"
        write_story(self.db)
        self.connections = ConnectionCache()
        self.addCleanup(self.connections.close)
        self.jobs = JobManager(self.dir / "state", max_workers=1)
        self.addCleanup(self.jobs.shutdown)
        self.app = create_app(
            token="test-token",
            state_dir=self.dir / "state",
            jobs=self.jobs,
            connections=self.connections,
            skip_session_manager=True,
        )
        self.client = TestClient(self.app, raise_server_exceptions=False)
        self.pid = encode_project_id(str(self.db))

    def api(self, method: str, path: str, **kwargs):
        headers = {"Authorization": "Bearer test-token"}
        return self.client.request(method, f"/api/projects/{self.pid}{path}", headers=headers, **kwargs)

    def create(self, kind: str, body: dict):
        response = self.api("POST", f"/records/{kind}", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_get_entity_includes_related(self) -> None:
        response = self.api("GET", "/records/entity/1")
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(payload["node"]["id"], 1)
        self.assertEqual(payload["meta"]["type"], "entity")
        self.assertIn("T1_3_alias", payload["related"])
        self.assertIsInstance(payload["related"]["T1_3_alias"], list)

    def test_create_timeline_beat_and_relation(self) -> None:
        timeline = self.create("timeline", {"fields": {"name": "新时间线", "kind": "main"}})
        beat = self.create(
            "beat",
            {
                "fields": {"title": "新拍", "ordinal": 9001, "emotion": 1, "tension": 3},
                "parent": {"type": "timeline", "fields": {"name": "父时间线", "kind": "main"}},
            },
        )
        self.assertIsNotNone(beat["node"]["timeline_id"])
        relation = self.create(
            "relation",
            {"fields": {"from_entity_id": 1, "to_entity_id": 2, "kind": "盟友", "directed": 1, "strength": 3}},
        )
        self.assertEqual(relation["node"]["from_entity_id"], 1)
        alias = self.create(
            "alias",
            {"fields": {"target_entity_id": 1, "type": "formal", "alias": "测试称谓"}},
        )
        self.assertEqual(alias["node"]["target_entity_id"], 1)

    def test_create_relation_entity_knowledge_and_beat_entity(self) -> None:
        fact = self.create(
            "fact",
            {
                "fields": {
                    "statement": "测试事实",
                    "kind": "event",
                    "truth": 1,
                    "about_entity_id": 1,
                    "reader_reveal_beat_id": 1,
                    "importance": 3,
                }
            },
        )
        knowledge = self.create(
            "knowledge",
            {
                "fields": {
                    "fact_id": fact["id"],
                    "entity_id": 1,
                    "state": "knows",
                    "since_beat_id": 2,
                }
            },
        )
        self.assertEqual(knowledge["node"]["fact_id"], fact["id"])
        beat = self.create("beat", {"fields": {"title": "关联拍", "ordinal": 9004, "emotion": 0, "tension": 0}})
        beat_entity = self.api(
            "POST",
            "/tables/T2_2_beat_entity/mutate",
            json={"inserts": [{"values": {"beat_id": beat["id"], "entity_id": 1, "role": "actor"}}]},
        )
        self.assertEqual(beat_entity.status_code, 200, beat_entity.text)

    def test_save_optimistic_lock(self) -> None:
        response = self.api("GET", "/records/entity/1")
        old = response.json()["node"]["name"]
        saved = self.api(
            "POST",
            "/records/entity/1/save",
            json={"fields": {"name": "改名后的实体"}, "base": {"name": old}},
        )
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(saved.json()["node"]["name"], "改名后的实体")
        stale = self.api(
            "POST",
            "/records/entity/1/save",
            json={"fields": {"name": "再次改名"}, "base": {"name": "故意写错"}},
        )
        self.assertEqual(stale.status_code, 409, stale.text)
        self.assertEqual(stale.json()["error"]["code"], "E_STALE")

    def test_delete_plan_and_delete_entity(self) -> None:
        entity = self.create("entity", {"fields": {"kind": "item", "name": "待删实体", "importance": 2, "original": 1}})
        self.create(
            "alias",
            {"fields": {"target_entity_id": entity["id"], "type": "formal", "alias": "待删别名"}},
        )
        plan = self.api("GET", f"/records/entity/{entity['id']}/delete-plan")
        self.assertEqual(plan.status_code, 200, plan.text)
        self.assertTrue(any(item["table"] == "T1_3_alias" for item in plan.json()["cascade"]))
        deleted = self.api("DELETE", f"/records/entity/{entity['id']}", json={})
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertTrue(deleted.json()["deleted"])

    def test_beat_blocker_requires_action(self) -> None:
        beat = self.create("beat", {"fields": {"title": "被知晓的拍", "ordinal": 9002, "emotion": 0, "tension": 0}})
        fact = self.create(
            "fact",
            {
                "fields": {
                    "statement": "知晓事实",
                    "kind": "event",
                    "truth": 1,
                    "reader_reveal_beat_id": beat["id"],
                    "importance": 1,
                }
            },
        )
        self.create(
            "knowledge",
            {
                "fields": {
                    "fact_id": fact["id"],
                    "entity_id": 1,
                    "state": "knows",
                    "since_beat_id": beat["id"],
                }
            },
        )
        plan = self.api("GET", f"/records/beat/{beat['id']}/delete-plan")
        self.assertEqual(plan.status_code, 200, plan.text)
        blocker = next(item for item in plan.json()["blockers"] if item["table"] == "T2_6_knowledge")
        self.assertTrue(blocker["notNull"])
        blocked = self.api("DELETE", f"/records/beat/{beat['id']}", json={})
        self.assertEqual(blocked.status_code, 409, blocked.text)
        self.assertEqual(blocked.json()["error"]["code"], "E_BLOCKED")
        deleted = self.api(
            "DELETE",
            f"/records/beat/{beat['id']}",
            json={"actions": [{"table": "T2_6_knowledge", "column": "since_beat_id", "action": "delete"}]},
        )
        self.assertEqual(deleted.status_code, 200, deleted.text)

    def test_draft_cascade_counts_episode_scene_shot(self) -> None:
        draft = self.create("draft", {"fields": {"title": "级联草稿", "form": "novel"}})
        episode = self.create(
            "episode",
            {"fields": {"no": 99, "title": "级联章", "draft_id": draft["id"]}},
        )
        self.assertIsNotNone(episode["node"]["draft_id"])
        scene = self.create(
            "scene",
            {
                "fields": {"episode_id": episode["id"], "ordinal": 99, "slugline": "内景 测试", "int_ext": "内", "time_of_day": "日"},
            },
        )
        self.assertIsNotNone(scene["node"]["episode_id"])
        shot = self.create(
            "shot",
            {
                "fields": {"ordinal": 99, "start_ms": 0, "end_ms": 1200, "shot_size": "中景", "camera_mov": "定", "camera_angle": "平"},
                "parent": {"type": "scene", "fields": {"ordinal": 100, "slugline": "父场", "episode_id": scene["node"]["episode_id"], "int_ext": "内", "time_of_day": "日"}},
            },
        )
        self.assertEqual(shot["node"]["time_ms"], 1200)
        plan = self.api("GET", f"/records/draft/{draft['id']}/delete-plan")
        self.assertEqual(plan.status_code, 200, plan.text)
        cascade_tables = {item["table"] for item in plan.json()["cascade"]}
        self.assertIn("T3_1_episode", cascade_tables)
        self.assertIn("T3_2_scene", cascade_tables)
        self.assertIn("T3_4_shot", cascade_tables)
        deleted = self.api("DELETE", f"/records/draft/{draft['id']}", json={})
        self.assertEqual(deleted.status_code, 200, deleted.text)

    def test_generic_composite_delete(self) -> None:
        beat = self.create("beat", {"fields": {"title": "复合主键拍", "ordinal": 9003, "emotion": 0, "tension": 0}})
        inserted = self.api(
            "POST",
            "/tables/T2_2_beat_entity/mutate",
            json={"inserts": [{"values": {"beat_id": beat["id"], "entity_id": 1, "role": "witness"}}]},
        )
        self.assertEqual(inserted.status_code, 200, inserted.text)
        pk = f"beat_id={beat['id']},entity_id=1"
        plan = self.api("GET", f"/tables/T2_2_beat_entity/{pk}/delete-plan")
        self.assertEqual(plan.status_code, 200, plan.text)
        deleted = self.api("DELETE", f"/tables/T2_2_beat_entity/{pk}", json={})
        self.assertEqual(deleted.status_code, 200, deleted.text)

    def test_all_node_types_get_and_labels(self) -> None:
        for kind, row_id in [
            ("entity", 1), ("beat", 1), ("relation", 1), ("alias", 1), ("fact", 1),
            ("knowledge", 1), ("timeline", 1), ("plotline", 1), ("theme", 1),
            ("world_rule", 1), ("foreshadow", 1), ("shot", 1), ("scene", 1),
            ("episode", 1), ("draft", 1),
        ]:
            response = self.api("GET", f"/records/{kind}/{row_id}")
            self.assertEqual(response.status_code, 200, f"{kind}: {response.text}")
            payload = response.json()
            self.assertEqual(payload["meta"]["type"], kind)
            self.assertTrue(payload["meta"]["label"])
        shot = self.api("GET", "/records/shot/1").json()
        self.assertTrue(shot["meta"]["label"].startswith("#"))
        fact = self.api("GET", "/records/fact/1").json()
        self.assertEqual(fact["meta"]["label"], fact["node"]["statement"])

    def test_entity_character_profile_created_by_trigger(self) -> None:
        entity = self.create(
            "entity",
            {"fields": {"kind": "character", "name": "触发器角色", "importance": 3, "original": 1}},
        )
        payload = self.api("GET", f"/records/entity/{entity['id']}").json()
        self.assertEqual(len(payload["related"]["T1_4_character_profile"]), 1)

    def test_parent_rolls_back_when_child_invalid(self) -> None:
        draft = self.create("draft", {"fields": {"title": "回滚草稿", "form": "novel"}})
        response = self.api(
            "POST",
            "/records/scene",
            json={
                "fields": {"ordinal": 1, "int_ext": "不存在的内外"},
                "parent": {"type": "episode", "fields": {"no": 777, "title": "回滚章"}},
            },
        )
        self.assertEqual(response.status_code, 400, response.text)
        rows = self.api(
            "GET",
            "/tables/T3_1_episode/rows",
            params={"filters": '[{"column":"title","op":"eq","value":"回滚章"}]'},
        )
        self.assertEqual(rows.status_code, 200, rows.text)
        self.assertEqual(rows.json()["total"], 0)

    def test_alias_from_target_rejected_and_knowledge_duplicate(self) -> None:
        alias = self.api(
            "POST",
            "/records/alias",
            json={"fields": {"target_entity_id": 1, "from_entity_id": 1, "type": "formal", "alias": "自指"}},
        )
        self.assertIn(alias.status_code, (400, 409), alias.text)
        fact = self.create(
            "fact",
            {"fields": {"statement": "重复知晓事实", "kind": "event", "truth": 1, "importance": 1}},
        )
        body = {"fields": {"fact_id": fact["id"], "entity_id": 1, "state": "knows", "since_beat_id": 1}}
        first = self.api("POST", "/records/knowledge", json=body)
        self.assertEqual(first.status_code, 200, first.text)
        second = self.api("POST", "/records/knowledge", json=body)
        self.assertEqual(second.status_code, 400, second.text)
        self.assertEqual(second.json()["error"]["code"], "E_INVALID")

    def test_beat_soft_reference_set_to_minus_one(self) -> None:
        beat = self.create("beat", {"fields": {"title": "软引用拍", "ordinal": 9005, "emotion": 0, "tension": 0}})
        fact = self.create(
            "fact",
            {"fields": {"statement": "软引用事实", "kind": "event", "truth": 1, "reader_reveal_beat_id": beat["id"], "importance": 1}},
        )
        self.create("knowledge", {"fields": {"fact_id": fact["id"], "entity_id": 1, "state": "knows", "since_beat_id": beat["id"]}})
        plan = self.api("GET", f"/records/beat/{beat['id']}/delete-plan").json()
        self.assertTrue(any(item["table"] == "T2_5_fact" for item in plan["softRefs"]))
        deleted = self.api(
            "DELETE",
            f"/records/beat/{beat['id']}",
            json={"actions": [{"table": "T2_6_knowledge", "column": "since_beat_id", "action": "delete"}]},
        )
        self.assertEqual(deleted.status_code, 200, deleted.text)
        fact_row = self.api("GET", f"/records/fact/{fact['id']}").json()["node"]
        self.assertEqual(fact_row["reader_reveal_beat_id"], -1)

    def test_generic_entity_delete_plan_matches_record(self) -> None:
        entity = self.create("entity", {"fields": {"kind": "item", "name": "通用计划实体", "importance": 1, "original": 1}})
        record_plan = self.api("GET", f"/records/entity/{entity['id']}/delete-plan").json()
        table_plan = self.api("GET", f"/tables/T1_2_entity/{entity['id']}/delete-plan").json()
        self.assertEqual(record_plan["cascade"], table_plan["cascade"])
        self.assertEqual(record_plan["blockers"], table_plan["blockers"])

    def test_entity_location_null_action_and_scene_shot_cascade(self) -> None:
        draft = self.create("draft", {"fields": {"title": "场景删除草稿", "form": "novel"}})
        location = self.create("entity", {"fields": {"kind": "location", "name": "待删地点", "importance": 1, "original": 1}})
        episode = self.create(
            "episode",
            {"fields": {"no": 778, "title": "场景删除章"}, "parent": {"type": "draft", "fields": {"title": "父草稿2", "form": "novel"}}},
        )
        scene = self.create(
            "scene",
            {
                "fields": {"episode_id": episode["id"], "ordinal": 1, "slugline": "内景 删除", "int_ext": "内", "time_of_day": "日", "location_entity_id": location["id"]},
            },
        )
        self.create(
            "shot",
            {
                "fields": {"scene_id": scene["id"], "ordinal": 1, "start_ms": 0, "end_ms": 500, "shot_size": "中景", "camera_mov": "定", "camera_angle": "平"},
            },
        )
        entity_plan = self.api("GET", f"/records/entity/{location['id']}/delete-plan").json()
        location_ref = next(item for item in entity_plan["blockers"] if item["column"] == "location_entity_id")
        self.assertEqual(location_ref["options"], ["null", "reassign"])
        deleted_entity = self.api(
            "DELETE",
            f"/records/entity/{location['id']}",
            json={"actions": [{"table": location_ref["table"], "column": "location_entity_id", "action": "null"}]},
        )
        self.assertEqual(deleted_entity.status_code, 200, deleted_entity.text)
        scene_row = self.api("GET", f"/records/scene/{scene['id']}").json()["node"]
        self.assertIsNone(scene_row["location_entity_id"])
        scene_plan = self.api("GET", f"/records/scene/{scene['id']}/delete-plan").json()
        self.assertTrue(any(item["table"] == "T3_4_shot" for item in scene_plan["cascade"]))
        deleted_scene = self.api("DELETE", f"/records/scene/{scene['id']}", json={})
        self.assertEqual(deleted_scene.status_code, 200, deleted_scene.text)

    def test_unknown_type_and_http_status(self) -> None:
        self.assertEqual(self.api("GET", "/records/nope/1").status_code, 400)
        self.assertEqual(self.api("GET", "/records/entity/999999").status_code, 404)

    def test_record_save_prunes_old_profile_on_rekind(self) -> None:
        entity = self.api("GET", "/records/entity/1").json()["node"]
        target = "location" if entity["kind"] == "character" else "character"
        response = self.api("POST", "/records/entity/1/save", json={"fields": {"kind": target}, "base": {"kind": entity["kind"]}, "pruneOldProfile": True})
        self.assertEqual(response.status_code, 200, response.text)
        profile = "T1_4_character_profile" if entity["kind"] == "character" else "T1_5_location_profile"
        rows = self.api("GET", f"/tables/{profile}/rows?limit=500").json()["rows"]
        self.assertTrue(all(row["entity_id"] != 1 for row in rows))


if __name__ == "__main__":
    unittest.main()
