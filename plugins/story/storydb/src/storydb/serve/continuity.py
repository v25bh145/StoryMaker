"""Run a read-only continuity review and provide clickable evidence."""
from __future__ import annotations

from contextlib import closing
import sqlite3
from pathlib import Path

from ..db.database import StoryDB, open_db
from ..errors import LLMError, LLMOutputError
from ..extract.runner import TaskRunner, is_length_error
from ..prompts import PromptRegistry
from ..types import BuildOptions
from . import data, memory, observe

RULES = ("cause_after_effect", "missing_reveal_beat", "duplicate_payoff", "payoff_before_plant", "payoff_without_plant")


def rule_issues(db) -> list[dict]:
    placeholders = ", ".join("?" for _ in RULES)
    return [dict(row) for row in db.execute(
        f"SELECT * FROM v_review_queue WHERE issue IN ({placeholders}) ORDER BY source,target_id,issue", RULES,
    )]


def new_issues(db, baseline) -> list[dict]:
    seen = {(row["issue"], row["source"], row["target_id"], row["detail"]) for row in baseline}
    return [row for row in rule_issues(db) if (row["issue"], row["source"], row["target_id"], row["detail"]) not in seen]


def analyze(job: dict, *, llm=None) -> dict:
    path = Path(job["dbPath"]).resolve()
    observe.emit_phase("读取故事和连续性记录")
    with open_db(path, readonly=True) as source, closing(sqlite3.connect(":memory:")) as snapshot:
        source.connection.backup(snapshot)
        snapshot.row_factory = sqlite3.Row
        db = StoryDB(snapshot, path, readonly=True)
        revision = data.revision(db)
        issues = rule_issues(db)
        beats = [dict(row) for row in db.execute(
            "SELECT id,ordinal,title,substr(summary,1,800) AS summary,story_time_order,pov_entity_id "
            "FROM T2_1_beat ORDER BY ordinal"
        )]
        if not beats or llm is None:
            warnings = ["未配置文本模型，本次只执行数据库规则校验。"] if beats and llm is None else []
            return {"issues": issues, "findings": [], "revision": revision, "warnings": warnings}
        runner = TaskRunner(llm, PromptRegistry(), BuildOptions())
        warnings = []
        findings = {}
        batch_size = 10
        total = len(beats)
        reviewed = 0

        def check(start: int, end: int) -> None:
            nonlocal reviewed
            batch = beats[start:end]
            ids = {row["id"] for row in batch}
            observe.emit_phase("检查故事连续性", done=reviewed, total=total, note=f"第 {batch[0]['ordinal']}–{batch[-1]['ordinal']} 拍")
            places = ",".join("?" for _ in ids)
            context = memory.build(db, {"memory": {"beatId": batch[-1]["id"], "view": "objective"}})
            focus_memory = [entry for entry in context["entries"] if entry["type"] != "beat"]
            terms = (*sorted(ids), *sorted(ids))
            relations = [dict(row) for row in db.execute(
                f"SELECT * FROM T2_3_beat_edge WHERE from_beat_id IN ({places}) OR to_beat_id IN ({places})", terms,
            )]
            known = [dict(row) for row in db.execute(
                f"""SELECT k.entity_id,k.fact_id,k.since_beat_id,k.state, e.name AS character,
                            substr(f.statement,1,250) AS statement, f.reader_reveal_beat_id,b.ordinal AS since_ordinal
                     FROM T2_6_knowledge k JOIN T1_2_entity e ON e.id=k.entity_id JOIN T2_5_fact f ON f.id=k.fact_id
                     JOIN T2_1_beat b ON b.id=k.since_beat_id
                     WHERE k.since_beat_id IN ({places}) OR k.entity_id IN (
                         SELECT p.entity_id FROM T2_2_beat_entity p WHERE p.beat_id IN ({places})
                     )
                     ORDER BY (k.since_beat_id IN ({places})) DESC,
                              ABS(b.ordinal - ?), k.id LIMIT 60""", (*terms, *sorted(ids), batch[-1]["ordinal"]),
            )]
            foreshadows = [dict(row) for row in db.execute(
                f"""SELECT f.subject,x.status,x.beat_id,b.ordinal,substr(x.description,1,250) AS description
                    FROM T2_8_foreshadow_beat x JOIN T2_4_foreshadow f ON f.id=x.foreshadow_id
                    JOIN T2_1_beat b ON b.id=x.beat_id
                    WHERE x.foreshadow_id IN (SELECT foreshadow_id FROM T2_8_foreshadow_beat WHERE beat_id IN ({places}))
                    ORDER BY b.ordinal""", tuple(sorted(ids)),
            )]
            evidence = ids | {row["since_beat_id"] for row in known}
            evidence.update(row["beat_id"] for row in foreshadows)
            evidence.update(row["reader_reveal_beat_id"] for row in known if row["reader_reveal_beat_id"] > 0)
            evidence.update(row[name] for row in relations for name in ("from_beat_id", "to_beat_id"))
            evidence.update(row["id"] for row in beats[max(0, start - 12):start])
            examples = [row for row in beats if row["id"] in evidence and row["id"] not in ids]
            evidence = ids | {row["id"] for row in examples}

            def validate(value):
                for item in value["findings"]:
                    if item["beatId"] not in ids or not set(item["evidenceBeatIds"]) <= evidence:
                        raise ValueError("校验发现必须使用当前批次和证据拍中的编号")

            try:
                result = runner.run("continuity.review", {
                    "待检查拍": batch, "证据拍": examples, "故事记忆": focus_memory,
                    "因果边": relations, "人物认知": known, "伏笔事件": foreshadows,
                    **({"检查重点": job["args"]["prompt"]} if job.get("args", {}).get("prompt") else {}),
                }, validate=validate, include_schema_requirements=True, retry_truncated=False)
            except LLMError as exc:
                if is_length_error(exc) and end - start > 1:
                    middle = (start + end) // 2
                    check(start, middle)
                    check(middle, end)
                    return
                if not isinstance(exc, LLMOutputError) and not is_length_error(exc):
                    raise
                warnings.append(f"第 {batch[0]['ordinal']}–{batch[-1]['ordinal']} 拍的 AI 结果未通过校验：{exc}")
                reviewed += len(batch)
                return
            reviewed += len(batch)
            for item in result["findings"]:
                key = (item["kind"], item["beatId"], tuple(sorted(item["evidenceBeatIds"])))
                findings.setdefault(key, item)
        for start in range(0, total, batch_size):
            try:
                check(start, min(start + batch_size, total))
            except LLMError as exc:
                warnings.append(f"AI 校验在第 {beats[start]['ordinal']} 拍所在批次中断：{exc}")
                break
        observe.emit_phase("校验完成" if not warnings else "校验结束，部分 AI 结果不可用", done=reviewed, total=total)
        return {"issues": issues, "findings": list(findings.values()), "revision": revision, "warnings": warnings}
