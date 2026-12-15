"""模板形状校验与泄漏检查。"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..db import open_db
from ..errors import TemplateLeakageError, TemplateValidationError
from ..extract.model import Prototype

FORESHADOW_KINDS = {
    "mystery",
    "character_secret",
    "world_mystery",
    "relationship_tension",
    "prophecy",
    "chekhov_gun",
    "unfinished_business",
    "hidden_identity",
    "other",
}


@dataclass(frozen=True)
class SourceLexicon:
    title: str | None
    names: tuple[str, ...]
    place_names: tuple[str, ...] = ()
    # 角色名/别名：出现在拍标题、摘要里属硬泄漏（§10.3）。
    character_names: tuple[str, ...] = ()
    # 具体物件/事件/组织等源名：模板拍必须是功能节拍，命中即硬失败。
    concrete_names: tuple[str, ...] = ()


@dataclass(frozen=True)
class LeakageFindings:
    """按 §10.3 分级：角色名/书名是错误，地点/物品等通用词只记警告。"""

    errors: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()


@dataclass
class TemplateCheck:
    role_counts: dict[str, int] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)


def load_lexicon(db_path: str | Path) -> SourceLexicon:
    path = Path(db_path).expanduser()
    try:
        db = open_db(path, readonly=True)
    except Exception as exc:
        raise TemplateValidationError(
            f"无法打开源 DB：{exc}", details={"path": str(path)}
        ) from exc
    try:
        title_row = db.execute("SELECT title FROM T0_1_meta WHERE id=1").fetchone()
        kinds: dict[int, str] = {}
        entity_kinds: dict[str, str] = {}
        names = set()
        for row in db.execute("SELECT id, name, kind FROM T1_2_entity"):
            kind = str(row["kind"])
            kinds[int(row["id"])] = kind
            if row["name"]:
                name = str(row["name"])
                names.add(name)
                entity_kinds[name] = kind
        characters = {
            name for name, kind in entity_kinds.items() if kind == "character"
        }
        places = {
            name for name, kind in entity_kinds.items() if kind == "location"
        }
        concrete = {
            name
            for name, kind in entity_kinds.items()
            if kind not in {"character", "location"}
        }
        for row in db.execute(
            "SELECT target_entity_id, alias FROM T1_3_alias"
        ):
            alias = str(row["alias"] or "")
            if not alias:
                continue
            names.add(alias)
            target_kind = kinds.get(int(row["target_entity_id"]))
            if target_kind == "character":
                characters.add(alias)
            elif target_kind not in (None, "location"):
                concrete.add(alias)
        return SourceLexicon(
            title=str(title_row["title"]) if title_row and title_row["title"] else None,
            names=tuple(
                sorted(names, key=len, reverse=True)
            ),
            place_names=tuple(
                sorted(places, key=len, reverse=True)
            ),
            character_names=tuple(
                sorted(characters, key=len, reverse=True)
            ),
            concrete_names=tuple(
                sorted(concrete, key=len, reverse=True)
            ),
        )
    finally:
        db.close()


def _fail(message: str, details: dict[str, Any] | None = None) -> None:
    raise TemplateValidationError(message, details=details)


def validate_template_shape(
    prototype: Prototype, *, options: Any, lexicon: SourceLexicon | None = None
) -> TemplateCheck:
    check = TemplateCheck()
    characters = [e for e in prototype.entities if e.kind == "character"]
    locations = [e for e in prototype.entities if e.kind == "location"]
    if not (options.min_beats <= len(prototype.beats) <= options.max_beats):
        _fail(
            f"模板拍数必须为 {options.min_beats}–{options.max_beats}，实际 {len(prototype.beats)}",
            details={"beats": len(prototype.beats)},
        )
    if not (3 <= len(characters) <= options.max_characters):
        _fail(
            f"模板人物数必须为 3–{options.max_characters}，实际 {len(characters)}",
            details={"characters": len(characters)},
        )
    if not locations:
        _fail("模板至少需要一个 location 实体")
    importances = {entity.importance for entity in prototype.entities}
    if len(importances) < 3:
        _fail(
            "模板 importance 缺少区分度（至少 3 种取值）",
            details={"importance": sorted(importances)},
        )
    described = [entity.name for entity in prototype.entities if entity.description]
    if described:
        _fail("模板实体不写 description", details={"entities": described[:10]})
    character_importances = {entity.importance for entity in characters}
    if len(character_importances) < 2:
        _fail(
            "模板人物 importance 缺少区分度（至少 2 种取值）",
            details={"character_importance": sorted(character_importances)},
        )
    if prototype.meta.kind != "template":
        _fail("模板 meta.kind 必须是 template", details={"kind": prototype.meta.kind})
    # 模板只保留功能骨架：世界规则与拍边由实例化阶段重新生成。
    if prototype.world_rules:
        _fail("模板不写世界规则", details={"world_rules": len(prototype.world_rules)})
    if prototype.beat_edges:
        _fail("模板不写拍边", details={"edges": len(prototype.beat_edges)})
    ordinals = [beat.ordinal for beat in prototype.beats]
    if len(set(ordinals)) != len(ordinals):
        _fail("模板拍 ordinal 重复", details={"ordinals": ordinals})
    role_counts: dict[str, int] = {}
    for entity in characters:
        role = entity.role or (entity.profile.get("role") if entity.profile else None)
        if not role:
            _fail(f"人物 {entity.name!r} 缺少功能位 role", details={"role": role})
        role_counts[str(role)] = role_counts.get(str(role), 0) + 1
        if role_counts[str(role)] > options.max_roles_per_type:
            _fail(
                f"功能位 {role} 超过上限 {options.max_roles_per_type}",
                details={"role": role, "count": role_counts[str(role)]},
            )
    check.role_counts = role_counts

    entity_keys = {entity.key for entity in prototype.entities}
    beat_keys = {beat.key for beat in prototype.beats}
    plotline_keys = {plotline.key for plotline in prototype.plotlines}
    for edge in prototype.beat_edges:
        if edge.from_beat not in beat_keys or edge.to_beat not in beat_keys:
            _fail("拍边引用了不存在的拍", details={"from": edge.from_beat, "to": edge.to_beat})
        if edge.from_beat == edge.to_beat:
            _fail("拍边不能自指")
    for link in prototype.beat_entities:
        if link.beat_key not in beat_keys or link.entity_key not in entity_keys:
            _fail("拍-实体引用无效")
    for link in prototype.beat_plotlines:
        if link.beat_key not in beat_keys or link.plotline_key not in plotline_keys:
            _fail("拍-情节线引用无效")
    for beat in prototype.beats:
        if beat.location_key and beat.location_key not in entity_keys:
            _fail("拍 location 引用无效")
        if beat.pov_key and beat.pov_key not in entity_keys:
            _fail("拍 pov 引用无效")
    planted: set[str] = set()
    for event in prototype.foreshadow_events:
        if event.beat_key not in beat_keys:
            _fail("伏笔事件引用了不存在的拍")
        if event.status == "planted":
            if event.foreshadow_key in planted:
                _fail("同一伏笔只能有一个 planted 事件")
            planted.add(event.foreshadow_key)
    for foreshadow in prototype.foreshadows:
        if foreshadow.kind not in FORESHADOW_KINDS:
            _fail(f"非法伏笔 kind：{foreshadow.kind}")
        if foreshadow.key not in planted:
            _fail(f"伏笔 {foreshadow.subject!r} 缺少 planted 事件")

    # 回收必须晚于埋设；落库时由 trigger 兜底，但那时已经写完库，先在这里拦住。
    ordinal_of = {beat.key: beat.ordinal for beat in prototype.beats}
    subject_of = {foreshadow.key: foreshadow.subject for foreshadow in prototype.foreshadows}
    planted_at: dict[str, int] = {}
    for event in prototype.foreshadow_events:
        if event.status == "planted":
            planted_at[event.foreshadow_key] = ordinal_of[event.beat_key]
    for event in prototype.foreshadow_events:
        if event.status != "paid":
            continue
        plant = planted_at.get(event.foreshadow_key)
        payoff = ordinal_of[event.beat_key]
        if plant is not None and payoff <= plant:
            _fail(
                "伏笔回收必须晚于埋设",
                details={
                    "subject": subject_of.get(event.foreshadow_key),
                    "plant_beat": plant,
                    "payoff_beat": payoff,
                },
            )

    if lexicon is not None:
        findings = find_leakage(prototype, lexicon)
        check.warnings.extend(findings.warnings)
        if findings.errors:
            if options.strict_leakage:
                raise TemplateLeakageError(
                    "模板仍包含源故事专名或具体设定",
                    details={
                        "findings": list(findings.errors[:20]),
                        "warnings": list(findings.warnings[:20]),
                    },
                )
            check.warnings.extend(findings.errors)
    return check


def _hit(text: str, terms: tuple[str, ...]) -> str | None:
    for term in terms:
        if len(term) >= 2 and term in text:
            return term
    return None


def find_leakage(prototype: Prototype, lexicon: SourceLexicon) -> LeakageFindings:
    """模板泄漏分级：角色名/书名/具体事物名硬失败，地点等通用词仅警告。"""
    errors: list[str] = []
    warnings: list[str] = []
    title = lexicon.title
    if title and len(title) >= 2 and title in (prototype.meta.title or ""):
        errors.append(f"meta.title 含源标题：{title}")
    # 模板人物名/实体名命中任何源名词 → 错误。
    named = [(f"实体 {entity.name!r}", entity.name) for entity in prototype.entities]
    named += [(f"情节线 {plotline.name!r}", plotline.name) for plotline in prototype.plotlines]
    for label, name in named:
        hit = _hit(name, lexicon.names)
        if hit:
            errors.append(f"{label} 含源专名：{hit}")
    # 拍标题/摘要：角色名、书名、具体物件/事件 → 错误；地点等通用词 → 警告。
    hard_terms = (
        lexicon.character_names
        + ((title,) if title else ())
        + lexicon.concrete_names
    )
    hard_set = set(hard_terms)
    soft_terms = tuple(term for term in lexicon.names if term not in hard_set)
    for beat in prototype.beats:
        text = f"{beat.title}\n{beat.summary}"
        hit = _hit(text, lexicon.character_names + ((title,) if title else ()))
        if hit:
            errors.append(f"拍 {beat.ordinal} 含源角色名/书名：{hit}")
        hit = _hit(text, lexicon.concrete_names)
        if hit:
            errors.append(f"拍 {beat.ordinal} 含源具体事物名：{hit}")
        hit = _hit(text, soft_terms)
        if hit:
            warnings.append(f"拍 {beat.ordinal} 疑似通用词（源实体名）：{hit}")
    return LeakageFindings(
        errors=tuple(dict.fromkeys(errors)), warnings=tuple(dict.fromkeys(warnings))
    )


def validate_instance(prototype: Prototype, *, template_names: set[str]) -> None:
    if not (5 <= len(prototype.beats) <= 120):
        _fail(f"实例拍数必须为 5–120，实际 {len(prototype.beats)}")
    if not prototype.entities:
        _fail("实例没有实体")
    missing_descriptions = [
        entity.name for entity in prototype.entities if not (entity.description or "").strip()
    ]
    if missing_descriptions:
        _fail(
            "实例实体缺少 description",
            details={"entities": missing_descriptions[:10]},
        )
    if prototype.meta.kind in {"outline", "template"}:
        _fail("实例 meta.kind 不能继续是 outline/template", details={"kind": prototype.meta.kind})
    ordinals = [beat.ordinal for beat in prototype.beats]
    if len(set(ordinals)) != len(ordinals):
        _fail("实例拍 ordinal 重复")
    beat_keys = {beat.key for beat in prototype.beats}
    order = {beat.key: beat.ordinal for beat in prototype.beats}
    plants = {}
    endings = {}
    for event in prototype.foreshadow_events:
        if event.beat_key not in order:
            _fail("实例伏笔事件引用了不存在的拍")
        if event.status == "planted":
            if event.foreshadow_key in plants:
                _fail(f"伏笔 {event.foreshadow_key} 只能埋设一次")
            plants[event.foreshadow_key] = order[event.beat_key]
        elif event.status in {"paid", "subverted"}:
            if event.foreshadow_key in endings:
                _fail(f"伏笔 {event.foreshadow_key} 只能有一次回收或反转")
            endings[event.foreshadow_key] = order[event.beat_key]
    for key, ending in endings.items():
        if key not in plants or ending <= plants[key]:
            _fail(f"伏笔 {key} 的回收或反转必须晚于埋设")
    entity_keys = {entity.key for entity in prototype.entities}
    for edge in prototype.beat_edges:
        if edge.from_beat not in beat_keys or edge.to_beat not in beat_keys:
            _fail("实例拍边引用无效")
    for link in prototype.beat_entities:
        if link.beat_key not in beat_keys or link.entity_key not in entity_keys:
            _fail("实例拍-实体引用无效")
    for entity in prototype.entities:
        if entity.name in template_names:
            _fail(f"实例仍使用模板占位名：{entity.name!r}")
    for beat in prototype.beats:
        for name in template_names:
            if len(name) >= 2 and name in f"{beat.title}\n{beat.summary}":
                _fail(f"实例正文仍引用模板占位名：{name!r}")


def reject_template_markers(db_path: str | Path) -> None:
    """模板 DB 以 T0_1_meta.kind='template' 标识；校验标记并确认没有 T3 行。"""
    path = Path(db_path).expanduser()
    try:
        db = open_db(path, readonly=True)
    except Exception as exc:
        raise TemplateValidationError(
            f"无法打开模板 DB：{exc}", details={"path": str(path)}
        ) from exc
    try:
        row = db.execute("SELECT kind FROM T0_1_meta WHERE id=1").fetchone()
        kind = str(row["kind"]) if row else ""
        if kind != "template":
            _fail("不是模板 DB：meta.kind 必须是 template", details={"kind": kind})
        count = db.execute("SELECT COUNT(*) FROM T3_5_manuscript").fetchone()[0]
        if count:
            _fail("模板 DB 不能包含 T3 manuscript")
    finally:
        db.close()


__all__ = [
    "SourceLexicon",
    "LeakageFindings",
    "TemplateCheck",
    "load_lexicon",
    "validate_template_shape",
    "find_leakage",
    "validate_instance",
    "reject_template_markers",
]
