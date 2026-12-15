"""把一集新视频并进已有故事库。

流程（与 docs/14 一致）：

1. 用 ``sqlite3.Connection.backup`` 把目标库复制成 ``work.db``；
2. 用 ``build_video_story`` 把新一集写成独立的 ``new.db``；
3. 在 ``work.db`` 上做实体合并，再按自然键导入其余域；
4. 复制 episode/scene/shot/scene_beat；
5. FK / integrity 校验通过后 checkpoint + 原子替换；
6. 合并计划与报告落在 ``.merge/<timestamp>/``。

所有 LLM 调用都通过 ``TaskRunner``，失败时回退到确定性规则；实体、7 个设定域
、manuscript 总结各有合并方案 task（7 个设定域分别是 ``video.merge_<domain>``），未匹配的新行按自然键/新增复制。
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3
import time
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

from ..audit import audit
from ..db.database import SCHEMA_VERSION, open_db
from ..errors import MergeError, MergeValidationError, StoryDBError
from ..extract.journal import CallJournal
from ..extract.runner import TaskRunner
from ..llm import LLM
from ..prompts import PromptRegistry
from ..types import (
    AddEpisodeOptions,
    MergeResult,
    PassOptions,
    VideoBuildOptions,
    VideoBuildResult,
    Warning,
)
from ..video.pipeline import run_video_pipeline
from ..serve import observe
from .plans import TimelinePlan, plan_merge

logger = logging.getLogger("storydb.merge")

_TEXT_SUFFIX = " → "


# --------------------------------------------------------------------------- helpers


def _now() -> str:
    return datetime.now().strftime("%Y%m%dT%H%M%S")


def _text(old: Any, new: Any, *, chain: bool = False) -> str | None:
    """合并两段文本：新为空保留旧，旧为空用新，冲突时默认取更长。"""
    a = str(old).strip() if old is not None else ""
    b = str(new).strip() if new is not None else ""
    if not b:
        return a or None
    if not a or a == b:
        return b
    if chain and b not in a:
        return f"{a}{_TEXT_SUFFIX}{b}"
    return b if len(b) > len(a) else a


def _insert(conn: sqlite3.Connection, table: str, fields: Mapping[str, Any]) -> int:
    columns = list(fields)
    placeholders = ", ".join("?" for _ in columns)
    sql = f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({placeholders})"
    cursor = conn.execute(sql, tuple(fields[column] for column in columns))
    return int(cursor.lastrowid or 0)


def _update(
    conn: sqlite3.Connection,
    table: str,
    row_id: int,
    fields: Mapping[str, Any],
    *,
    key: str = "id",
) -> None:
    if not fields:
        return
    assignments = ", ".join(f"{column} = ?" for column in fields)
    conn.execute(
        f"UPDATE {table} SET {assignments} WHERE {key} = ?",
        tuple(fields.values()) + (row_id,),
    )


def _rows(conn: sqlite3.Connection, sql: str, parameters: Sequence[Any] = ()) -> list[sqlite3.Row]:
    conn.row_factory = sqlite3.Row
    return list(conn.execute(sql, tuple(parameters)))


def _scalar(conn: sqlite3.Connection, sql: str, parameters: Sequence[Any] = ()) -> Any:
    row = conn.execute(sql, tuple(parameters)).fetchone()
    return None if row is None else row[0]


def _norm(value: Any) -> str:
    return "".join(str(value or "").split()).casefold()


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    return bool(_scalar(conn, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)))


# --------------------------------------------------------------------------- entry


def add_episode(
    source: str | Path,
    db_path: str | Path,
    manuscript_id: int,
    *,
    llm: LLM | None = None,
    vlm: object | None = None,
    prompts: PromptRegistry | None = None,
    options: AddEpisodeOptions | None = None,
) -> MergeResult:
    """把 ``source`` 这一集并进 ``db_path`` 的 ``manuscript_id``。"""
    started = time.monotonic()
    options = options or AddEpisodeOptions()
    target = Path(db_path).expanduser().resolve()
    source_path = Path(source).expanduser().resolve()
    if not target.exists():
        raise MergeError("目标 DB 不存在", details={"path": str(target)})
    if not source_path.exists():
        raise MergeError("视频不存在", details={"path": str(source_path)})

    with open_db(target, readonly=True) as read_db:
        version = _scalar(read_db.connection, "PRAGMA user_version")
        if int(version or 0) != SCHEMA_VERSION:
            raise MergeError(
                "目标 DB 不是 v22；请先迁移或重建",
                details={"expected": SCHEMA_VERSION, "actual": version, "path": str(target)},
            )
        manuscript = read_db.connection.execute(
            "SELECT * FROM T3_5_manuscript WHERE id = ?", (int(manuscript_id),)
        ).fetchone()
        if manuscript is None:
            raise MergeError("manuscript 不存在", details={"manuscript_id": manuscript_id})
        if manuscript["form"] != "script":
            raise MergeError(
                "video_add_episode 只接受 form='script' 的 manuscript",
                details={"manuscript_id": manuscript_id, "form": manuscript["form"]},
            )
        episode_no = options.episode_no
        if episode_no is None:
            episode_no = int(
                _scalar(
                    read_db.connection,
                    "SELECT COALESCE(MAX(no), 0) + 1 FROM T3_1_episode WHERE manuscript_id = ?",
                    (int(manuscript_id),),
                )
            )
        duplicate = read_db.connection.execute(
            "SELECT 1 FROM T3_1_episode WHERE manuscript_id = ? AND no = ?",
            (int(manuscript_id), int(episode_no)),
        ).fetchone()
        if duplicate is not None:
            raise MergeError(
                "目标 manuscript 已有同集号 episode；请换号或先删除",
                details={"manuscript_id": manuscript_id, "episode_no": episode_no},
            )
        manuscript_title = manuscript["title"] or source_path.stem
        manuscript_logline = manuscript["logline"]
        manuscript_premise = manuscript["premise"]
        manuscript_theme_line = manuscript["theme_line"]

    plans_dir = _prepare_plans_dir(target)
    baseline_audit = {no: ok for no, _name, ok, _detail in audit(target)}
    work_db = plans_dir / "work.db"
    new_db = plans_dir / "new.db"
    _backup(target, work_db)

    try:
        cache_dir = (
            options.build_options.work_dir
            if options.build_options is not None and options.build_options.work_dir is not None
            else target.parent / "work" / source_path.stem
        )
        build_options = _build_options(
            options.build_options,
            episode_no=int(episode_no),
            manuscript_title=manuscript_title,
            work_dir=cache_dir,
        )
        build_result = run_video_pipeline(
            source_path,
            new_db,
            llm=llm,
            vlm=vlm,
            prompts=prompts,
            options=build_options,
            prototype=False,
        )
        observe.emit_phase("合并新章节", done=8, total=9)
        result = _merge_into(
            work=work_db,
            new=new_db,
            target=target,
            manuscript_id=int(manuscript_id),
            episode_no=int(episode_no),
            manuscript_title=manuscript_title,
            manuscript_logline=manuscript_logline,
            manuscript_premise=manuscript_premise,
            manuscript_theme_line=manuscript_theme_line,
            plans_dir=plans_dir,
            llm=llm,
            prompts=prompts,
            options=options,
            build_result=build_result,
            started=started,
            baseline_audit=baseline_audit,
        )
        if not options.keep_work_db:
            work_db.unlink(missing_ok=True)
        return result
    except BaseException:
        work_db.unlink(missing_ok=True)
        raise


def _prepare_plans_dir(target: Path) -> Path:
    root = target.parent / ".merge"
    root.mkdir(parents=True, exist_ok=True)
    stamp = _now()
    directory = root / stamp
    suffix = 1
    while directory.exists():
        suffix += 1
        directory = root / f"{stamp}-{suffix}"
    directory.mkdir(parents=True)
    return directory


def _backup(source: Path, destination: Path) -> None:
    """SQLite backup API：得到开始复制时刻的一致快照。"""
    destination.unlink(missing_ok=True)
    src = sqlite3.connect(str(source))
    dst = sqlite3.connect(str(destination))
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()


def _build_options(
    base: VideoBuildOptions | None, *, episode_no: int, manuscript_title: str, work_dir: Path
) -> VideoBuildOptions:
    if base is None:
        return VideoBuildOptions(episode_no=episode_no, manuscript_title=manuscript_title, work_dir=work_dir)
    return replace(base, episode_no=episode_no, manuscript_title=manuscript_title, work_dir=work_dir)


# --------------------------------------------------------------------------- merge


def _merge_into(
    *,
    work: Path,
    new: Path,
    target: Path,
    manuscript_id: int,
    episode_no: int,
    manuscript_title: str,
    manuscript_logline: str | None,
    manuscript_premise: str | None,
    manuscript_theme_line: str | None,
    plans_dir: Path,
    llm: LLM | None,
    prompts: PromptRegistry | None,
    options: AddEpisodeOptions,
    build_result: VideoBuildResult,
    started: float,
    baseline_audit: Mapping[int, bool] | None = None,
) -> MergeResult:
    db = open_db(work)
    conn = db.connection
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("BEGIN IMMEDIATE")
    try:
        new_conn = sqlite3.connect(str(new))
        new_conn.row_factory = sqlite3.Row
        try:
            runner = _make_runner(llm, prompts, plans_dir, options)
            entity_map, entity_plan = _merge_entities(conn, new_conn, runner)
            id_maps: dict[str, dict[int, int]] = {"entity": entity_map}
            applied: dict[str, int] = {"entity": len(entity_map)}
            conflicts: list[str] = []
            timeline_plan, domain_plans = plan_merge(runner, conn, new_conn)

            timeline_map = _merge_timelines(conn, new_conn, timeline_plan)
            id_maps["timeline"] = timeline_map
            applied["timeline"] = len(timeline_map)

            beat_map = _merge_beats(conn, new_conn, timeline_map, entity_map)
            id_maps["beat"] = beat_map
            applied["beat"] = len(beat_map)

            applied["beat_entity"] = _merge_beat_entities(conn, new_conn, beat_map, entity_map)
            applied["beat_edge"] = _merge_beat_edges(conn, new_conn, beat_map)
            applied["state_change"] = _merge_state_changes(conn, new_conn, beat_map, entity_map)

            alias_map = _merge_aliases(conn, new_conn, entity_map, domain_plans["alias"].matches)
            id_maps["alias"] = alias_map
            applied["alias"] = len(alias_map)
            applied["alias_beat"] = _merge_alias_beats(
                conn, new_conn, alias_map, beat_map, conflicts=conflicts
            )

            relation_map = _merge_relations(conn, new_conn, entity_map, domain_plans["relation"].matches)
            id_maps["relation"] = relation_map
            applied["relation"] = len(relation_map)
            applied["relation_beat"] = _merge_relation_beats(
                conn, new_conn, relation_map, beat_map, conflicts=conflicts
            )

            fact_map = _merge_facts(conn, new_conn, entity_map, beat_map, domain_plans["fact"].matches)
            id_maps["fact"] = fact_map
            applied["fact"] = len(fact_map)
            applied["knowledge"] = _merge_knowledge(conn, new_conn, fact_map, entity_map, beat_map)
            applied["world_rule"] = _merge_world_rules(conn, new_conn)

            plotline_map = _merge_plotlines(conn, new_conn, domain_plans["plotline"].matches)
            id_maps["plotline"] = plotline_map
            applied["plotline"] = len(plotline_map)
            applied["beat_plotline"] = _merge_beat_plotlines(conn, new_conn, beat_map, plotline_map)

            theme_map = _merge_themes(conn, new_conn, domain_plans["theme"].matches)
            id_maps["theme"] = theme_map
            applied["theme"] = len(theme_map)

            foreshadow_map = _merge_foreshadows(conn, new_conn, domain_plans["foreshadow"].matches)
            id_maps["foreshadow"] = foreshadow_map
            applied["foreshadow"] = len(foreshadow_map)
            applied["foreshadow_beat"] = _merge_foreshadow_beats(
                conn, new_conn, foreshadow_map, beat_map, conflicts=conflicts
            )

            _merge_manuscript_summary(
                conn,
                manuscript_id,
                manuscript_logline,
                manuscript_premise,
                manuscript_theme_line,
                new_conn,
                runner,
            )

            episode_id = _merge_episode(conn, new_conn, manuscript_id, episode_no)
            scene_map, shot_count = _merge_scenes(conn, new_conn, episode_id, manuscript_id, entity_map)
            applied["scene"] = len(scene_map)
            applied["shot"] = shot_count
            applied["scene_beat"] = _merge_scene_beats(conn, new_conn, scene_map, beat_map)

            _merge_meta(conn, new_conn)

            validation = _validate(conn)
            if validation.get("foreign_key_check") not in ("ok", "0", ""):
                raise MergeValidationError(
                    "合并后 FK 校验失败", details={"foreign_key_check": validation["foreign_key_check"]}
                )
            if validation.get("integrity_check") != "ok":
                raise MergeValidationError(
                    "合并后 integrity 校验失败", details={"integrity_check": validation["integrity_check"]}
                )
            conn.commit()
            if baseline_audit is not None:
                current_audit = {no: ok for no, _name, ok, _detail in audit(work)}
                new_failures = [
                    no
                    for no, ok in current_audit.items()
                    if not ok and baseline_audit.get(no, True)
                ]
                if new_failures:
                    raise MergeValidationError(
                        "合并后 audit 新增失败项",
                        details={"checks": new_failures},
                    )
                validation["audit_new_failures"] = "none"
        finally:
            new_conn.close()
    except BaseException:
        conn.rollback()
        raise
    finally:
        db.close()

    _checkpoint(work)
    target.parent.mkdir(parents=True, exist_ok=True)
    observe.begin_commit(str(target))
    os.replace(work, target)

    elapsed = time.monotonic() - started
    plan = {
        "entities": entity_plan,
        "timeline": timeline_plan.as_dict() if timeline_plan is not None else None,
        "domains": {name: domain_plan.as_dict() for name, domain_plan in domain_plans.items()},
        "id_maps": id_maps,
        "applied": applied,
        "build": {
            "db_path": str(build_result.db_path),
            "manuscript_id": build_result.manuscript_id,
            "episode_id": build_result.episode_id,
            "episode_no": episode_no,
            "scenes": build_result.scenes,
            "shots": build_result.shots,
            "beats": build_result.beats,
            "entities": build_result.entities,
        },
        "validation": validation,
        "conflicts": conflicts,
    }
    plan_path = plans_dir / "plan.json"
    plan_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")

    report = {
        "db_path": str(target),
        "manuscript_id": manuscript_id,
        "episode_id": episode_id,
        "episode_no": episode_no,
        "new_db_path": str(new),
        "plans_dir": str(plans_dir),
        "applied": applied,
        "conflicts": conflicts,
        "validation": validation,
        "warnings": [warning.to_dict() for warning in build_result.warnings],
        "elapsed_sec": elapsed,
    }
    report_path = plans_dir / "report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    warnings = tuple(build_result.warnings)
    return MergeResult(
        db_path=target,
        manuscript_id=manuscript_id,
        episode_id=episode_id,
        episode_no=episode_no,
        new_db_path=new,
        plans_dir=plans_dir,
        report_path=report_path,
        entity_map=entity_map,
        id_maps=id_maps,
        applied=applied,
        conflicts=tuple(conflicts),
        warnings=warnings,
        validation=validation,
        elapsed_sec=elapsed,
    )


def _checkpoint(path: Path) -> None:
    conn = sqlite3.connect(str(path))
    try:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        conn.commit()
    finally:
        conn.close()
    for suffix in ("-wal", "-shm"):
        Path(str(path) + suffix).unlink(missing_ok=True)


# --------------------------------------------------------------------------- entities


def _make_runner(
    llm: LLM | None, prompts: PromptRegistry | None, plans_dir: Path, options: AddEpisodeOptions
) -> TaskRunner | None:
    if llm is None:
        return None
    registry = prompts or PromptRegistry()
    journal = CallJournal(plans_dir / "calls")
    return TaskRunner(
        llm=llm,
        prompts=registry,
        options=PassOptions(work_dir=plans_dir / "calls", reuse_cache=True),
        journal=journal,
    )


def _entity_catalog(conn: sqlite3.Connection, *, new: bool) -> list[dict[str, Any]]:
    aliases: dict[int, list[dict[str, Any]]] = {}
    for row in _rows(conn, "SELECT target_entity_id AS target, alias, type FROM T1_3_alias"):
        aliases.setdefault(int(row["target"]), []).append(
            {"alias": row["alias"], "type": row["type"]}
        )
    catalog: list[dict[str, Any]] = []
    for row in _rows(
        conn,
        "SELECT id, kind, name, description, importance, original FROM T1_2_entity ORDER BY id",
    ):
        catalog.append(
            {
                "id": int(row["id"]),
                "kind": row["kind"],
                "name": row["name"],
                "description": row["description"],
                "importance": int(row["importance"]),
                "original": int(row["original"]),
                "aliases": aliases.get(int(row["id"]), []),
            }
        )
    return catalog


def _merge_entities(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    runner: TaskRunner | None,
) -> tuple[dict[int, int], dict[str, Any]]:
    old = _entity_catalog(conn, new=False)
    incoming = _entity_catalog(new_conn, new=True)
    matches: dict[int, int] = {}
    reasons: dict[int, str] = {}
    if runner is not None and old and incoming:
        try:
            matched = _llm_matches(runner, old, incoming)
            matches = matched
        except StoryDBError as exc:  # prompt 缺失 / LLM 失败：回退
            logger.warning("entity merge LLM failed, fallback: %s", exc)

    incoming_by_id = {entity["id"]: entity for entity in incoming}
    old_by_id = {entity["id"]: entity for entity in old}
    # LLM 仍可能把「同一年龄段/同一类配角」当成同一人；只保留有名字/别名证据的匹配。
    matches = {
        new_id: old_id
        for new_id, old_id in matches.items()
        if _has_name_evidence(old_by_id[old_id], incoming_by_id[new_id])
    }
    old_by_key = {(entity["kind"], _norm(entity["name"])): entity["id"] for entity in old}
    alias_index: dict[str, int] = {}
    for entity in old:
        for alias in entity["aliases"]:
            alias_index.setdefault(_norm(alias["alias"]), entity["id"])

    entity_map: dict[int, int] = {}
    inserted: list[int] = []
    for entity in incoming:
        new_id = entity["id"]
        old_id = matches.get(new_id)
        if old_id is not None and old_id not in old_by_id:
            old_id = None
        if old_id is None:
            old_id = old_by_key.get((entity["kind"], _norm(entity["name"])))
        if old_id is None:
            candidate = alias_index.get(_norm(entity["name"]))
            if candidate is not None and old_by_id[candidate]["kind"] == entity["kind"]:
                old_id = candidate
        if old_id is None:
            entity_map[new_id] = _insert(
                conn,
                "T1_2_entity",
                {
                    "kind": entity["kind"],
                    "name": entity["name"],
                    "description": entity["description"],
                    "importance": entity["importance"],
                    "original": int(entity["original"]),
                },
            )
            inserted.append(new_id)
        else:
            entity_map[new_id] = old_id
            current = old_by_id[old_id]
            _update(
                conn,
                "T1_2_entity",
                old_id,
                {
                    "description": _text(current["description"], entity["description"]),
                    "importance": max(int(current["importance"]), int(entity["importance"])),
                    "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                },
            )
            reasons[new_id] = "merged"

    # profile：实体映射完整后再合并 FK 字段
    for entity in incoming:
        new_id = entity["id"]
        target_id = entity_map[new_id]
        _merge_profile(conn, new_conn, entity["kind"], new_id, target_id, entity_map)

    plan = {
        "old_count": len(old),
        "new_count": len(incoming),
        "matches": [
            {
                "new_id": entity["id"],
                "new_name": entity["name"],
                "old_id": entity_map[entity["id"]],
                "old_name": old_by_id[entity_map[entity["id"]]]["name"]
                if entity_map[entity["id"]] in old_by_id
                else entity["name"],
                "reason": reasons.get(entity["id"], "inserted"),
            }
            for entity in incoming
        ],
        "inserted": inserted,
    }
    return entity_map, plan


def _has_name_evidence(old: Mapping[str, Any], new: Mapping[str, Any]) -> bool:
    old_name = _norm(old.get("name"))
    new_name = _norm(new.get("name"))
    if old_name and new_name:
        if old_name == new_name:
            return True
        if len(old_name) >= 2 and len(new_name) >= 2 and (old_name in new_name or new_name in old_name):
            return True
    # 旧库的 nickname 常是抽取噪声（例如把「老者」挂到春草娘名下），
    # 不能当作同一实体的证据；只有称谓/身份型别名参与匹配。
    trustworthy = {"formal", "intimate", "kinship", "official", "title", "screen_name", "pen_name", "code_name"}
    old_aliases = {
        _norm(alias["alias"])
        for alias in old.get("aliases", [])
        if alias.get("type") in trustworthy
    }
    new_aliases = {_norm(alias["alias"]) for alias in new.get("aliases", [])}
    return bool(old_aliases & new_aliases)


def _llm_matches(
    runner: TaskRunner, old: list[dict[str, Any]], incoming: list[dict[str, Any]]
) -> dict[int, int]:
    new_ids = {entity["id"] for entity in incoming}
    new_by_id = {entity["id"]: entity for entity in incoming}
    old_by_id = {entity["id"]: entity for entity in old}

    def validate(data: dict[str, Any]) -> None:
        seen: set[int] = set()
        for item in data.get("matches", []):
            raw_new_id = item.get("new_id")
            if raw_new_id is None:
                continue
            new_id = int(raw_new_id)
            if new_id not in new_ids:
                raise ValueError(f"未知 new_id {new_id}")
            if new_id in seen:
                continue
            seen.add(new_id)
            old_id = item.get("old_id")
            if old_id is not None:
                old_id = int(old_id)
                if old_id not in old_by_id:
                    raise ValueError(f"未知 old_id {old_id}")
                if old_by_id[old_id]["kind"] != new_by_id[new_id]["kind"]:
                    raise ValueError(f"new_id {new_id} 与 old_id {old_id} kind 不同")

    data = runner.run(
        "video.merge_entities",
        {"old": old, "new": incoming},
        scope="entities",
        validate=validate,
    )
    result: dict[int, int] = {}
    for item in data.get("matches", []):
        if item.get("new_id") is None or item.get("old_id") is None:
            continue
        new_id = int(item["new_id"])
        result.setdefault(new_id, int(item["old_id"]))
    return result


def _merge_profile(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    kind: str,
    new_id: int,
    target_id: int,
    entity_map: Mapping[int, int],
) -> None:
    table = {
        "character": "T1_4_character_profile",
        "location": "T1_5_location_profile",
        "faction": "T1_6_faction_profile",
    }.get(kind)
    if table is None:
        return
    incoming = new_conn.execute(f"SELECT * FROM {table} WHERE entity_id = ?", (new_id,)).fetchone()
    if incoming is None:
        return
    current = conn.execute(f"SELECT * FROM {table} WHERE entity_id = ?", (target_id,)).fetchone()
    if current is None:
        return
    fields: dict[str, Any] = {}
    if kind == "character":
        for column in ("role", "occupation", "identity", "appearance"):
            fields[column] = _text(current[column], incoming[column], chain=True)
        fields["true_identity"] = _text(current["true_identity"], incoming["true_identity"])
        fields["arc_start"] = current["arc_start"] or incoming["arc_start"]
        fields["arc_end"] = incoming["arc_end"] or current["arc_end"]
        for column in ("want", "need", "wound", "lie", "voice", "verbal_tics", "backstory"):
            fields[column] = _text(current[column], incoming[column])
    elif kind == "location":
        fields["parent_id"] = entity_map.get(incoming["parent_id"], incoming["parent_id"]) if incoming["parent_id"] else current["parent_id"]
        fields["kind"] = current["kind"] or incoming["kind"]
        for column in ("geography", "atmosphere", "rules_note"):
            fields[column] = _text(current[column], incoming[column])
    else:
        fields["leader_entity_id"] = (
            entity_map.get(incoming["leader_entity_id"], incoming["leader_entity_id"])
            if incoming["leader_entity_id"]
            else current["leader_entity_id"]
        )
        fields["territory_entity_id"] = (
            entity_map.get(incoming["territory_entity_id"], incoming["territory_entity_id"])
            if incoming["territory_entity_id"]
            else current["territory_entity_id"]
        )
        for column in ("goal", "resources", "ideology", "rules_text"):
            fields[column] = _text(current[column], incoming[column])
    _update(conn, table, target_id, fields, key="entity_id")


# --------------------------------------------------------------------------- timeline / beat


_TIMELINE_KIND_RANK = {
    "main": 0,
    "reincarnation": 1,
    "flashback": 2,
    "dream": 3,
    "parallel": 4,
    "simulation": 5,
}


def _renumber_timelines(conn: sqlite3.Connection) -> None:
    rows = _rows(conn, "SELECT id, kind, ordinal FROM T1_1_timeline")
    rows.sort(
        key=lambda row: (
            _TIMELINE_KIND_RANK.get(str(row["kind"]), 9),
            int(row["ordinal"]),
            int(row["id"]),
        )
    )
    for ordinal, row in enumerate(rows):
        conn.execute(
            "UPDATE T1_1_timeline SET ordinal = ? WHERE id = ?",
            (ordinal, int(row["id"])),
        )


def _merge_timelines_fallback(
    conn: sqlite3.Connection, new_conn: sqlite3.Connection
) -> dict[int, int]:
    """没有可用层计划时的确定性回退：按 name 合并，其余追加到末尾。"""
    mapping: dict[int, int] = {}
    next_ordinal = int(_scalar(conn, "SELECT COALESCE(MAX(ordinal), -1) FROM T1_1_timeline") or -1) + 1
    for row in _rows(new_conn, "SELECT * FROM T1_1_timeline ORDER BY id"):
        existing = conn.execute(
            "SELECT id, description FROM T1_1_timeline WHERE name = ?", (row["name"],)
        ).fetchone()
        if existing is not None:
            mapping[int(row["id"])] = int(existing["id"])
            merged = _text(existing["description"], row["description"], chain=True)
            if merged != existing["description"]:
                conn.execute(
                    "UPDATE T1_1_timeline SET description = ? WHERE id = ?",
                    (merged, int(existing["id"])),
                )
            continue
        mapping[int(row["id"])] = _insert(
            conn,
            "T1_1_timeline",
            {
                "name": row["name"],
                "kind": row["kind"],
                "ordinal": next_ordinal,
                "description": row["description"],
            },
        )
        next_ordinal += 1
    return mapping


def _unique_timeline_name(
    conn: sqlite3.Connection, preferred: str, *, exclude_id: int | None = None
) -> str:
    candidate = preferred
    suffix = 2
    while True:
        if exclude_id is None:
            row = conn.execute(
                "SELECT 1 FROM T1_1_timeline WHERE name = ?", (candidate,)
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT 1 FROM T1_1_timeline WHERE name = ? AND id <> ?",
                (candidate, exclude_id),
            ).fetchone()
        if row is None:
            return candidate
        candidate = f"{preferred}（{suffix}）"
        suffix += 1


def _merge_timelines(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    plan: TimelinePlan | None = None,
) -> dict[int, int]:
    if plan is None:
        mapping = _merge_timelines_fallback(conn, new_conn)
        _renumber_timelines(conn)
        return mapping

    old_rows = {int(row["id"]): row for row in _rows(conn, "SELECT * FROM T1_1_timeline")}
    new_rows = {int(row["id"]): row for row in _rows(new_conn, "SELECT * FROM T1_1_timeline")}
    mapping: dict[int, int] = {}
    for layer in plan.layers:
        old_members = [
            member_id
            for side, member_id in layer.members
            if side == "old" and member_id in old_rows
        ]
        new_members = [
            member_id
            for side, member_id in layer.members
            if side == "new" and member_id in new_rows
        ]
        if not old_members and not new_members:
            continue
        if old_members:
            canonical = min(old_members)
            merged_description: str | None = None
            for member_id in sorted(old_members):
                merged_description = _text(
                    merged_description, old_rows[member_id]["description"], chain=True
                )
            for member_id in sorted(new_members):
                merged_description = _text(
                    merged_description, new_rows[member_id]["description"], chain=True
                )
            conn.execute(
                "UPDATE T1_1_timeline SET ordinal = ?, description = ? WHERE id = ?",
                (layer.ordinal, merged_description, canonical),
            )
            for duplicate in sorted(old_members):
                if duplicate == canonical:
                    continue
                conn.execute(
                    "UPDATE T2_1_beat SET timeline_id = ? WHERE timeline_id = ?",
                    (canonical, duplicate),
                )
                conn.execute("DELETE FROM T1_1_timeline WHERE id = ?", (duplicate,))
            if layer.name and (new_members or len(old_members) > 1):
                conn.execute(
                    "UPDATE T1_1_timeline SET name = ? WHERE id = ?",
                    (_unique_timeline_name(conn, layer.name, exclude_id=canonical), canonical),
                )
            for new_id in new_members:
                mapping[new_id] = canonical
            continue

        first = min(new_members)
        first_row = new_rows[first]
        merged_description = None
        for new_id in sorted(new_members):
            merged_description = _text(
                merged_description, new_rows[new_id]["description"], chain=True
            )
        canonical = _insert(
            conn,
            "T1_1_timeline",
            {
                "name": _unique_timeline_name(conn, first_row["name"]),
                "kind": first_row["kind"],
                "ordinal": layer.ordinal,
                "description": merged_description,
            },
        )
        for new_id in new_members:
            mapping[new_id] = canonical
    return mapping


def _merge_beats(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    timeline_map: Mapping[int, int],
    entity_map: Mapping[int, int],
) -> dict[int, int]:
    offset = int(_scalar(conn, "SELECT COALESCE(MAX(ordinal), 0) FROM T2_1_beat") or 0)
    mapping: dict[int, int] = {}
    for index, row in enumerate(_rows(new_conn, "SELECT * FROM T2_1_beat ORDER BY ordinal, id"), start=1):
        mapping[int(row["id"])] = _insert(
            conn,
            "T2_1_beat",
            {
                "timeline_id": timeline_map.get(row["timeline_id"], row["timeline_id"]),
                "ordinal": offset + index,
                "title": row["title"],
                "summary": row["summary"],
                "function_tag": row["function_tag"],
                "goal": row["goal"],
                "obstacle": row["obstacle"],
                "outcome": row["outcome"],
                "value_from": row["value_from"],
                "value_to": row["value_to"],
                "emotion": row["emotion"],
                "tension": row["tension"],
                "story_time_text": row["story_time_text"],
                "story_time_order": row["story_time_order"],
                "location_entity_id": entity_map.get(row["location_entity_id"], row["location_entity_id"]),
                "pov_entity_id": entity_map.get(row["pov_entity_id"], row["pov_entity_id"]),
            },
        )
    return mapping


def _merge_beat_entities(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    beat_map: Mapping[int, int],
    entity_map: Mapping[int, int],
) -> int:
    count = 0
    for row in _rows(new_conn, "SELECT * FROM T2_2_beat_entity"):
        beat_id = beat_map.get(int(row["beat_id"]), int(row["beat_id"]))
        entity_id = entity_map.get(int(row["entity_id"]), int(row["entity_id"]))
        cursor = conn.execute(
            "INSERT OR IGNORE INTO T2_2_beat_entity (beat_id, entity_id, role, appearance, emotion)"
            " VALUES (?, ?, ?, ?, ?)",
            (beat_id, entity_id, row["role"], row["appearance"], row["emotion"]),
        )
        count += cursor.rowcount
    return count


def _merge_beat_edges(
    conn: sqlite3.Connection, new_conn: sqlite3.Connection, beat_map: Mapping[int, int]
) -> int:
    count = 0
    for row in _rows(new_conn, "SELECT * FROM T2_3_beat_edge"):
        from_id = beat_map.get(int(row["from_beat_id"]), int(row["from_beat_id"]))
        to_id = beat_map.get(int(row["to_beat_id"]), int(row["to_beat_id"]))
        existing = conn.execute(
            "SELECT id, description FROM T2_3_beat_edge WHERE from_beat_id=? AND to_beat_id=? AND kind=?",
            (from_id, to_id, row["kind"]),
        ).fetchone()
        if existing is not None:
            merged = _text(existing["description"], row["description"])
            if merged != existing["description"]:
                conn.execute(
                    "UPDATE T2_3_beat_edge SET description=? WHERE id=?",
                    (merged, int(existing["id"])),
                )
            continue
        cursor = conn.execute(
            "INSERT INTO T2_3_beat_edge (from_beat_id, to_beat_id, kind, description) VALUES (?, ?, ?, ?)",
            (from_id, to_id, row["kind"], row["description"]),
        )
        count += cursor.rowcount
    return count


def _merge_state_changes(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    beat_map: Mapping[int, int],
    entity_map: Mapping[int, int],
) -> int:
    count = 0
    for row in _rows(new_conn, "SELECT * FROM T2_7_state_change"):
        entity_id = entity_map.get(int(row["entity_id"]), int(row["entity_id"]))
        beat_id = beat_map.get(int(row["beat_id"]), int(row["beat_id"]))
        existing = conn.execute(
            "SELECT 1 FROM T2_7_state_change WHERE entity_id=? AND beat_id=? AND field=?"
            " AND IFNULL(old_value,'')=IFNULL(?,'') AND IFNULL(new_value,'')=IFNULL(?,'')",
            (entity_id, beat_id, row["field"], row["old_value"], row["new_value"]),
        ).fetchone()
        if existing is not None:
            continue
        cursor = conn.execute(
            "INSERT INTO T2_7_state_change (entity_id, beat_id, field, old_value, new_value, cause)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (entity_id, beat_id, row["field"], row["old_value"], row["new_value"], row["cause"]),
        )
        count += cursor.rowcount
    return count


# --------------------------------------------------------------------------- alias / relation


def _merge_aliases(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    entity_map: Mapping[int, int],
    matches: Mapping[int, int] | None = None,
) -> dict[int, int]:
    mapping: dict[int, int] = {}
    for row in _rows(new_conn, "SELECT * FROM T1_3_alias"):
        target = entity_map.get(int(row["target_entity_id"]), int(row["target_entity_id"]))
        source = row["from_entity_id"]
        source = entity_map.get(int(source), int(source)) if source is not None else None
        forced = (matches or {}).get(int(row["id"]))
        existing = None
        if forced is not None:
            existing = conn.execute(
                "SELECT id, target_entity_id, from_entity_id FROM T1_3_alias WHERE id = ?",
                (forced,),
            ).fetchone()
            if existing is not None and (
                int(existing["target_entity_id"]) != target
                or (existing["from_entity_id"] is not None and int(existing["from_entity_id"]) != source)
            ):
                existing = None
        if existing is None:
            existing = conn.execute(
                "SELECT id FROM T1_3_alias WHERE target_entity_id=? AND alias=?"
                " AND IFNULL(from_entity_id, -1)=IFNULL(?, -1)",
                (target, row["alias"], source),
            ).fetchone()
        if existing is None and source is None:
            existing = conn.execute(
                "SELECT id FROM T1_3_alias WHERE target_entity_id=? AND alias=? AND from_entity_id IS NULL",
                (target, row["alias"]),
            ).fetchone()
        if existing is not None:
            mapping[int(row["id"])] = int(existing["id"])
            continue
        mapping[int(row["id"])] = _insert(
            conn,
            "T1_3_alias",
            {
                "target_entity_id": target,
                "from_entity_id": source,
                "type": row["type"],
                "alias": row["alias"],
            },
        )
    return mapping


def _record_conflict(conflicts: list[str] | None, message: str) -> None:
    if conflicts is not None:
        conflicts.append(message)


def _merge_alias_beats(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    alias_map: Mapping[int, int],
    beat_map: Mapping[int, int],
    *,
    conflicts: list[str] | None = None,
) -> int:
    count = 0
    for row in _rows(new_conn, "SELECT * FROM T2_10_alias_beat ORDER BY beat_id"):
        alias_id = alias_map.get(int(row["alias_id"]), int(row["alias_id"]))
        beat_id = beat_map.get(int(row["beat_id"]), int(row["beat_id"]))
        status = row["status"]
        existing = conn.execute(
            "SELECT beat_id, description FROM T2_10_alias_beat WHERE alias_id=? AND status=?",
            (alias_id, status),
        ).fetchone()
        if existing is not None:
            old_ord = _beat_ordinal(conn, int(existing["beat_id"]))
            new_ord = _beat_ordinal(conn, beat_id)
            if (status == "start" and new_ord < old_ord) or (status == "end" and new_ord > old_ord):
                conn.execute(
                    "UPDATE T2_10_alias_beat SET beat_id=?, description=? WHERE alias_id=? AND status=?",
                    (beat_id, _text(existing["description"], row["description"]), alias_id, status),
                )
            continue
        try:
            cursor = conn.execute(
                "INSERT INTO T2_10_alias_beat (alias_id, status, beat_id, description) VALUES (?, ?, ?, ?)",
                (alias_id, status, beat_id, row["description"]),
            )
            count += cursor.rowcount
        except sqlite3.IntegrityError as exc:
            _record_conflict(
                conflicts, f"alias_beat(alias={alias_id},status={status},beat={beat_id}): {exc}"
            )
            continue
    return count


def _merge_relations(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    entity_map: Mapping[int, int],
    matches: Mapping[int, int] | None = None,
) -> dict[int, int]:
    mapping: dict[int, int] = {}
    for row in _rows(new_conn, "SELECT * FROM T1_7_relation"):
        source = entity_map.get(int(row["from_entity_id"]), int(row["from_entity_id"]))
        target = entity_map.get(int(row["to_entity_id"]), int(row["to_entity_id"]))
        forced = (matches or {}).get(int(row["id"]))
        existing = None
        if forced is not None:
            existing = conn.execute("SELECT * FROM T1_7_relation WHERE id = ?", (forced,)).fetchone()
            if existing is not None and (
                int(existing["from_entity_id"]) != source
                or int(existing["to_entity_id"]) != target
                or existing["kind"] != row["kind"]
            ):
                existing = None
        if existing is None:
            existing = conn.execute(
                "SELECT * FROM T1_7_relation WHERE from_entity_id=? AND to_entity_id=? AND kind=?"
                " AND IFNULL(label,'')=IFNULL(?,'')",
                (source, target, row["kind"], row["label"]),
            ).fetchone()
        if existing is not None:
            mapping[int(row["id"])] = int(existing["id"])
            _update(
                conn,
                "T1_7_relation",
                int(existing["id"]),
                {
                    "strength": max(int(existing["strength"]), int(row["strength"])),
                    "description": _text(existing["description"], row["description"]),
                },
            )
            continue
        mapping[int(row["id"])] = _insert(
            conn,
            "T1_7_relation",
            {
                "from_entity_id": source,
                "to_entity_id": target,
                "kind": row["kind"],
                "label": row["label"],
                "directed": row["directed"],
                "strength": row["strength"],
                "description": row["description"],
            },
        )
    return mapping


def _merge_relation_beats(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    relation_map: Mapping[int, int],
    beat_map: Mapping[int, int],
    *,
    conflicts: list[str] | None = None,
) -> int:
    count = 0
    for row in _rows(new_conn, "SELECT * FROM T2_9_relation_beat ORDER BY beat_id"):
        relation_id = relation_map.get(int(row["relation_id"]), int(row["relation_id"]))
        beat_id = beat_map.get(int(row["beat_id"]), int(row["beat_id"]))
        status = row["status"]
        if status in ("start", "end"):
            existing = conn.execute(
                "SELECT beat_id, description FROM T2_9_relation_beat WHERE relation_id=? AND status=?",
                (relation_id, status),
            ).fetchone()
            if existing is not None:
                old_ord = _beat_ordinal(conn, int(existing["beat_id"]))
                new_ord = _beat_ordinal(conn, beat_id)
                if (status == "start" and new_ord < old_ord) or (status == "end" and new_ord > old_ord):
                    conn.execute(
                        "UPDATE T2_9_relation_beat SET beat_id=?, description=? WHERE relation_id=? AND status=?",
                        (beat_id, _text(existing["description"], row["description"]), relation_id, status),
                    )
                continue
        try:
            cursor = conn.execute(
                "INSERT INTO T2_9_relation_beat (relation_id, status, beat_id, publicity, description)"
                " VALUES (?, ?, ?, ?, ?)",
                (relation_id, status, beat_id, row["publicity"], row["description"]),
            )
            count += cursor.rowcount
        except sqlite3.IntegrityError as exc:
            _record_conflict(
                conflicts, f"relation_beat(relation={relation_id},status={status},beat={beat_id}): {exc}"
            )
            continue
    return count


# --------------------------------------------------------------------------- facts / rules


def _merge_facts(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    entity_map: Mapping[int, int],
    beat_map: Mapping[int, int],
    matches: Mapping[int, int] | None = None,
) -> dict[int, int]:
    mapping: dict[int, int] = {}
    for row in _rows(new_conn, "SELECT * FROM T2_5_fact"):
        forced = (matches or {}).get(int(row["id"]))
        if forced is not None:
            existing = conn.execute(
                "SELECT id, description FROM T2_5_fact WHERE id=?", (forced,)
            ).fetchone()
        else:
            existing = conn.execute(
                "SELECT id, description FROM T2_5_fact WHERE statement=?", (row["statement"],)
            ).fetchone()
        if existing is not None:
            mapping[int(row["id"])] = int(existing["id"])
            merged = _text(existing["description"], row["description"])
            if merged != existing["description"]:
                conn.execute(
                    "UPDATE T2_5_fact SET description=? WHERE id=?", (merged, int(existing["id"]))
                )
            continue
        about = row["about_entity_id"]
        about = entity_map.get(int(about), int(about)) if about is not None else None
        reveal = int(row["reader_reveal_beat_id"])
        if reveal != -1:
            reveal = beat_map.get(reveal, reveal)
        mapping[int(row["id"])] = _insert(
            conn,
            "T2_5_fact",
            {
                "statement": row["statement"],
                "kind": row["kind"],
                "truth": row["truth"],
                "about_entity_id": about,
                "reader_reveal_beat_id": reveal,
                "importance": row["importance"],
                "description": row["description"],
            },
        )
    return mapping


def _merge_knowledge(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    fact_map: Mapping[int, int],
    entity_map: Mapping[int, int],
    beat_map: Mapping[int, int],
) -> int:
    count = 0
    rank = {"unaware": 0, "suspects": 1, "misled": 1, "knows": 2}
    for row in _rows(new_conn, "SELECT * FROM T2_6_knowledge"):
        fact_id = fact_map.get(int(row["fact_id"]), int(row["fact_id"]))
        entity_id = entity_map.get(int(row["entity_id"]), int(row["entity_id"]))
        since = beat_map.get(int(row["since_beat_id"]), int(row["since_beat_id"]))
        existing = conn.execute(
            "SELECT id, state FROM T2_6_knowledge WHERE fact_id=? AND entity_id=? AND since_beat_id=?",
            (fact_id, entity_id, since),
        ).fetchone()
        if existing is not None:
            if rank.get(row["state"], 0) > rank.get(existing["state"], 0):
                conn.execute(
                    "UPDATE T2_6_knowledge SET state=?, learned_from=?, description=? WHERE id=?",
                    (row["state"], row["learned_from"], row["description"], int(existing["id"])),
                )
            continue
        cursor = conn.execute(
            "INSERT INTO T2_6_knowledge (fact_id, entity_id, state, since_beat_id, learned_from, description)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (fact_id, entity_id, row["state"], since, row["learned_from"], row["description"]),
        )
        count += cursor.rowcount
    return count


def _merge_world_rules(conn: sqlite3.Connection, new_conn: sqlite3.Connection) -> int:
    count = 0
    for row in _rows(new_conn, "SELECT * FROM T1_8_world_rule"):
        existing = conn.execute(
            "SELECT id FROM T1_8_world_rule WHERE kind=? AND name=?", (row["kind"], row["name"])
        ).fetchone()
        if existing is not None:
            continue
        cursor = conn.execute(
            "INSERT INTO T1_8_world_rule (kind, name, statement, cost, limits, exceptions, enforcement, description)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                row["kind"],
                row["name"],
                row["statement"],
                row["cost"],
                row["limits"],
                row["exceptions"],
                row["enforcement"],
                row["description"],
            ),
        )
        count += cursor.rowcount
    return count


# --------------------------------------------------------------------------- plotline / theme / foreshadow


def _merge_plotlines(
    conn: sqlite3.Connection, new_conn: sqlite3.Connection, matches: Mapping[int, int] | None = None
) -> dict[int, int]:
    mapping: dict[int, int] = {}
    for row in _rows(new_conn, "SELECT * FROM T1_9_plotline"):
        forced = (matches or {}).get(int(row["id"]))
        if forced is not None:
            existing = conn.execute(
                "SELECT * FROM T1_9_plotline WHERE id=?", (forced,)
            ).fetchone()
        else:
            existing = conn.execute(
                "SELECT * FROM T1_9_plotline WHERE kind=? AND name=?", (row["kind"], row["name"])
            ).fetchone()
        if existing is not None:
            mapping[int(row["id"])] = int(existing["id"])
            merged = _text(existing["premise"], row["premise"])
            if merged != existing["premise"]:
                conn.execute(
                    "UPDATE T1_9_plotline SET premise=? WHERE id=?", (merged, int(existing["id"]))
                )
            continue
        mapping[int(row["id"])] = _insert(
            conn,
            "T1_9_plotline",
            {"kind": row["kind"], "name": row["name"], "premise": row["premise"]},
        )
    return mapping


def _merge_beat_plotlines(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    beat_map: Mapping[int, int],
    plotline_map: Mapping[int, int],
) -> int:
    count = 0
    for row in _rows(new_conn, "SELECT * FROM T2_11_beat_plotline"):
        cursor = conn.execute(
            "INSERT OR IGNORE INTO T2_11_beat_plotline (beat_id, plotline_id, description) VALUES (?, ?, ?)",
            (
                beat_map.get(int(row["beat_id"]), int(row["beat_id"])),
                plotline_map.get(int(row["plotline_id"]), int(row["plotline_id"])),
                row["description"],
            ),
        )
        count += cursor.rowcount
    return count


def _merge_themes(
    conn: sqlite3.Connection, new_conn: sqlite3.Connection, matches: Mapping[int, int] | None = None
) -> dict[int, int]:
    mapping: dict[int, int] = {}
    for row in _rows(new_conn, "SELECT * FROM T1_10_theme"):
        forced = (matches or {}).get(int(row["id"]))
        if forced is not None:
            existing = conn.execute(
                "SELECT * FROM T1_10_theme WHERE id=?", (forced,)
            ).fetchone()
        else:
            existing = conn.execute(
                "SELECT * FROM T1_10_theme WHERE name=?", (row["name"],)
            ).fetchone()
        if existing is not None:
            mapping[int(row["id"])] = int(existing["id"])
            _update(
                conn,
                "T1_10_theme",
                int(existing["id"]),
                {
                    "statement": _text(existing["statement"], row["statement"]),
                    "motif": _text(existing["motif"], row["motif"]),
                    "description": _text(existing["description"], row["description"]),
                },
            )
            continue
        mapping[int(row["id"])] = _insert(
            conn,
            "T1_10_theme",
            {
                "name": row["name"],
                "statement": row["statement"],
                "motif": row["motif"],
                "description": row["description"],
            },
        )
    return mapping


def _merge_foreshadows(
    conn: sqlite3.Connection, new_conn: sqlite3.Connection, matches: Mapping[int, int] | None = None
) -> dict[int, int]:
    mapping: dict[int, int] = {}
    for row in _rows(new_conn, "SELECT * FROM T2_4_foreshadow"):
        forced = (matches or {}).get(int(row["id"]))
        if forced is not None:
            existing = conn.execute(
                "SELECT * FROM T2_4_foreshadow WHERE id=?", (forced,)
            ).fetchone()
        else:
            existing = conn.execute(
                "SELECT * FROM T2_4_foreshadow WHERE subject=?", (row["subject"],)
            ).fetchone()
        if existing is not None:
            mapping[int(row["id"])] = int(existing["id"])
            _update(
                conn,
                "T2_4_foreshadow",
                int(existing["id"]),
                {
                    "importance": max(int(existing["importance"]), int(row["importance"])),
                    "description": _text(existing["description"], row["description"]),
                },
            )
            continue
        mapping[int(row["id"])] = _insert(
            conn,
            "T2_4_foreshadow",
            {
                "subject": row["subject"],
                "kind": row["kind"],
                "importance": row["importance"],
                "description": row["description"],
            },
        )
    return mapping


def _merge_foreshadow_beats(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    foreshadow_map: Mapping[int, int],
    beat_map: Mapping[int, int],
    *,
    conflicts: list[str] | None = None,
) -> int:
    count = 0
    for row in _rows(new_conn, "SELECT * FROM T2_8_foreshadow_beat ORDER BY beat_id"):
        foreshadow_id = foreshadow_map.get(int(row["foreshadow_id"]), int(row["foreshadow_id"]))
        beat_id = beat_map.get(int(row["beat_id"]), int(row["beat_id"]))
        status = row["status"]
        if status in ("planted", "paid", "subverted"):
            existing = conn.execute(
                "SELECT 1 FROM T2_8_foreshadow_beat WHERE foreshadow_id=? AND status=?",
                (foreshadow_id, status),
            ).fetchone()
            if existing is not None:
                _record_conflict(
                    conflicts,
                    f"foreshadow_beat(foreshadow={foreshadow_id},status={status}): "
                    "已存在同状态事件，新的 beat 被忽略",
                )
                continue
        try:
            cursor = conn.execute(
                "INSERT INTO T2_8_foreshadow_beat (foreshadow_id, status, beat_id, description)"
                " VALUES (?, ?, ?, ?)",
                (foreshadow_id, status, beat_id, row["description"]),
            )
            count += cursor.rowcount
        except sqlite3.IntegrityError as exc:
            _record_conflict(
                conflicts,
                f"foreshadow_beat(foreshadow={foreshadow_id},status={status},beat={beat_id}): {exc}",
            )
            continue
    return count


# --------------------------------------------------------------------------- episode / scene


def _merge_episode(
    conn: sqlite3.Connection, new_conn: sqlite3.Connection, manuscript_id: int, episode_no: int
) -> int:
    row = new_conn.execute("SELECT * FROM T3_1_episode ORDER BY id LIMIT 1").fetchone()
    if row is None:
        raise MergeError("new.db 没有 episode")
    return _insert(
        conn,
        "T3_1_episode",
        {
            "no": episode_no,
            "title": row["title"],
            "logline": row["logline"],
            "hook": row["hook"],
            "cliffhanger": row["cliffhanger"],
            "duration_sec": None,
            "word_count": 0,
            "manuscript_id": manuscript_id,
        },
    )


def _merge_scenes(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    episode_id: int,
    manuscript_id: int,
    entity_map: Mapping[int, int],
) -> tuple[dict[int, int], int]:
    scene_map: dict[int, int] = {}
    shot_count = 0
    for row in _rows(new_conn, "SELECT * FROM T3_2_scene ORDER BY ordinal, id"):
        scene_id = _insert(
            conn,
            "T3_2_scene",
            {
                "episode_id": episode_id,
                "ordinal": row["ordinal"],
                "slugline": row["slugline"],
                "int_ext": row["int_ext"],
                "location_entity_id": entity_map.get(row["location_entity_id"], row["location_entity_id"]),
                "time_of_day": row["time_of_day"],
                "story_time_text": row["story_time_text"],
                "summary": row["summary"],
                "duration_sec": row["duration_sec"],
                "word_count": row["word_count"],
                "pov_entity_id": entity_map.get(row["pov_entity_id"], row["pov_entity_id"]),
                "bgm": row["bgm"],
            },
        )
        scene_map[int(row["id"])] = scene_id
    for row in _rows(new_conn, "SELECT * FROM T3_4_shot ORDER BY scene_id, ordinal"):
        scene_id = scene_map[int(row["scene_id"])]
        _insert(
            conn,
            "T3_4_shot",
            {
                "scene_id": scene_id,
                "ordinal": row["ordinal"],
                "start_ms": row["start_ms"],
                "end_ms": row["end_ms"],
                "time_ms": row["time_ms"],
                "shot_size": row["shot_size"],
                "camera_pos": row["camera_pos"],
                "camera_mov": row["camera_mov"],
                "camera_zoom": row["camera_zoom"],
                "camera_angle": row["camera_angle"],
                "effect": row["effect"],
                "description": row["description"],
            },
        )
        shot_count += 1
    return scene_map, shot_count


def _merge_scene_beats(
    conn: sqlite3.Connection,
    new_conn: sqlite3.Connection,
    scene_map: Mapping[int, int],
    beat_map: Mapping[int, int],
) -> int:
    count = 0
    for row in _rows(new_conn, "SELECT * FROM T3_3_scene_beat"):
        scene_id = scene_map.get(int(row["scene_id"]), int(row["scene_id"]))
        beat_id = beat_map.get(int(row["beat_id"]), int(row["beat_id"]))
        cursor = conn.execute(
            "INSERT OR IGNORE INTO T3_3_scene_beat (scene_id, beat_id) VALUES (?, ?)",
            (scene_id, beat_id),
        )
        count += cursor.rowcount
    return count


# --------------------------------------------------------------------------- meta / manuscript


def _merge_meta(conn: sqlite3.Connection, new_conn: sqlite3.Connection) -> None:
    new_meta = new_conn.execute("SELECT * FROM T0_1_meta WHERE id=1").fetchone()
    old_meta = conn.execute("SELECT * FROM T0_1_meta WHERE id=1").fetchone()
    if new_meta is None or old_meta is None:
        return
    fields: dict[str, Any] = {}
    for column in ("kind", "language", "target_form"):
        if not old_meta[column] and new_meta[column]:
            fields[column] = new_meta[column]
    if fields:
        _update(conn, "T0_1_meta", 1, fields)


def _merge_manuscript_summary(
    conn: sqlite3.Connection,
    manuscript_id: int,
    old_logline: str | None,
    old_premise: str | None,
    old_theme_line: str | None,
    new_conn: sqlite3.Connection,
    runner: TaskRunner | None,
) -> None:
    """整稿总结字段由 LLM 综合后覆盖；没有模型或失败时保留旧值。"""
    incoming = new_conn.execute("SELECT * FROM T3_5_manuscript ORDER BY id LIMIT 1").fetchone()
    if incoming is None:
        return
    if runner is None:
        _fill_empty_manuscript(conn, manuscript_id, incoming)
        return
    old_episodes = [
        {"no": row["no"], "title": row["title"], "logline": row["logline"]}
        for row in _rows(conn, "SELECT no, title, logline FROM T3_1_episode ORDER BY no")
    ]
    new_episodes = [
        {"no": row["no"], "title": row["title"], "logline": row["logline"]}
        for row in _rows(new_conn, "SELECT no, title, logline FROM T3_1_episode ORDER BY no")
    ]
    payload = {
        "old": {
            "logline": old_logline,
            "premise": old_premise,
            "theme_line": old_theme_line,
            "episodes": old_episodes,
        },
        "new": {
            "logline": incoming["logline"],
            "premise": incoming["premise"],
            "theme_line": incoming["theme_line"],
            "episodes": new_episodes,
        },
    }

    def validate(data: dict[str, Any]) -> None:
        for field in ("logline", "premise", "theme_line"):
            value = data.get(field)
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"{field} 不能为空")

    try:
        data = runner.run("video.merge_manuscript", payload, scope="manuscript", validate=validate)
    except (StoryDBError, ValueError) as exc:
        logger.warning("manuscript summary LLM failed, keep old: %s", exc)
        _fill_empty_manuscript(conn, manuscript_id, incoming)
        return
    _update(
        conn,
        "T3_5_manuscript",
        manuscript_id,
        {
            "logline": str(data["logline"]).strip(),
            "premise": str(data["premise"]).strip(),
            "theme_line": str(data["theme_line"]).strip(),
        },
    )


def _fill_empty_manuscript(conn: sqlite3.Connection, manuscript_id: int, incoming: sqlite3.Row) -> None:
    """没有 LLM 时只补空字段，不覆盖旧稿已有总结。"""
    fields = {
        field: incoming[field]
        for field in ("logline", "premise", "theme_line")
        if incoming[field]
    }
    if not fields:
        return
    current = conn.execute(
        "SELECT logline, premise, theme_line FROM T3_5_manuscript WHERE id = ?", (manuscript_id,)
    ).fetchone()
    patch = {
        field: value
        for field, value in fields.items()
        if current is None or not current[field]
    }
    _update(conn, "T3_5_manuscript", manuscript_id, patch)


def _validate(conn: sqlite3.Connection) -> dict[str, str]:
    fk = list(conn.execute("PRAGMA foreign_key_check"))
    integrity = str(conn.execute("PRAGMA integrity_check").fetchone()[0])
    scene_beat = bool(_scalar(conn, "SELECT COUNT(*) FROM T3_3_scene_beat"))
    shot_beat_table = _table_exists(conn, "T3_3_shot_beat")
    return {
        "foreign_key_check": "ok" if not fk else json.dumps([dict(row) for row in fk], ensure_ascii=False),
        "integrity_check": integrity,
        "scene_beat_rows": str(int(_scalar(conn, "SELECT COUNT(*) FROM T3_3_scene_beat") or 0)),
        "shot_beat_table_absent": "ok" if not shot_beat_table else "present",
        "scene_beat_present": "ok" if scene_beat else "empty",
    }


def _beat_ordinal(conn: sqlite3.Connection, beat_id: int) -> int:
    value = _scalar(conn, "SELECT ordinal FROM T2_1_beat WHERE id=?", (beat_id,))
    return int(value or 0)
