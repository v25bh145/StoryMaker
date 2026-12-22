"""Structural normalization for template instances.

Narrative text must come from the model. This module only fills structural
links that can be derived from identifiers already present in the prototype.
"""
from __future__ import annotations

from collections import Counter

from ..extract.model import BeatEntity, Prototype
from .quality import character_importance


def _characters(prototype: Prototype):
    return [entity for entity in prototype.entities if entity.kind == "character"]


def _beat_text(beat) -> str:
    return f"{beat.title or ''}\n{beat.summary or ''}"


def _ensure_beat_entities(prototype: Prototype) -> None:
    existing = {(link.beat_key, link.entity_key) for link in prototype.beat_entities}
    for beat in prototype.beats:
        text = _beat_text(beat)
        for entity in prototype.entities:
            name = (entity.name or "").strip()
            if len(name) < 2 or name not in text:
                continue
            if (beat.key, entity.key) in existing:
                continue
            prototype.beat_entities.append(
                BeatEntity(beat.key, entity.key, "mentioned")
            )
            existing.add((beat.key, entity.key))


def _ensure_importance(prototype: Prototype) -> None:
    characters = _characters(prototype)
    if not characters:
        return
    total = max(1, len(prototype.beats))
    counts = Counter(link.entity_key for link in prototype.beat_entities)
    lead_key = max(counts, key=counts.get) if counts and max(counts.values()) else None
    for entity in characters:
        entity.importance = character_importance(
            counts.get(entity.key, 0) / total,
            lead=entity.key == lead_key,
        )
    # Break equal-frequency ties by first appearance, so tiers do not collapse.
    beat_order = {beat.key: beat.ordinal for beat in prototype.beats}
    first_seen: dict[str, int] = {}
    for link in prototype.beat_entities:
        ordinal = beat_order.get(link.beat_key, 10**9)
        first_seen[link.entity_key] = min(first_seen.get(link.entity_key, ordinal), ordinal)
    grouped: dict[int, list] = {}
    for entity in characters:
        if entity.importance > 1:
            grouped.setdefault(entity.importance, []).append(entity)
    for importance, group in grouped.items():
        group.sort(key=lambda item: (first_seen.get(item.key, 10**9), item.key))
        for entity in group[1:]:
            entity.importance = max(1, importance - 1)


def enrich_prototype(prototype: Prototype) -> list[str]:
    """Fill only identifier-derived links; never generate narrative prose."""
    _ensure_beat_entities(prototype)
    _ensure_importance(prototype)
    return []
