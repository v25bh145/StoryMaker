"""Queries formerly exposed as persistent SQLite views."""

OVERVIEW = """
SELECT (SELECT title FROM T0_1_meta WHERE id = 1)     AS title,
       (SELECT COUNT(*) FROM T1_2_entity)             AS entities,
       (SELECT COUNT(*) FROM T1_2_entity WHERE kind = 'character') AS characters,
       (SELECT COUNT(*) FROM T2_1_beat)               AS beats,
       (SELECT COUNT(*) FROM T2_3_beat_edge)          AS edges,
       (SELECT COUNT(*) FROM T1_7_relation)           AS relations,
       (SELECT COUNT(*) FROM T1_3_alias)              AS aliases,
       (SELECT COUNT(*) FROM T2_4_foreshadow)         AS foreshadows,
       (SELECT COUNT(*) FROM T2_4_foreshadow f
         WHERE NOT EXISTS (SELECT 1 FROM T2_8_foreshadow_beat x
                            WHERE x.foreshadow_id = f.id
                              AND x.status IN ('paid','subverted'))) AS open_foreshadows,
       (SELECT COUNT(*) FROM T2_5_fact)               AS facts,
       (SELECT COUNT(*) FROM T2_6_knowledge)          AS knowledge_rows,
       (SELECT COUNT(*) FROM T3_5_manuscript)              AS manuscripts,
       (SELECT COUNT(*) FROM T3_1_episode)            AS episodes,
       (SELECT COUNT(*) FROM T3_2_scene)              AS scenes
"""

BEAT_FLOW = """
SELECT b.ordinal,
       b.id            AS beat_id,
       b.title,
       b.function_tag,
       b.value_from,
       b.value_to,
       b.emotion,
       b.tension,
       (SELECT group_concat(p.name, ' / ')
          FROM T2_11_beat_plotline bp
          JOIN T1_9_plotline p ON p.id = bp.plotline_id
         WHERE bp.beat_id = b.id) AS plotline,
       t.name          AS timeline,
       b.story_time_text,
       b.story_time_order,
       le.name         AS location,
       pe.name         AS pov,
       (SELECT COUNT(*) FROM T2_2_beat_entity be WHERE be.beat_id = b.id) AS cast_size
  FROM T2_1_beat b
  LEFT JOIN T1_1_timeline  t ON t.id = b.timeline_id
  LEFT JOIN T1_2_entity   le ON le.id = b.location_entity_id
  LEFT JOIN T1_2_entity   pe ON pe.id = b.pov_entity_id
 ORDER BY b.ordinal
"""

RELATION_EDGES = """
SELECT r.id,
       r.from_entity_id,
       fe.name  AS from_name,
       r.to_entity_id,
       te.name  AS to_name,
       r.kind,
       r.label,
       r.strength,
       COALESCE((
         SELECT rb.publicity
           FROM T2_9_relation_beat rb
          WHERE rb.relation_id = r.id
            AND rb.status IN ('start','changed')
          ORDER BY rb.beat_id DESC
          LIMIT 1
       ), 'public') AS publicity,
       sb.beat_id AS since_beat_id,
       COALESCE(eb.beat_id, -1) AS until_beat_id
  FROM T1_7_relation r
  JOIN T1_2_entity fe ON fe.id = r.from_entity_id
  JOIN T1_2_entity te ON te.id = r.to_entity_id
  LEFT JOIN T2_9_relation_beat sb ON sb.relation_id = r.id AND sb.status = 'start'
  LEFT JOIN T2_9_relation_beat eb ON eb.relation_id = r.id AND eb.status = 'end'
"""
