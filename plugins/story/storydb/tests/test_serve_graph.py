from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path

from starlette.testclient import TestClient

from tests.story_fixtures import write_story, write_v20

from storydb.serve import graph as graph_module
from storydb.serve.app import create_app
from storydb.serve.jobs import JobManager
from storydb.serve.read import ConnectionCache
from storydb.serve.records import record_get



class GraphTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.db_path = Path(cls.tmp.name) / "graph.db"
        write_story(cls.db_path)
        cls.cache = ConnectionCache()
        cls.db = cls.cache.get(str(cls.db_path))

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_graph_counts_and_types(self):
        payload = graph_module.graph_payload(self.db)
        self.assertEqual(set(payload["counts"]["byType"]), set(graph_module.ALL_TYPES))
        self.assertEqual(payload["counts"]["totalNodes"], 564)
        self.assertGreaterEqual(payload["counts"]["byType"]["shot"], 345)
        self.assertEqual(len(payload["counts"]["byEdgeType"]), 29)
        self.assertTrue(all(payload["counts"]["byType"][kind] >= 0 for kind in graph_module.ALL_TYPES))

    def test_v20_without_shot_table(self):
        path = Path(self.tmp.name) / "v20.db"
        write_v20(path)
        db = self.cache.get(str(path))
        stats = graph_module.stats_payload(db, path)
        self.assertEqual(stats["counts"]["shots"], 0)
        self.assertGreater(stats["counts"]["entities"], 0)
        payload = graph_module.graph_payload(db)
        self.assertGreater(payload["counts"]["totalNodes"], 0)
        self.assertEqual(payload["counts"]["byType"]["shot"], 0)
        graph_module.search_payload(db, "的")

    def test_relation_two_hop_and_direction(self):
        payload = graph_module.graph_payload(self.db, types="entity,relation", edge_types="entity_relation")
        self.assertEqual(payload["counts"]["totalNodes"], 53)
        self.assertTrue(payload["edges"])
        for edge in payload["edges"]:
            self.assertEqual(edge["type"], "entity_relation")
            self.assertTrue(edge["source"].startswith("entity:") or edge["source"].startswith("relation:"))
            self.assertTrue(edge["target"].startswith("entity:") or edge["target"].startswith("relation:"))
        undirected = self.db.execute("SELECT id FROM T1_7_relation WHERE directed = 0").fetchall()
        if undirected:
            rel_id = undirected[0]["id"]
            for edge in payload["edges"]:
                if f"relation:{rel_id}" in (edge["source"], edge["target"]):
                    self.assertFalse(edge["directed"])

    def test_type_filter_excludes_shot(self):
        payload = graph_module.graph_payload(self.db, types="entity,beat")
        self.assertEqual(set(payload["counts"]["byType"]), {"entity", "beat"})
        self.assertFalse(any(edge["source"].startswith("shot:") or edge["target"].startswith("shot:") for edge in payload["edges"]))

    def test_titles_include_knowledge_description_state_transition_and_shot_count(self):
        path = Path(self.tmp.name) / "titles.db"
        write_story(path)
        with sqlite3.connect(path) as con:
            knowledge_id = con.execute("SELECT MIN(id) FROM T2_6_knowledge").fetchone()[0]
            con.execute("UPDATE T2_6_knowledge SET description = '知道了来信内容' WHERE id = ?", (knowledge_id,))
            con.execute("UPDATE T2_7_state_change SET old_value = '门外', new_value = '门内' WHERE id = 1")
            scene = con.execute("SELECT id, slugline FROM T3_2_scene ORDER BY id LIMIT 1").fetchone()
            shots = con.execute("SELECT COUNT(*) FROM T3_4_shot WHERE scene_id = ?", (scene[0],)).fetchone()[0]
        db = self.cache.get(path)
        labels = {node["id"]: node["label"] for node in graph_module.graph_payload(db, types="knowledge,state_change,scene")["nodes"]}
        self.assertEqual(labels[f"knowledge:{knowledge_id}"], "知道了来信内容")
        self.assertEqual(labels["state_change:1"], "门外 → 门内")
        self.assertEqual(labels[f"scene:{scene[0]}"], f"{scene[1]} · 镜头 {shots}")
        self.assertEqual(record_get(db, "knowledge", knowledge_id)["meta"]["label"], "知道了来信内容")
        self.assertEqual(record_get(db, "state_change", 1)["meta"]["label"], "门外 → 门内")
        self.assertTrue(graph_module.search_payload(db, f"镜头 {shots}", types="scene")["results"])
        self.cache.invalidate(path)

    def test_missing_fk_edge_kept(self):
        con = sqlite3.connect(self.db_path)
        con.execute("UPDATE T2_5_fact SET reader_reveal_beat_id = 999999 WHERE id = 1")
        con.commit()
        con.close()
        self.cache.invalidate(self.db_path)
        try:
            db = self.cache.get(str(self.db_path))
            payload = graph_module.graph_payload(db, types="fact,beat", edge_types="fact_reveal")
            missing = [edge for edge in payload["edges"] if edge.get("flags", {}).get("missing")]
            self.assertTrue(missing)
        finally:
            con = sqlite3.connect(self.db_path)
            con.execute("UPDATE T2_5_fact SET reader_reveal_beat_id = -1 WHERE id = 1")
            con.commit()
            con.close()
            self.cache.invalidate(self.db_path)
            type(self).db = self.cache.get(str(self.db_path))

    def test_search_label_full_and_escape(self):
        label = graph_module.search_payload(self.db, "叶小舟", scope="label")
        self.assertGreaterEqual(label["total"], 1)
        self.assertTrue(any(item["type"] == "entity" for item in label["results"]))
        full = graph_module.search_payload(self.db, "叶小舟", scope="full")
        self.assertGreaterEqual(full["total"], label["total"])
        self.assertEqual(graph_module.search_payload(self.db, "%")["total"], 0)
        with self.assertRaises(Exception) as ctx:
            graph_module.search_payload(self.db, "x", limit=101)
        self.assertEqual(getattr(ctx.exception, "code", None), "E_INVALID")

    def test_full_search_matches_non_title_fields_and_profile_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "search.db"
            write_story(path)
            with sqlite3.connect(path) as con:
                con.execute("UPDATE T1_4_character_profile SET backstory = 'unique-profile-needle' WHERE entity_id = 1")
                con.execute("UPDATE T2_7_state_change SET new_value = 'unique-change-needle' WHERE id = 1")
                con.execute("UPDATE T0_1_meta SET title = 'unique-meta-needle'")
            db = self.cache.get(path)
            self.assertEqual(graph_module.search_payload(db, "unique-profile-needle")["total"], 0)
            profile = graph_module.search_payload(db, "unique-profile-needle", scope="full")
            self.assertEqual([item["id"] for item in profile["results"]], ["entity:1"])
            change = graph_module.search_payload(db, "unique-change-needle", scope="full")
            self.assertEqual([item["id"] for item in change["results"]], ["state_change:1"])
            meta = graph_module.search_payload(db, "unique-meta-needle", scope="full", include_all=True)
            self.assertEqual(meta["rawMatches"][0]["table"], "T0_1_meta")
            self.cache.invalidate(path)

    def test_stats_counts_match(self):
        payload = graph_module.stats_payload(self.db, self.db_path)
        self.assertEqual(payload["meta"]["schemaVersion"], 25)
        self.assertEqual(payload["counts"]["entities"], 52)
        self.assertEqual(payload["counts"]["beats"], 20)
        self.assertEqual(payload["counts"]["shots"], 345)
        self.assertEqual(payload["review"]["total"], 6)
        self.assertEqual(payload["health"]["beatsWithoutScene"], 0)

    def test_probe(self):
        plain = Path(self.tmp.name) / "plain.db"
        con = sqlite3.connect(plain)
        con.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
        con.commit()
        con.close()
        bad = Path(self.tmp.name) / "bad.db"
        bad.write_bytes(b"not sqlite")
        payload = graph_module.probe_payload([str(self.db_path), str(write_v20(Path(self.tmp.name) / "probe-v20.db")), str(plain), str(bad)])
        self.assertEqual(payload["results"][0]["kind"], "story")
        self.assertFalse(payload["results"][0]["needsMigration"])
        self.assertEqual(payload["results"][1]["kind"], "story")
        self.assertTrue(payload["results"][1]["needsMigration"])
        self.assertEqual(payload["results"][2]["kind"], "sqlite")
        self.assertEqual(payload["results"][3]["kind"], "error")
        with self.assertRaises(Exception):
            graph_module.probe_payload([str(self.db_path)] * 51)

    def test_http_routes(self):
        jobs = JobManager(Path(self.tmp.name) / "state", max_workers=1)
        app = create_app(token="t", state_dir=Path(self.tmp.name) / "s", jobs=jobs, connections=self.cache)
        with TestClient(app, headers={"Authorization": "Bearer t"}) as client:
            graph_resp = client.get(f"/api/projects/{_encode(self.db_path)}/graph?types=beat")
            self.assertEqual(graph_resp.status_code, 200)
            self.assertTrue(graph_resp.json()["ok"])
            self.assertEqual(graph_resp.json()["counts"]["byType"], {"beat": 20})
            bad = client.get(f"/api/projects/{_encode(self.db_path)}/search?q=x&limit=101")
            self.assertEqual(bad.status_code, 400)
            probe = client.post("/api/probe", json={"paths": [str(self.db_path)]})
            self.assertEqual(probe.status_code, 200)
            self.assertEqual(probe.json()["results"][0]["kind"], "story")


def _encode(path: Path) -> str:
    from storydb.serve.read import encode_project_id

    return encode_project_id(str(path))


if __name__ == "__main__":
    unittest.main()
