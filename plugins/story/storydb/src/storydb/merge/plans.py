"""分域合并方案：给 6 个对象域生成 new→old 匹配，并单独给 timeline 规划故事层。

对象域的 LLM 只决定“哪些新行与旧行是同一对象”，行本身仍由 service 的确定性
复制逻辑写入；timeline 不是简单的对象判重，需要把所有时间线归到故事时间层，
因此走独立的 ``plan_timelines``。
"""

from __future__ import annotations

import logging
import sqlite3
from dataclasses import dataclass, field
from typing import Any, Mapping

from ..extract.runner import TaskRunner, parallel_map
from ..serve import observe

logger = logging.getLogger(__name__)

@dataclass(frozen=True)
class DomainSpec:
    name: str
    instructions: str
    sql: str


@dataclass
class PairPlan:
    domain: str
    matches: dict[int, int] = field(default_factory=dict)
    reasons: dict[int, str] = field(default_factory=dict)
    notes: str = ""
    old_count: int = 0
    new_count: int = 0

    def as_dict(self) -> dict[str, Any]:
        return {
            "domain": self.domain,
            "matches": [
                {
                    "new_id": new_id,
                    "old_id": old_id,
                    "reason": self.reasons.get(new_id, "merged"),
                }
                for new_id, old_id in sorted(self.matches.items())
            ],
            "notes": self.notes,
            "old_count": self.old_count,
            "new_count": self.new_count,
        }


SPECS: dict[str, DomainSpec] = {
    "alias": DomainSpec(
        "alias",
        "同一条别名才合并：target 指向同一实体、alias 文本等价、from/type 不冲突。"
        "不同实体上的同名别称不是同一条；称谓相近但指向不同人不要合并。",
        "SELECT a.id, a.alias, a.type, te.name AS target, te.kind AS target_kind,"
        " fe.name AS source FROM T1_3_alias a"
        " JOIN T1_2_entity te ON te.id=a.target_entity_id"
        " LEFT JOIN T1_2_entity fe ON fe.id=a.from_entity_id ORDER BY a.id",
    ),
    "relation": DomainSpec(
        "relation",
        "同一段人物关系才合并：from/to 两端指向同一对实体、kind 相同。"
        "描述相近但端点不同、或方向相反的关系不是同一条。",
        "SELECT r.id, fe.name AS from_name, te.name AS to_name, r.kind, r.label,"
        " r.directed, r.strength, r.description FROM T1_7_relation r"
        " JOIN T1_2_entity fe ON fe.id=r.from_entity_id"
        " JOIN T1_2_entity te ON te.id=r.to_entity_id ORDER BY r.id",
    ),
    "fact": DomainSpec(
        "fact",
        "同一条事实才合并：statement 语义等价（同一件事、同一个人身份、同一条世界真相），"
        "kind/truth/about 指向一致。相关但不同的事实、同一角色的不同秘密不要合并。",
        "SELECT f.id, f.statement, f.kind, f.truth, e.name AS about, f.importance,"
        " f.description FROM T2_5_fact f"
        " LEFT JOIN T1_2_entity e ON e.id=f.about_entity_id ORDER BY f.id",
    ),
    "plotline": DomainSpec(
        "plotline",
        "同一条情节线才合并：kind 相同、name/premise 指向同一条线，beat 轨迹能衔接。"
        "同一角色的两条不同线（复仇线/亲情线）不要合并。",
        "SELECT p.id, p.kind, p.name, p.premise,"
        " (SELECT group_concat(b.title, ' / ') FROM T2_11_beat_plotline bp"
        "  JOIN T2_1_beat b ON b.id=bp.beat_id WHERE bp.plotline_id=p.id) AS beats"
        " FROM T1_9_plotline p ORDER BY p.id",
    ),
    "theme": DomainSpec(
        "theme",
        "同一个主题才合并：name 语义相同、statement 表达同一命题。相近母题不算同一条。",
        "SELECT id, name, statement, motif, description FROM T1_10_theme ORDER BY id",
    ),
    "foreshadow": DomainSpec(
        "foreshadow",
        "同一个伏笔才合并：subject 语义相同、指向同一悬念/道具/身份秘密。"
        "同一角色的不同伏笔、同类悬念不要合并。",
        "SELECT f.id, f.subject, f.kind, f.importance, f.description,"
        " (SELECT group_concat(b.title, ' / ') FROM T2_8_foreshadow_beat fb"
        "  JOIN T2_1_beat b ON b.id=fb.beat_id WHERE fb.foreshadow_id=f.id) AS beat_titles"
        " FROM T2_4_foreshadow f ORDER BY f.id",
    ),
}


