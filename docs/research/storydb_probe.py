"""Offline product audit. Run with plugins/story/storydb/.venv/bin/python from repo root."""
from collections import Counter
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugins/story/storydb/src"))

from storydb.db.database import open_db
from storydb.llm.fake import FakeLLM
from storydb.serve import continuity, story_generate
from storydb.serve.runners import run_init_story


def ask(path, **scope):
    model = FakeLLM({"story.generate": [{"reply": "ok"}]})
    story_generate.analyze({
        "dbPath": str(path),
        "args": {"prompt": "此时发生过什么？", "mode": "reply", "memory": scope},
    }, llm=model)
    return json.loads(model.calls[0].messages[1]["content"])


def probe_secret():
    with TemporaryDirectory() as folder:
        path = Path(folder) / "sample.db"
        run_init_story({"args": {"db_path": str(path), "title": "访客"}})
        with open_db(path) as db, db.transaction():
            db.execute("INSERT INTO T1_2_entity(id,kind,name,description) VALUES "
                       "(1,'character','阿岚','侦探'),(2,'character','访客','访客就是灰狐')")
            db.execute("INSERT INTO T2_1_beat(id,ordinal,title) VALUES (1,1,'见面'),(2,2,'揭露')")
            db.execute("INSERT INTO T2_5_fact(id,statement,kind,reader_reveal_beat_id) "
                       "VALUES (1,'访客就是灰狐','secret',2)")
            db.execute("INSERT INTO T2_6_knowledge(fact_id,entity_id,state,since_beat_id) "
                       "VALUES (1,1,'unaware',1),(1,1,'knows',2)")
        for view in ["reader", "character"]:
            for beat in [1, 2]:
                payload = ask(path, beatId=beat, view=view, povId=1)
                catalog = payload.get("现有记录", {})
                print(view, beat, "fact rows", sum(item["type"] == "fact" for item in payload["本次故事记忆"]["entries"]),
                      "secret in memory", "灰狐" in str(payload["本次故事记忆"]),
                      "secret in entity catalog", "灰狐" in str(catalog.get("T1_2_entity", [])))


def inspect_run(folder):
    path = folder / "story.db"
    if not path.is_file():
        return
    print(folder.name)
    with open_db(path, readonly=True) as db:
        for query in ("SELECT count(*) FROM T2_1_beat", "SELECT count(*) FROM T2_5_fact",
                      "SELECT count(DISTINCT fact_id) FROM T2_6_knowledge",
                      "SELECT count(*) FROM v_review_queue"):
            print(query, db.execute(query).fetchone()[0])
        print("continuity rules", len(continuity.rule_issues(db)))
    for view in ["reader", "objective"]:
        payload = ask(path, view=view, positionMode="end")
        print(view, {k: len(json.dumps(v, ensure_ascii=False)) for k, v in payload.items()})
    result = folder / "passes/result.json"
    if result.is_file():
        record = json.loads(result.read_text(encoding="utf8"))
        print("last run", record["usage"], "cache hits", record["cache_hits"])
    totals = Counter()
    tasks = Counter()
    for log in (folder / "passes/calls").glob("*/*/*/attempts/*.json"):
        body = json.loads(log.read_text(encoding="utf8"))
        usage = body.get("response", {}).get("usage") or {}
        totals.update(usage)
        tasks[body["task"]] += usage.get("total_tokens", 0)
    print("all saved attempts with usage (may span runs)", totals, tasks.most_common(4))


if __name__ == "__main__":
    probe_secret()
    for example in ["ordinary-world", "three-body"]:
        inspect_run(ROOT / ".cache/import-system/runs" / example)
