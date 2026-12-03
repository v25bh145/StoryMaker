-- Synthetic seed for foreign keys, aggregate triggers, and review rules.
PRAGMA foreign_keys = ON;

INSERT INTO T0_1_meta (id, title, kind, language, target_form)
VALUES (1, '星图校对', 'script', 'zh', 'script');

INSERT INTO T1_1_timeline (id, name, kind, ordinal) VALUES (1, '主线', 'main', 0);

INSERT INTO T1_2_entity (id, kind, name) VALUES
  (1, 'character', '许遥'), (2, 'character', '段平'), (3, 'character', '程禾'),
  (4, 'character', '顾星'), (5, 'character', '陶语'), (6, 'faction', '星图小组'),
  (7, 'organization', '公共观测站'), (8, 'item', '校对记录'),
  (9, 'item', '蓝色量尺'), (10, 'location', '北坡观测台');

INSERT INTO T1_9_plotline (id, name, kind) VALUES
  (1, '校准星图', 'main'), (2, '共享记录', 'sub');

WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 12)
INSERT INTO T2_1_beat (id, timeline_id, ordinal, title, summary, emotion, tension, location_entity_id)
SELECT n, 1, n, '观测记录 ' || n, '小组核对这一条观测。', 0, 3, 10 FROM seq;

INSERT INTO T2_2_beat_entity (beat_id, entity_id, role)
SELECT id, 1 + ((ordinal - 1) % 5), 'actor' FROM T2_1_beat;

INSERT INTO T2_3_beat_edge (from_beat_id, to_beat_id, kind)
SELECT id, id + 1, 'causes' FROM T2_1_beat WHERE id < 12;

INSERT INTO T2_11_beat_plotline (beat_id, plotline_id) SELECT id, 1 FROM T2_1_beat;
INSERT INTO T2_11_beat_plotline (beat_id, plotline_id) VALUES (4, 2);

INSERT INTO T1_7_relation (id, from_entity_id, to_entity_id, kind, directed) VALUES
  (1, 1, 2, '搭档', 0), (2, 2, 3, '师徒', 1), (3, 3, 4, '同事', 0), (4, 4, 5, '同事', 0);
INSERT INTO T2_9_relation_beat (relation_id, status, beat_id) SELECT id, 'start', id FROM T1_7_relation;
INSERT INTO T2_9_relation_beat (relation_id, status, beat_id) SELECT id, 'end', id + 5 FROM T1_7_relation;

WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 9)
INSERT INTO T1_3_alias (id, target_entity_id, type, alias)
SELECT n, 1 + ((n - 1) % 5), 'nickname', '观察员称呼 ' || n FROM seq;
INSERT INTO T2_10_alias_beat (alias_id, status, beat_id) SELECT id, 'start', 1 FROM T1_3_alias;
INSERT INTO T2_10_alias_beat (alias_id, status, beat_id) SELECT id, 'end', 6 FROM T1_3_alias WHERE id <= 3;

INSERT INTO T2_4_foreshadow (id, subject, kind) VALUES
  (1, '蓝色量尺', 'chekhov_gun'), (2, '缺页', 'mystery'), (3, '未知读数', 'mystery');
INSERT INTO T2_8_foreshadow_beat (foreshadow_id, status, beat_id) VALUES
  (1, 'planted', 1), (1, 'paid', 8), (2, 'planted', 4), (2, 'paid', 10), (3, 'planted', 5);

INSERT INTO T3_5_draft (id, title, form) VALUES (1, '星图校对', 'script');
WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 5)
INSERT INTO T3_1_episode (id, no, title, draft_id) SELECT n, n, '观测章 ' || n, 1 FROM seq;

WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 10)
INSERT INTO T3_2_scene (id, episode_id, ordinal, slugline, duration_sec, word_count)
SELECT n, 1 + ((n - 1) / 2), 1 + ((n - 1) % 2), '观测场 ' || n, 45, 100 + n FROM seq;

INSERT INTO T3_3_scene_beat (scene_id, beat_id) SELECT min(id, 10), id FROM T2_1_beat;
