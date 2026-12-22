"""Time real desktop worker jobs in an isolated directory. Reads model keys from the environment."""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import tempfile
import time
from contextlib import closing
from pathlib import Path

from storydb.serve import runners
from storydb.source import read_source
from storydb.video.vlm import DEFAULT_BASE_URL


def check_db(path: Path, source: Path | None = None) -> dict:
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)] or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError(f"数据库完整性检查未通过 {path}")
        counts = {table: db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for table in
                  ("T1_2_entity", "T2_1_beat", "T3_1_episode", "T3_2_scene", "T3_3_scene_beat", "T3_4_shot")}
        if source:
            total, titles, summaries, ordinals = db.execute(
                "SELECT count(*),count(nullif(trim(title),'')),count(nullif(trim(summary),'')),"
                "count(DISTINCT ordinal) FROM T2_1_beat"
            ).fetchone()
            if not total or not total == titles == summaries == ordinals:
                raise ValueError(f"拍标题、摘要或拍序不完整 {path}")
            book = read_source(source, partition_chars=3600)
            expected = "".join("".join(ch.text for ch in book.chapters).split())
            rows = db.execute("""SELECT s.body_md FROM T3_2_scene s JOIN T3_1_episode e ON e.id=s.episode_id
                               ORDER BY e.manuscript_id,e.no,s.ordinal""")
            actual = "".join("".join(row[0] or "" for row in rows).split())
            if not expected or actual != expected:
                raise ValueError(f"拼回的正文与来源不一致 {path}")
            counts["body_chars"] = len(actual)
    return counts


def run(models, task, label, budget, *, expect=None, **args):
    job = {"models": models, "args": args, "dbPath": args.get("db_path")}
    start = time.monotonic()
    result = getattr(runners, "run_" + task)(job)
    seconds = time.monotonic() - start
    report = {"job": label, "seconds": round(seconds, 2), "budget": budget,
              "within_budget": seconds <= budget, "warnings": [w["code"] for w in result.get("warnings", [])]}
    for key in ("usage", "cache_hits", "counts", "shots", "scenes", "beats", "episode_count", "beat_count"):
        if key in result:
            report[key] = result[key]
    if expect:
        report["has_result"] = bool(result.get(expect))
    print(json.dumps(report, ensure_ascii=False), flush=True)
    if expect and not report["has_result"]:
        raise ValueError(f"{label} 没有返回 {expect}")
    return result


def interactive(models, db_path):
    line = "我在门缝中找到一枚金属片，父亲的名字刻在上面。"
    paragraph = {"paragraph": 1, "md": line}
    delta = {"changed": [{"after": paragraph}], "removed": []}
    with closing(sqlite3.connect(Path(db_path).as_uri() + "?mode=ro", uri=True)) as db:
        episode, scene = db.execute("SELECT episode_id,id FROM T3_2_scene ORDER BY episode_id,ordinal LIMIT 1").fetchone()
    owner = f"scene:{scene}"
    run(models, "story_generate", "助手回答", 10, expect="reply", db_path=db_path,
        prompt="概括主角面临的难题，50字内。", mode="reply")
    run(models, "story_generate", "润色", 10, expect="suggestions", db_path=db_path,
        prompt="润色第一段使气氛更紧张", writing={"purpose": "assist", "episode": episode,
                                                 "current": [paragraph], "delta": delta})
    run(models, "story_generate", "新增拍", 10, expect="changes", db_path=db_path, prompt="新增一拍，" + line)
    run(models, "story_generate", "分析入库", 10, expect="changes", db_path=db_path,
        prompt="根据本章增量自动整理场、镜、拍和其他故事节点及关联的增删改，说明原文依据。保留共享记录，不修改稿章，不将引用本身入库。",
        writing={"purpose": "organize", "episode": episode, "delta": delta,
                 "blocks": [{"paragraph": 1, "owner": owner, "md": ""}],
                 "owners": [{"key": owner, "title": "场 1", "scene": scene}]})
    run(models, "beat_summary", "摘要整理拍", 10, expect="changes", db_path=db_path, summary=line)
    run(models, "story_seed", "一句话创建", 10, expect="openings", kind="novel", prompt="一个钟表匠在时间暂停的城市寻找女儿")


def main():
    parser = argparse.ArgumentParser(description="真实模型计时，产生 API 费用，输出到独立临时目录")
    parser.add_argument("source", type=Path, help="文本、视频或已有故事库的路径")
    parser.add_argument("--kind", choices=["small", "large", "video", "db"], default="small")
    parser.add_argument("--interactive", action="store_true", help="用首场测试六项交互任务")
    parser.add_argument("--production", action="store_true", help="继续测编排、三章渲染、模板抽象和实例化")
    args = parser.parse_args()
    source = args.source.expanduser().resolve(strict=True)
    models = {"llm": dict(provider="deepseek", model=os.environ["DEEPSEEK_MODEL"],
                          apiKey=os.environ["DEEPSEEK_API_KEY"], baseUrl=os.environ["DEEPSEEK_BASE_URL"])}
    root = Path(tempfile.mkdtemp(prefix="story-jobs-"))
    print(root, flush=True)
    db = root / "story.db"
    if args.kind == "db":
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as src, closing(sqlite3.connect(db)) as dst:
            src.backup(dst)
    else:
        video = args.kind == "video"
        if video:
            models["vlm"] = dict(provider="glm", model=os.environ["GLM_MODEL"],
                                 apiKey=os.environ["GLM_API_KEY"], baseUrl=DEFAULT_BASE_URL)
        run(models, "build_video" if video else "build_text", source.name, 120 if args.kind == "small" else 300,
            expect="shots" if video else "counts", source=str(source), db_path=str(db), work_dir=str(root / "work"))
    print(check_db(db, source if args.kind in ("small", "large") else None), flush=True)
    if args.interactive:
        interactive(models, str(db))
    if args.production:
        template = str(root / "template.db")
        run(models, "template", "模板抽象", 180, expect="beat_count", db_path=str(db), out_db=template)
        instance = root / "instance.db"
        run(models, "template", "模板实例化", 180, expect="counts", action="instantiate", template_db=template,
            prompt="用深海城市遭遇海底火山爆发的设定创作新故事。", out_db=str(instance))
        print(check_db(instance), flush=True)
        plan = run(models, "arrange", "编排", 180, expect="episode_count", db_path=str(db),
                   prompt="整理为三章小说，保留核心情节和结局。", episode_count=3)
        rendered = run(models, "render", "渲染", 180, expect="files", db_path=str(db),
                       manuscript_ids=[plan["manuscript_id"]], prompt="每章约1000字，突出人物的情感转折。",
                       out_dir=str(root / "render"))
        if len(rendered["files"]) < plan["episode_count"] or any(not Path(f).stat().st_size for f in rendered["files"]):
            raise ValueError("渲染产物缺失或为空")


if __name__ == "__main__":
    main()