def _rows(conn: sqlite3.Connection, sql: str) -> list[dict[str, Any]]:
    conn.row_factory = sqlite3.Row
    return [dict(row) for row in conn.execute(sql)]


TIMELINE_SQL = (
    "SELECT t.id, t.name, t.kind, t.ordinal, t.description,"
    " (SELECT COUNT(*) FROM T2_1_beat b WHERE b.timeline_id=t.id) AS beat_count,"
    " (SELECT group_concat(title, ' / ') FROM ("
    "   SELECT title FROM T2_1_beat b WHERE b.timeline_id=t.id ORDER BY b.ordinal, b.id"
    " )) AS beats"
    " FROM T1_1_timeline t ORDER BY t.ordinal, t.id"
)


@dataclass(frozen=True)
class TimelineLayer:
    ordinal: int
    members: tuple[tuple[str, int], ...]
    name: str = ""
    reason: str = ""


@dataclass
class TimelinePlan:
    layers: list[TimelineLayer] = field(default_factory=list)
    notes: str = ""
    old_count: int = 0
    new_count: int = 0

    def as_dict(self) -> dict[str, Any]:
        return {
            "domain": "timeline",
            "layers": [
                {
                    "ordinal": layer.ordinal,
                    "name": layer.name,
                    "members": [
                        {"side": side, "id": member_id}
                        for side, member_id in layer.members
                    ],
                    "reason": layer.reason,
                }
                for layer in sorted(self.layers, key=lambda item: item.ordinal)
            ],
            "notes": self.notes,
            "old_count": self.old_count,
            "new_count": self.new_count,
        }


def _parse_timeline_plan(
    data: dict[str, Any],
    old_ids: set[int],
    new_ids: set[int],
) -> TimelinePlan:
    raw_layers = data.get("layers")
    if not isinstance(raw_layers, list) or not raw_layers:
        raise ValueError("layers 不能为空")
    expected = {("old", timeline_id) for timeline_id in old_ids}
    expected |= {("new", timeline_id) for timeline_id in new_ids}
    seen: set[tuple[str, int]] = set()
    layers: list[TimelineLayer] = []
    for raw in raw_layers:
        ordinal = int(raw["ordinal"])
        members: list[tuple[str, int]] = []
        for member in raw["members"]:
            side = str(member["side"])
            if side not in ("old", "new"):
                raise ValueError(f"未知 side {side}")
            member_id = int(member["id"])
            key = (side, member_id)
            valid_ids = old_ids if side == "old" else new_ids
            if member_id not in valid_ids:
                raise ValueError(f"未知 {side} id {member_id}")
            if key in seen:
                raise ValueError(f"重复成员 {side}:{member_id}")
            seen.add(key)
            members.append(key)
        if not members:
            raise ValueError("layer 不能为空")
        layers.append(
            TimelineLayer(
                ordinal=ordinal,
                members=tuple(members),
                name=str(raw.get("name", "")),
                reason=str(raw.get("reason", "")),
            )
        )
    if seen != expected:
        raise ValueError("layers 未覆盖全部 old/new 时间线")
    ordinals = sorted(layer.ordinal for layer in layers)
    if ordinals != list(range(len(layers))):
        raise ValueError("layer.ordinal 必须是 0..N-1 且唯一")
    layers.sort(key=lambda item: item.ordinal)
    return TimelinePlan(
        layers=layers,
        notes=str(data.get("notes", "")),
        old_count=len(old_ids),
        new_count=len(new_ids),
    )


