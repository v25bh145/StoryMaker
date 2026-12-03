#!/usr/bin/env python3
"""按 20 项验收清单审计 storyDB（库内 API 与 scripts/audit_db.py 共用）。"""
from __future__ import annotations

import argparse
import sqlite3
import sys
from pathlib import Path


def _scalar(conn: sqlite3.Connection, sql: str, params: tuple = ()) -> int:
    row = conn.execute(sql, params).fetchone()
    return int(row[0]) if row and row[0] is not None else 0


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {str(row[1]) for row in conn.execute(f"PRAGMA table_info({table})")}


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone())


def audit(path: Path) -> list[tuple[int, str, bool, str]]:
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    checks: list[tuple[int, str, bool, str]] = []

    def add(no: int, name: str, ok: bool, detail: str) -> None:
        checks.append((no, name, ok, detail))

    total = _scalar(conn, "SELECT COUNT(*) FROM T1_1_timeline")
    empty = _scalar(conn, "SELECT COUNT(*) FROM T1_1_timeline WHERE description IS NULL OR trim(description)=''")
    add(1, "timeline.description", total > 0 and empty == 0, f"{total - empty}/{total} 非空")

    total = _scalar(conn, "SELECT COUNT(*) FROM T1_2_entity")
    distinct = _scalar(conn, "SELECT COUNT(DISTINCT importance) FROM T1_2_entity")
    bad = _scalar(conn, "SELECT COUNT(*) FROM T1_2_entity WHERE importance IS NULL OR importance NOT BETWEEN 1 AND 5")
    add(2, "entity.importance 1–5", total > 0 and bad == 0 and distinct >= 2, f"distinct={distinct}, bad={bad}")

    total = _scalar(conn, "SELECT COUNT(*) FROM T1_3_alias")
    no_from = _scalar(conn, "SELECT COUNT(*) FROM T1_3_alias WHERE from_entity_id IS NULL")
    other = _scalar(conn, "SELECT COUNT(*) FROM T1_3_alias WHERE type IS NULL OR type='other'")
    add(3, "alias.from_entity_id/type", total > 0 and other < total, f"{total - no_from}/{total} 有 from；other={other}")

    cp_total = _scalar(conn, "SELECT COUNT(*) FROM T1_4_character_profile")
    cp_filled = _scalar(
        conn,
        "SELECT COUNT(*) FROM T1_4_character_profile WHERE "
        + " OR ".join(f"COALESCE({c},'')<>''" for c in (
            "role", "occupation", "identity", "true_identity", "appearance", "want", "need",
            "wound", "lie", "arc_start", "arc_end", "voice", "verbal_tics", "backstory",
        )),
    )
    lp_total = _scalar(conn, "SELECT COUNT(*) FROM T1_5_location_profile")
    lp_filled = _scalar(
        conn,
        "SELECT COUNT(*) FROM T1_5_location_profile WHERE "
        + " OR ".join(f"COALESCE({c},'')<>''" for c in ("kind", "geography", "atmosphere", "rules_note")),
    )
    fp_total = _scalar(conn, "SELECT COUNT(*) FROM T1_6_faction_profile")
    fp_filled = _scalar(
        conn,
        "SELECT COUNT(*) FROM T1_6_faction_profile WHERE "
        + " OR ".join(f"COALESCE({c},'')<>''" for c in ("goal", "resources", "ideology", "rules_text")),
    )
    add(
        4,
        "三张 profile",
        cp_total > 0 and cp_filled > 0 and (lp_total == 0 or lp_filled > 0) and (fp_total == 0 or fp_filled > 0),
        f"character {cp_filled}/{cp_total}, location {lp_filled}/{lp_total}, faction {fp_filled}/{fp_total}",
    )

    total = _scalar(conn, "SELECT COUNT(*) FROM T1_7_relation")
    desc = _scalar(conn, "SELECT COUNT(*) FROM T1_7_relation WHERE description IS NULL OR trim(description)=''")
    directed = _scalar(conn, "SELECT COUNT(*) FROM T1_7_relation WHERE directed IS NULL")
    strength = _scalar(conn, "SELECT COUNT(*) FROM T1_7_relation WHERE strength IS NULL")
    add(
        5,
        "relation.directed/strength/description",
        total > 0 and desc == 0 and directed == 0 and strength == 0,
        f"desc_empty={desc}, directed_null={directed}, strength_null={strength}",
    )

    add(6, "world_rule", _scalar(conn, "SELECT COUNT(*) FROM T1_8_world_rule") > 0,
        f"{_scalar(conn, 'SELECT COUNT(*) FROM T1_8_world_rule')} 行")

    plot = _scalar(conn, "SELECT COUNT(*) FROM T1_9_plotline")
    bplot = _scalar(conn, "SELECT COUNT(*) FROM T2_11_beat_plotline")
    add(7, "plotline/beat_plotline", plot > 0 and bplot > 0, f"plotline={plot}, beat_plotline={bplot}")

    add(8, "theme", _scalar(conn, "SELECT COUNT(*) FROM T1_10_theme") > 0,
        f"{_scalar(conn, 'SELECT COUNT(*) FROM T1_10_theme')} 行")

    loc_total = _scalar(
        conn,
        "SELECT COUNT(*) FROM T2_2_beat_entity be JOIN T1_2_entity e ON e.id=be.entity_id "
        "WHERE e.kind='location'",
    )
    loc_empty = _scalar(
        conn,
        "SELECT COUNT(*) FROM T2_2_beat_entity be JOIN T1_2_entity e ON e.id=be.entity_id "
        "WHERE e.kind='location' AND (be.appearance IS NULL OR trim(be.appearance)='')",
    )
    add(9, "beat_entity 地点描述", loc_total > 0 and loc_empty < loc_total, f"{loc_total - loc_empty}/{loc_total} 非空")

    add(10, "beat_edge", _scalar(conn, "SELECT COUNT(*) FROM T2_3_beat_edge") > 0,
        f"{_scalar(conn, 'SELECT COUNT(*) FROM T2_3_beat_edge')} 行")

    fs = _scalar(conn, "SELECT COUNT(*) FROM T2_4_foreshadow")
    fse = _scalar(conn, "SELECT COUNT(*) FROM T2_8_foreshadow_beat")
    add(11, "foreshadow/foreshadow_beat", fs > 0 and fse > 0, f"foreshadow={fs}, events={fse}")

    facts = _scalar(conn, "SELECT COUNT(*) FROM T2_5_fact")
    know = _scalar(conn, "SELECT COUNT(*) FROM T2_6_knowledge")
    state = _scalar(conn, "SELECT COUNT(*) FROM T2_7_state_change")
    add(12, "fact/knowledge/state_change", facts > 0 and know > 0 and state > 0,
        f"fact={facts}, knowledge={know}, state={state}")

    add(13, "relation_beat", _scalar(conn, "SELECT COUNT(*) FROM T2_9_relation_beat") > 0,
        f"{_scalar(conn, 'SELECT COUNT(*) FROM T2_9_relation_beat')} 行")
    add(14, "alias_beat", _scalar(conn, "SELECT COUNT(*) FROM T2_10_alias_beat") > 0,
        f"{_scalar(conn, 'SELECT COUNT(*) FROM T2_10_alias_beat')} 行")

    sc_total = _scalar(conn, "SELECT COUNT(*) FROM T3_2_scene")
    sc_empty = _scalar(conn, "SELECT COUNT(*) FROM T3_2_scene WHERE story_time_text IS NULL OR trim(story_time_text)=''")
    add(15, "scene.story_time_text", sc_total > 0 and sc_empty == 0, f"{sc_total - sc_empty}/{sc_total} 非空")

    table = _table_exists(conn, "T3_3_scene_beat")
    add(16, "scene_beat 存在", table, "存在" if table else "不存在")

    cols = _columns(conn, "T3_4_shot")
    add(17, "shot.keyframe_path 已删", "keyframe_path" not in cols, f"列数={len(cols)}")

    d_total = _scalar(conn, "SELECT COUNT(*) FROM T3_5_draft")
    d_empty = _scalar(
        conn,
        "SELECT COUNT(*) FROM T3_5_draft WHERE COALESCE(logline,'')='' OR COALESCE(premise,'')='' OR COALESCE(theme_line,'')=''",
    )
    add(18, "draft.logline/premise/theme_line", d_total > 0 and d_empty == 0, f"{d_total - d_empty}/{d_total} 非空")

    tl_total = _scalar(conn, "SELECT COUNT(*) FROM T1_1_timeline")
    tl_dup = _scalar(
        conn,
        "SELECT COUNT(*) FROM (SELECT ordinal FROM T1_1_timeline GROUP BY ordinal HAVING COUNT(*) > 1)",
    )
    tl_bad = _scalar(conn, "SELECT COUNT(*) FROM T1_1_timeline WHERE ordinal IS NULL OR ordinal < 0")
    add(19, "timeline.ordinal 唯一", tl_dup == 0 and tl_bad == 0, f"rows={tl_total}, duplicates={tl_dup}, invalid={tl_bad}")

    character_axes = ("容貌", "体型", "衣着", "姿态", "动作")
    location_axes = ("颜色", "形状", "大小", "透明度", "气味", "粗糙程度", "轻重", "软硬", "声音", "温度", "材质", "光泽")
    character_labels = "".join(f"instr(COALESCE(be.appearance,''),'{axis}：')=0 OR " for axis in character_axes)
    location_labels = "".join(f"instr(COALESCE(be.appearance,''),'{axis}：')=0 OR " for axis in location_axes)
    axis_bad = _scalar(
        conn,
        "SELECT COUNT(*) FROM T2_2_beat_entity be JOIN T1_2_entity e ON e.id=be.entity_id WHERE "
        "CASE WHEN e.kind='location' THEN ("
        + location_labels
        + "instr(COALESCE(be.emotion,''),'氛围：')=0"
        + ") ELSE ("
        + character_labels
        + "instr(COALESCE(be.emotion,''),'神态：')=0 OR instr(COALESCE(be.emotion,''),'心理：')=0"
        + ") END",
    )
    add(20, "beat_entity 外观/神态轴标签", axis_bad == 0, f"invalid={axis_bad}")

    return checks


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="storyDB 20 项审计")
    parser.add_argument("db")
    args = parser.parse_args(argv)
    path = Path(args.db).expanduser()
    if not path.is_file():
        print(f"数据库不存在：{path}", file=sys.stderr)
        return 2
    checks = audit(path)
    failed = 0
    for no, name, ok, detail in checks:
        status = "PASS" if ok else "FAIL"
        if not ok:
            failed += 1
        print(f"{status}  {no:02d}  {name}: {detail}")
    print(f"\n{len(checks) - failed}/{len(checks)} 通过")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