def plan_merge(
    runner: TaskRunner | None, old_conn: sqlite3.Connection, new_conn: sqlite3.Connection,
) -> tuple[TimelinePlan | None, dict[str, PairPlan]]:
    # Read from the owning thread, including uncommitted entity merges. Workers only see rows.
    timeline = (_rows(old_conn, TIMELINE_SQL), _rows(new_conn, TIMELINE_SQL))
    domains = {
        domain: (_rows(old_conn, spec.sql), _rows(new_conn, spec.sql))
        for domain, spec in SPECS.items()
    }

    def call(domain: str):
        if domain == "timeline":
            return _plan_timelines(runner, *timeline)
        return _plan_domain(runner, domain, *domains[domain])

    timeline_plan, *domain_plans = parallel_map(
        call, ["timeline", *domains], workers=getattr(runner.options, "max_workers", 4) if runner else 1,
    )
    return timeline_plan, dict(zip(domains, domain_plans))


def _plan_timelines(
    runner: TaskRunner | None, old: list[dict[str, Any]], new: list[dict[str, Any]],
) -> TimelinePlan | None:
    """让 LLM 把新旧时间线归到故事层；失败时返回 None，由调用方走确定性回退。"""
    if runner is None or not old or not new:
        return None
    old_ids = {int(row["id"]) for row in old}
    new_ids = {int(row["id"]) for row in new}

    def validate(data: dict[str, Any]) -> None:
        _parse_timeline_plan(data, old_ids, new_ids)

    try:
        data = runner.run(
            "video.merge_timeline",
            {"domain": "timeline", "old": old, "new": new},
            scope="merge.timeline",
            validate=validate, include_schema_requirements=True,
            compact_payload=lambda: {
                "domain": "timeline",
                "old": [{**row, "beats": (row["beats"] or "")[:800]} for row in old],
                "new": [{**row, "beats": (row["beats"] or "")[:800]} for row in new],
            },
        )
        return _parse_timeline_plan(data, old_ids, new_ids)
    except observe.Cancelled:
        raise
    except Exception as exc:  # prompt 缺失 / LLM 输出非法：回退
        logger.warning("timeline layer planning failed, fallback: %s", exc)
        return None


def _plan_domain(
    runner: TaskRunner | None, domain: str, old: list[dict[str, Any]], new: list[dict[str, Any]],
) -> PairPlan:
    spec = SPECS[domain]
    plan = PairPlan(domain=domain, old_count=len(old), new_count=len(new))
    if runner is None or not old or not new:
        return plan

    old_ids = {int(row["id"]) for row in old}
    new_ids = {int(row["id"]) for row in new}

    def validate(data: dict[str, Any]) -> None:
        seen_new: set[int] = set()
        seen_old: set[int] = set()
        for item in data.get("matches", []):
            new_id = int(item["new_id"])
            if new_id not in new_ids:
                raise ValueError(f"未知 new_id {new_id}")
            if new_id in seen_new:
                raise ValueError(f"重复 new_id {new_id}")
            seen_new.add(new_id)
            old_id = item.get("old_id")
            if old_id is None:
                continue
            old_id = int(old_id)
            if old_id not in old_ids:
                raise ValueError(f"未知 old_id {old_id}")
            if old_id in seen_old:
                raise ValueError(f"old_id {old_id} 被多条 new 行复用")
            seen_old.add(old_id)
        if seen_new != new_ids:
            raise ValueError("matches 未覆盖全部 new_id")

    task = f"video.merge_{domain}"
    try:
        data = runner.run(
            task,
            {
                "domain": domain,
                "instructions": spec.instructions,
                "old": old,
                "new": new,
            },
            scope=f"merge.{domain}",
            validate=validate, include_schema_requirements=True,
        )
    except observe.Cancelled:
        raise
    except Exception:
        # 单个域规划失败不阻断整次合并：退回确定性按自然键匹配。
        return plan

    plan.notes = str(data.get("notes", ""))
    for item in data.get("matches", []):
        if item.get("old_id") is None:
            continue
        new_id = int(item["new_id"])
        plan.matches[new_id] = int(item["old_id"])
        plan.reasons[new_id] = str(item.get("reason", "merged"))
    return plan
