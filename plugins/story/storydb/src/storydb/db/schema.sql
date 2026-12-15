-- storyDB schema v26 · SQLite >= 3.45
-- 表/字段备注与枚举含义以 @table / @col 结构化注释紧贴建表语句；tools/schema_comments.py 可校验覆盖率。
PRAGMA foreign_keys = ON;

-- @table T0_1_meta | 全库只有一行的作品元信息，代替原先的 project 表。
-- @col T0_1_meta.id | 单行表，恒为 1
-- @col T0_1_meta.title | 作品名
-- @col T0_1_meta.kind | 输入文本的原始体裁 | 枚举: novel=长篇小说; short_story=短篇小说; script=剧本; treatment=故事梗概/ Treatment; outline=大纲; synopsis=内容简介; template=模板（工具 5 的抽象输出）
-- @col T0_1_meta.language | 主语言，BCP 47
-- @col T0_1_meta.target_form | 目标形态：novel / short_story / script / outline
-- @col T0_1_meta.created_at | 建档时间
-- @col T0_1_meta.updated_at | 最后修改时间
CREATE TABLE T0_1_meta (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  title        TEXT    NOT NULL,
  kind         TEXT    NOT NULL DEFAULT 'novel'
               CHECK (kind IN ('novel','short_story','script','treatment','outline','synopsis','template')),
  language     TEXT    NOT NULL DEFAULT 'zh',
  target_form  TEXT,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT;


-- @table T1_1_timeline | 时间线。主线必有且只有一条，其余为闪回、前世、平行等。
-- @col T1_1_timeline.id | id
-- @col T1_1_timeline.name | 时间线名称
-- @col T1_1_timeline.kind | 时间线类型 | 枚举: main=主线; flashback=闪回; reincarnation=前世/重生; parallel=平行时空; dream=梦境; simulation=模拟/虚拟世界
-- @col T1_1_timeline.ordinal | 故事内时间层顺序，0=最早（现在层通常最大）
-- @col T1_1_timeline.description | 这条时间线的说明与锚点
CREATE TABLE T1_1_timeline (
  id          INTEGER PRIMARY KEY,
  name        TEXT    NOT NULL,
  kind        TEXT    NOT NULL DEFAULT 'main'
              CHECK (kind IN ('main','flashback','reincarnation','parallel','dream','simulation')),
  ordinal     INTEGER NOT NULL DEFAULT 0,
  description TEXT,
  UNIQUE (name)
) STRICT;

-- @table T1_2_entity | 一切有名有姓的对象。人物、地点、势力、道具、概念都是实体。
-- @col T1_2_entity.id | id
-- @col T1_2_entity.kind | 实体类型 | 枚举: character=人物; location=地点; faction=势力; item=道具/物品; concept=概念（制度、信条、技术）; organization=组织（公司、机构）; creature=生物; event=事件; other=其他
-- @col T1_2_entity.name | 实体在本故事中的名称
-- @col T1_2_entity.description | 实体说明，一两句话说清它是什么
-- @col T1_2_entity.importance | 叙事重要性：1 路人 2 次要 3 主要 4 核心 5 主角
-- @col T1_2_entity.original | 1 原作设定，0 二次创作新增或改写
-- @col T1_2_entity.created_at | created_at
-- @col T1_2_entity.updated_at | updated_at
CREATE TABLE T1_2_entity (
  id          INTEGER PRIMARY KEY,
  kind        TEXT    NOT NULL
              CHECK (kind IN ('character','location','faction','item','concept',
                              'organization','creature','event','other')),
  name        TEXT    NOT NULL,
  description TEXT,
  importance  INTEGER NOT NULL DEFAULT 3
              CHECK (importance BETWEEN 1 AND 5),
  original    INTEGER NOT NULL DEFAULT 1
              CHECK (original IN (0,1)),
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (kind, name)
) STRICT;

-- @table T1_3_alias | 别名与称谓。from_entity_id 为空表示全书通用叫法；非空表示某人对某人的称呼。
-- @col T1_3_alias.id | id
-- @col T1_3_alias.target_entity_id | 被称呼的实体
-- @col T1_3_alias.from_entity_id | 称呼者；为空表示叙述层或任何人的通用别名
-- @col T1_3_alias.type | 称呼类型 | 枚举: formal=正式称呼; intimate=亲昵; mocking=羞辱/讥讽; official=职务称呼; kinship=亲属称谓; hostile=敌意; nickname=昵称/外号; title=头衔（如「刘四爷」）; screen_name=网名/化名; pen_name=笔名; code_name=代号; misname=误称（别人叫错）; other=其他
-- @col T1_3_alias.alias | 称呼用语
CREATE TABLE T1_3_alias (
  id               INTEGER PRIMARY KEY,
  target_entity_id INTEGER NOT NULL REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  from_entity_id   INTEGER REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  type             TEXT    NOT NULL DEFAULT 'nickname'
                   CHECK (type IN ('formal','intimate','mocking','official','kinship',
                                   'hostile','nickname','title','screen_name','pen_name',
                                   'code_name','misname','other')),
  alias            TEXT    NOT NULL,
  UNIQUE (target_entity_id, from_entity_id, alias),
  CHECK (from_entity_id IS NULL OR from_entity_id <> target_entity_id)
) STRICT;

CREATE UNIQUE INDEX ux_alias_global
  ON T1_3_alias(target_entity_id, alias) WHERE from_entity_id IS NULL;

-- @table T1_4_character_profile | 人物档案。kind='character' 的实体自动建档。
-- @col T1_4_character_profile.entity_id | entity_id
-- @col T1_4_character_profile.role | 叙事角色：主角 / 对手 / 帮手 等
-- @col T1_4_character_profile.occupation | 职业
-- @col T1_4_character_profile.identity | 公开身份
-- @col T1_4_character_profile.true_identity | 真实身份
-- @col T1_4_character_profile.appearance | 外貌与辨识特征
-- @col T1_4_character_profile.want | 意识层面的目标
-- @col T1_4_character_profile.need | 潜意识层面的需求
-- @col T1_4_character_profile.wound | 旧伤
-- @col T1_4_character_profile.lie | 人物相信的错误信念
-- @col T1_4_character_profile.arc_start | 弧光起点状态
-- @col T1_4_character_profile.arc_end | 弧光终点状态
-- @col T1_4_character_profile.voice | 说话方式
-- @col T1_4_character_profile.verbal_tics | 口头禅与语言习惯
-- @col T1_4_character_profile.backstory | 前史
CREATE TABLE T1_4_character_profile (
  entity_id     INTEGER PRIMARY KEY REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  role          TEXT,
  occupation    TEXT,
  identity      TEXT,
  true_identity TEXT,
  appearance    TEXT,
  want          TEXT,
  need          TEXT,
  wound         TEXT,
  lie           TEXT,
  arc_start     TEXT,
  arc_end       TEXT,
  voice         TEXT,
  verbal_tics   TEXT,
  backstory     TEXT
) STRICT;

-- @table T1_5_location_profile | 地点档案。kind='location' 的实体自动建档。
-- @col T1_5_location_profile.entity_id | entity_id
-- @col T1_5_location_profile.parent_id | 上级地点，构成地点树
-- @col T1_5_location_profile.kind | 地点类型：城市 / 建筑 / 房间 等
-- @col T1_5_location_profile.geography | 位置与地貌
-- @col T1_5_location_profile.atmosphere | 氛围与感官特征
-- @col T1_5_location_profile.rules_note | 该地点的特殊规则
CREATE TABLE T1_5_location_profile (
  entity_id  INTEGER PRIMARY KEY REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  parent_id  INTEGER REFERENCES T1_2_entity(id),
  kind       TEXT,
  geography  TEXT,
  atmosphere TEXT,
  rules_note TEXT
) STRICT;

-- @table T1_6_faction_profile | 势力档案。kind='faction' 的实体自动建档。
-- @col T1_6_faction_profile.entity_id | entity_id
-- @col T1_6_faction_profile.goal | 势力目标
-- @col T1_6_faction_profile.resources | 资源与筹码
-- @col T1_6_faction_profile.ideology | 意识形态
-- @col T1_6_faction_profile.rules_text | 内部规矩
-- @col T1_6_faction_profile.leader_entity_id | 领袖
-- @col T1_6_faction_profile.territory_entity_id | 地盘
CREATE TABLE T1_6_faction_profile (
  entity_id           INTEGER PRIMARY KEY REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  goal                TEXT,
  resources           TEXT,
  ideology            TEXT,
  rules_text          TEXT,
  leader_entity_id    INTEGER REFERENCES T1_2_entity(id),
  territory_entity_id INTEGER REFERENCES T1_2_entity(id)
) STRICT;

-- @table T1_7_relation | 实体之间的关系本身；起止时间记在 relation_beat。
-- @col T1_7_relation.id | id
-- @col T1_7_relation.from_entity_id | from_entity_id
-- @col T1_7_relation.to_entity_id | to_entity_id
-- @col T1_7_relation.kind | 关系类型：亲缘 / 敌对 / 交易 等
-- @col T1_7_relation.label | 关系的中文说法
-- @col T1_7_relation.directed | 是否有方向：1 有，0 无
-- @col T1_7_relation.strength | 强度，1 最弱 5 最强
-- @col T1_7_relation.description | 关系的具体说明
CREATE TABLE T1_7_relation (
  id             INTEGER PRIMARY KEY,
  from_entity_id INTEGER NOT NULL REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  to_entity_id   INTEGER NOT NULL REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  kind           TEXT    NOT NULL,
  label          TEXT,
  directed       INTEGER NOT NULL DEFAULT 1
                 CHECK (directed IN (0,1)),
  strength       INTEGER NOT NULL DEFAULT 3
                 CHECK (strength BETWEEN 1 AND 5),
  description    TEXT,
  CHECK (from_entity_id <> to_entity_id)
) STRICT;

-- @table T1_8_world_rule | 世界规则。故事里不能违反的硬设定。
-- @col T1_8_world_rule.id | id
-- @col T1_8_world_rule.kind | 规则类别 | 枚举: physical=物理法则; social=社会规则; magic=超自然规则; tech=技术设定; legal=法律/制度; other=其他
-- @col T1_8_world_rule.name | 规则名称
-- @col T1_8_world_rule.statement | 规则内容
-- @col T1_8_world_rule.cost | 违反或使用它的代价
-- @col T1_8_world_rule.limits | 边界与限制
-- @col T1_8_world_rule.exceptions | 例外
-- @col T1_8_world_rule.enforcement | 由谁以什么方式执行
-- @col T1_8_world_rule.description | 规则的补充说明
CREATE TABLE T1_8_world_rule (
  id          INTEGER PRIMARY KEY,
  kind        TEXT    NOT NULL DEFAULT 'social'
              CHECK (kind IN ('physical','social','magic','tech','legal','other')),
  name        TEXT    NOT NULL,
  statement   TEXT    NOT NULL,
  cost        TEXT,
  limits      TEXT,
  exceptions  TEXT,
  enforcement TEXT,
  description TEXT
) STRICT;

-- @table T1_9_plotline | 情节线。主线、对手线、感情线各成一条。
-- @col T1_9_plotline.id | id
-- @col T1_9_plotline.kind | 线索类型 | 枚举: main=主线; sub=支线; romance=感情线; revenge=复仇线; mystery=悬疑线; growth=成长线; other=其他
-- @col T1_9_plotline.name | 线索名称
-- @col T1_9_plotline.premise | 这条线要解决的问题
CREATE TABLE T1_9_plotline (
  id      INTEGER PRIMARY KEY,
  kind    TEXT    NOT NULL DEFAULT 'main'
          CHECK (kind IN ('main','sub','romance','revenge','mystery','growth','other')),
  name    TEXT    NOT NULL,
  premise TEXT
) STRICT;

-- @table T1_10_theme | 主题与母题。
-- @col T1_10_theme.id | id
-- @col T1_10_theme.name | 主题名称
-- @col T1_10_theme.statement | 主题陈述
-- @col T1_10_theme.motif | 承载主题的母题与意象
-- @col T1_10_theme.description | 主题的补充说明
CREATE TABLE T1_10_theme (
  id        INTEGER PRIMARY KEY,
  name      TEXT    NOT NULL,
  statement   TEXT,
  motif       TEXT,
  description TEXT
) STRICT;

-- @table T2_1_beat | 情节点，故事的最小单元。一次不可再分的价值翻转。
-- @col T2_1_beat.id | id
-- @col T2_1_beat.timeline_id | 所属时间线；空表示主线
-- @col T2_1_beat.ordinal | 全剧顺序，唯一
-- @col T2_1_beat.title | 一句话概括
-- @col T2_1_beat.summary | 这段发生了什么
-- @col T2_1_beat.function_tag | 结构功能：铺垫 / 转折 / 揭示 等
-- @col T2_1_beat.goal | 谁想要什么
-- @col T2_1_beat.obstacle | 阻碍
-- @col T2_1_beat.outcome | 结果
-- @col T2_1_beat.value_from | 起点价值
-- @col T2_1_beat.value_to | 终点价值
-- @col T2_1_beat.emotion | 情绪值，-5 最负面 5 最正面
-- @col T2_1_beat.tension | 张力，0 最松 10 最紧
-- @col T2_1_beat.story_time_text | 故事内时间，自由文本
-- @col T2_1_beat.story_time_order | 故事内时间排序（跨时间线全局，1=最早），用于闪回对齐；与叙事顺序 ordinal 相互独立
-- @col T2_1_beat.location_entity_id | 发生地点
-- @col T2_1_beat.pov_entity_id | 视角人物
CREATE TABLE T2_1_beat (
  id                INTEGER PRIMARY KEY,
  timeline_id       INTEGER REFERENCES T1_1_timeline(id),
  ordinal           INTEGER NOT NULL,
  title             TEXT    NOT NULL,
  summary           TEXT,
  function_tag      TEXT,
  goal              TEXT,
  obstacle          TEXT,
  outcome           TEXT,
  value_from        TEXT,
  value_to          TEXT,
  emotion           INTEGER NOT NULL DEFAULT 0
                    CHECK (emotion BETWEEN -5 AND 5),
  tension           INTEGER NOT NULL DEFAULT 0
                    CHECK (tension BETWEEN 0 AND 10),
  story_time_text   TEXT,
  story_time_order  INTEGER,
  location_entity_id INTEGER REFERENCES T1_2_entity(id),
  pov_entity_id     INTEGER REFERENCES T1_2_entity(id),
  UNIQUE (ordinal)
) STRICT;

-- @table T2_2_beat_entity | 人物在拍中的参与方式。
-- @col T2_2_beat_entity.beat_id | beat_id
-- @col T2_2_beat_entity.entity_id | entity_id
-- @col T2_2_beat_entity.role | 行动者 / 在场见证者 / 被提及 / 场所 | 枚举: actor=行动者; witness=在场见证; mentioned=只被提及，不在场; location=场所
-- @col T2_2_beat_entity.appearance | 人物服装 / 场景细节
-- @col T2_2_beat_entity.emotion | 人物表情
CREATE TABLE T2_2_beat_entity (
  beat_id   INTEGER NOT NULL REFERENCES T2_1_beat(id) ON DELETE CASCADE,
  entity_id INTEGER NOT NULL REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  role      TEXT    NOT NULL DEFAULT 'actor'
            CHECK (role IN ('actor','witness','mentioned','location')),
  appearance TEXT,
  emotion    TEXT,
  PRIMARY KEY (beat_id, entity_id)
) STRICT;

-- @table T2_3_beat_edge | 拍与拍之间的因果边。时间先后不算因果。
-- @col T2_3_beat_edge.id | id
-- @col T2_3_beat_edge.from_beat_id | from_beat_id
-- @col T2_3_beat_edge.to_beat_id | to_beat_id
-- @col T2_3_beat_edge.kind | 因果类型 | 枚举: causes=A 直接导致 B; enables=A 使 B 成为可能; blocks=A 阻碍 B; prevents=A 使 B 不可能发生; echoes=A 与 B 呼应（非因果）
-- @col T2_3_beat_edge.description | 为什么是这条边
CREATE TABLE T2_3_beat_edge (
  id           INTEGER PRIMARY KEY,
  from_beat_id INTEGER NOT NULL REFERENCES T2_1_beat(id) ON DELETE CASCADE,
  to_beat_id   INTEGER NOT NULL REFERENCES T2_1_beat(id) ON DELETE CASCADE,
  kind         TEXT    NOT NULL DEFAULT 'causes'
               CHECK (kind IN ('causes','enables','blocks','prevents','echoes')),
  description  TEXT,
  UNIQUE (from_beat_id, to_beat_id, kind),
  CHECK (from_beat_id <> to_beat_id)
) STRICT;

-- @table T2_4_foreshadow | 伏笔本体；埋设/回收/反转发生在哪一拍记在 foreshadow_beat。
-- @col T2_4_foreshadow.id | id
-- @col T2_4_foreshadow.subject | 埋伏笔的对象或信息
-- @col T2_4_foreshadow.kind | 伏笔类型 | 枚举: mystery=谜面布设：宏观悬念，读者被抛出一个待解的问题; character_secret=角色秘密：人物信息差，某角色隐瞒的事实; world_mystery=世界观悬疑：规则、历史或真相未明; relationship_tension=关系张力：人物间未说破的冲突或依赖; prophecy=预言：明示未来，制造宿命感; chekhov_gun=契诃夫之枪：引入即须回收的具体物件或细节; unfinished_business=未竟事业：人物弧线上的未完成承诺或目标; hidden_identity=隐藏身份：身份信息差，真身待揭; other=其他
-- @col T2_4_foreshadow.importance | 伏笔对主线/人物弧/主题的重要度，1 可忽略 5 核心
-- @col T2_4_foreshadow.description | 伏笔的补充说明
-- 说明：subject 全局唯一，同一对象不因类型不同而建两条；类型冲突时保留首次判定的类型。
CREATE TABLE T2_4_foreshadow (
  id             INTEGER PRIMARY KEY,
  subject        TEXT    NOT NULL,
  kind           TEXT    NOT NULL DEFAULT 'chekhov_gun'
                 CHECK (kind IN ('mystery','character_secret','world_mystery',
                                 'relationship_tension','prophecy','chekhov_gun',
                                 'unfinished_business','hidden_identity','other')),
  importance     INTEGER NOT NULL DEFAULT 3
                 CHECK (importance BETWEEN 1 AND 5),
  description    TEXT,
  UNIQUE (subject)
) STRICT;

-- @table T2_5_fact | 事实。真值与「读者何时知道」分开记录。
-- @col T2_5_fact.id | id
-- @col T2_5_fact.statement | 事实命题，一句话
-- @col T2_5_fact.kind | 事实类别 | 枚举: identity=身份类事实; secret=秘密; event=已发生的事件; ability=能力/限制; relationship=关系事实; world=世界设定; possession=?
-- @col T2_5_fact.truth | 客观真假：1 真，0 假
-- @col T2_5_fact.about_entity_id | 事实关于哪个实体
-- @col T2_5_fact.reader_reveal_beat_id | 读者得知的拍；-1 表示尚未揭示
-- @col T2_5_fact.importance | 重要性，1 最低 5 最高
-- @col T2_5_fact.description | 事实的补充说明
CREATE TABLE T2_5_fact (
  id                    INTEGER PRIMARY KEY,
  statement             TEXT    NOT NULL,
  kind                  TEXT    NOT NULL DEFAULT 'event'
                        CHECK (kind IN ('identity','secret','event','ability',
                                        'relationship','world','possession')),
  truth                 INTEGER NOT NULL DEFAULT 1
                        CHECK (truth IN (0,1)),
  about_entity_id       INTEGER REFERENCES T1_2_entity(id),
  reader_reveal_beat_id INTEGER NOT NULL DEFAULT -1,
  importance            INTEGER NOT NULL DEFAULT 3
                        CHECK (importance BETWEEN 1 AND 5),
  description           TEXT
) STRICT;

-- @table T2_6_knowledge | 角色认知。同一个事实在不同角色身上有不同状态。
-- @col T2_6_knowledge.id | id
-- @col T2_6_knowledge.fact_id | fact_id
-- @col T2_6_knowledge.entity_id | entity_id
-- @col T2_6_knowledge.state | 知道 / 怀疑 / 不知情 / 被误导 | 枚举: knows=知道且正确; suspects=怀疑但不确定; unaware=不知道; misled=知道的是错的（被误导）
-- @col T2_6_knowledge.since_beat_id | 从哪一拍起处于该状态
-- @col T2_6_knowledge.learned_from | 信息来源
-- @col T2_6_knowledge.description | 这条认知的补充说明
CREATE TABLE T2_6_knowledge (
  id            INTEGER PRIMARY KEY,
  fact_id       INTEGER NOT NULL REFERENCES T2_5_fact(id) ON DELETE CASCADE,
  entity_id     INTEGER NOT NULL REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  state         TEXT    NOT NULL DEFAULT 'knows'
                CHECK (state IN ('knows','suspects','unaware','misled')),
  since_beat_id INTEGER NOT NULL REFERENCES T2_1_beat(id),
  learned_from  TEXT,
  description   TEXT,
  UNIQUE (fact_id, entity_id, since_beat_id)
) STRICT;

-- @table T2_7_state_change | 状态变更。人物属性或处境在某一拍发生的变化。
-- @col T2_7_state_change.id | id
-- @col T2_7_state_change.entity_id | entity_id
-- @col T2_7_state_change.beat_id | beat_id
-- @col T2_7_state_change.field | 变化字段 | 枚举: status=身份/处境状态; location=所在地; identity=身份认知; ability=能力; possession=持有物; appearance=外貌; affiliation=归属
-- @col T2_7_state_change.old_value | 变化前的值
-- @col T2_7_state_change.new_value | 变化后的值
-- @col T2_7_state_change.cause | 因何而变
CREATE TABLE T2_7_state_change (
  id         INTEGER PRIMARY KEY,
  entity_id  INTEGER NOT NULL REFERENCES T1_2_entity(id) ON DELETE CASCADE,
  beat_id    INTEGER NOT NULL REFERENCES T2_1_beat(id) ON DELETE CASCADE,
  field      TEXT    NOT NULL
             CHECK (field IN ('status','location','identity','ability',
                              'possession','appearance','affiliation')),
  old_value  TEXT,
  new_value  TEXT,
  cause      TEXT
) STRICT;

-- @table T2_8_foreshadow_beat | 伏笔在某一拍的状态事件。
-- @col T2_8_foreshadow_beat.foreshadow_id | 伏笔
-- @col T2_8_foreshadow_beat.beat_id | 发生的拍
-- @col T2_8_foreshadow_beat.status | 事件；同一伏笔可有多条 emphasized，但 planted/paid/subverted 各只能有一条 | 枚举: planted=埋设; emphasized=强调/强化（埋设之后的再次点题、加深印象或误导，不是简单提及）; paid=回收; subverted=反转式回收（推翻预期）
-- @col T2_8_foreshadow_beat.description | 这一拍对该伏笔的作用
CREATE TABLE T2_8_foreshadow_beat (
  foreshadow_id INTEGER NOT NULL REFERENCES T2_4_foreshadow(id) ON DELETE CASCADE,
  status        TEXT    NOT NULL
                CHECK (status IN ('planted','emphasized','paid','subverted')),
  beat_id       INTEGER NOT NULL REFERENCES T2_1_beat(id) ON DELETE CASCADE,
  description   TEXT    NOT NULL DEFAULT '',
  PRIMARY KEY (foreshadow_id, beat_id, status)
) STRICT;

CREATE UNIQUE INDEX ux_fb_single_plant ON T2_8_foreshadow_beat(foreshadow_id)
  WHERE status = 'planted';

-- @table T2_9_relation_beat | 关系事件：开始、变化、结束。
-- @col T2_9_relation_beat.relation_id | 关系
-- @col T2_9_relation_beat.status | 事件 | 枚举: start=开始; changed=公开程度变化; end=结束
-- @col T2_9_relation_beat.beat_id | 发生的拍
-- @col T2_9_relation_beat.publicity | 这一拍之后的公开程度 | 枚举: public=公开; secret=秘密; rumored=传闻
-- @col T2_9_relation_beat.description | 这一拍对该关系的作用
CREATE TABLE T2_9_relation_beat (
  relation_id INTEGER NOT NULL REFERENCES T1_7_relation(id) ON DELETE CASCADE,
  status      TEXT    NOT NULL CHECK (status IN ('start','changed','end')),
  beat_id     INTEGER NOT NULL REFERENCES T2_1_beat(id) ON DELETE CASCADE,
  publicity   TEXT    NOT NULL DEFAULT 'public'
              CHECK (publicity IN ('public','secret','rumored')),
  description TEXT    NOT NULL DEFAULT '',
  PRIMARY KEY (relation_id, beat_id, status)
) STRICT;

CREATE UNIQUE INDEX ux_relation_single_start ON T2_9_relation_beat(relation_id)
  WHERE status = 'start';
CREATE UNIQUE INDEX ux_relation_single_end ON T2_9_relation_beat(relation_id)
  WHERE status = 'end';

-- @table T2_10_alias_beat | 称呼的起止事件。
-- @col T2_10_alias_beat.alias_id | 称呼
-- @col T2_10_alias_beat.status | 事件 | 枚举: start=开始使用; end=不再使用
-- @col T2_10_alias_beat.beat_id | 发生的拍
-- @col T2_10_alias_beat.description | 这一拍对该称呼起止的作用
CREATE TABLE T2_10_alias_beat (
  alias_id INTEGER NOT NULL REFERENCES T1_3_alias(id) ON DELETE CASCADE,
  status   TEXT    NOT NULL CHECK (status IN ('start','end')),
  beat_id  INTEGER NOT NULL REFERENCES T2_1_beat(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (alias_id, status)
) STRICT;

-- @table T3_5_manuscript | 稿件。一本稿件是一次改编的产物，字数由各集触发器汇总（禁止手填）。
-- @col T3_5_manuscript.id | id
-- @col T3_5_manuscript.title | 稿件名（多卷合集时=各卷名，如「三体I」；单本可为空）
-- @col T3_5_manuscript.logline | 本稿一句话总结（多卷合集时=该卷内容）
-- @col T3_5_manuscript.premise | 本稿的前提与核心设定
-- @col T3_5_manuscript.theme_line | 本稿的主题句，一句话
-- @col T3_5_manuscript.form | 产物形态 | 枚举: novel=长篇小说; short_story=短篇小说; script=剧本; treatment=梗概; synopsis=简介; outline=大纲
-- @col T3_5_manuscript.word_count | 总字数：由各集 sums 触发器自动汇总，插入时必须为 0（禁止手填）
-- @col T3_5_manuscript.duration_sec | 总时长：仅 script 由各集触发器汇总，其他体裁为 NULL
-- @col T3_5_manuscript.parent_manuscript_id | 上一本稿件
-- @col T3_5_manuscript.created_at | created_at
CREATE TABLE T3_5_manuscript (
  id             INTEGER PRIMARY KEY,
  title          TEXT,
  logline        TEXT,
  premise        TEXT,
  theme_line     TEXT,
  form           TEXT    NOT NULL
                 CHECK (form IN ('novel','short_story','script','treatment',
                                 'synopsis','outline')),
  word_count     INTEGER NOT NULL DEFAULT 0
                 CHECK (word_count >= 0),
  duration_sec   INTEGER,
  parent_manuscript_id INTEGER REFERENCES T3_5_manuscript(id),
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- @table T3_1_episode | 集或章。字数由场汇总；时长仅 script 由场汇总。
-- @col T3_1_episode.id | id
-- @col T3_1_episode.no | 集号或章号
-- @col T3_1_episode.title | 集名
-- @col T3_1_episode.logline | 本集一句话
-- @col T3_1_episode.hook | 开场钩子
-- @col T3_1_episode.cliffhanger | 结尾卡点
-- @col T3_1_episode.reversal | 本集核心反转（谁以为 X → 实际 Y）
-- @col T3_1_episode.duration_sec | 时长秒数：仅 script 由场触发器汇总，其他体裁为 NULL
-- @col T3_1_episode.word_count | 集字数：由场 sums 触发器自动汇总，插入时必须为 0（禁止手填）
-- @col T3_1_episode.manuscript_id | manuscript_id
CREATE TABLE T3_1_episode (
  id           INTEGER PRIMARY KEY,
  no           INTEGER NOT NULL,
  title        TEXT,
  logline      TEXT,
  hook         TEXT,
  cliffhanger  TEXT,
  reversal     TEXT,
  duration_sec INTEGER,
  word_count   INTEGER NOT NULL DEFAULT 0
               CHECK (word_count >= 0),
  manuscript_id     INTEGER NOT NULL REFERENCES T3_5_manuscript(id) ON DELETE CASCADE,
  UNIQUE (manuscript_id, no)
) STRICT;

-- @table T3_2_scene | 场。无镜头时直接保存正文。
-- @col T3_2_scene.id | id
-- @col T3_2_scene.episode_id | episode_id
-- @col T3_2_scene.ordinal | 场内序号
-- @col T3_2_scene.slugline | 场景标题行
-- @col T3_2_scene.int_ext | 内景 / 外景 | 枚举: 内=内景; 外=外景; 内外=内外景交界或无法判定
-- @col T3_2_scene.location_entity_id | 场景地点
-- @col T3_2_scene.time_of_day | 时间 | 枚举: 日=白天; 夜=夜晚; 晨=清晨; 黄昏=黄昏; 不定=不明确或跨时段
-- @col T3_2_scene.story_time_text | 故事内时间
-- @col T3_2_scene.summary | 这场发生什么
-- @col T3_2_scene.duration_sec | 目标时长秒数：仅 script 使用，其他体裁为 NULL
-- @col T3_2_scene.word_count | 场的真实字数（拆书取原文区间，创作取成稿字数）
-- @col T3_2_scene.pov_entity_id | 视角人物
-- @col T3_2_scene.bgm | 配乐描述或指定音乐
-- @col T3_2_scene.body_md | Markdown 正文
CREATE TABLE T3_2_scene (
  id                 INTEGER PRIMARY KEY,
  episode_id         INTEGER NOT NULL REFERENCES T3_1_episode(id) ON DELETE CASCADE,
  ordinal            INTEGER NOT NULL,
  slugline           TEXT,
  int_ext            TEXT
                     CHECK (int_ext IN ('内','外','内外')),
  location_entity_id INTEGER REFERENCES T1_2_entity(id),
  time_of_day        TEXT
                     CHECK (time_of_day IN ('日','夜','晨','黄昏','不定')),
  story_time_text    TEXT,
  summary            TEXT,
  duration_sec       INTEGER,
  word_count         INTEGER NOT NULL DEFAULT 0
                     CHECK (word_count >= 0),
  pov_entity_id      INTEGER REFERENCES T1_2_entity(id),
  bgm                TEXT,
  body_md TEXT NOT NULL DEFAULT '',
  UNIQUE (episode_id, ordinal)
) STRICT;

-- @table T3_3_scene_beat | 场与情节点的映射。一个情节点可以进多场；一场可以进多个情节点。
-- @col T3_3_scene_beat.scene_id | scene_id
-- @col T3_3_scene_beat.beat_id | beat_id
CREATE TABLE T3_3_scene_beat (
  scene_id     INTEGER NOT NULL REFERENCES T3_2_scene(id) ON DELETE CASCADE,
  beat_id      INTEGER NOT NULL REFERENCES T2_1_beat(id) ON DELETE CASCADE,
  PRIMARY KEY (scene_id, beat_id)
) STRICT;

-- @table T3_4_shot | 镜头。一个镜头属于一个场；技术字段来自视觉分析，不来自文本。
-- @col T3_4_shot.id | 主键
-- @col T3_4_shot.scene_id | 所属场
-- @col T3_4_shot.ordinal | 场内镜号，从 1 开始
-- @col T3_4_shot.start_ms | 起始时间码（毫秒，含）
-- @col T3_4_shot.end_ms | 结束时间码（毫秒，不含）
-- @col T3_4_shot.time_ms | 镜头持续时长（毫秒）= end_ms - start_ms
-- @col T3_4_shot.shot_size | 景别 | 枚举: 特写=特写; 近景=近景; 中景=中景; 远景=远景
-- @col T3_4_shot.camera_pos | 相机中心位置（自由文本，如「画面左侧，齐胸」）
-- @col T3_4_shot.camera_mov | 运动 | 枚举: 定=定; 拉=拉; 推=推
-- @col T3_4_shot.camera_zoom | 对焦（如「前景清晰，背景虚化」）
-- @col T3_4_shot.camera_angle | 角度 | 枚举: 平=平; 俯=俯; 仰=仰
-- @col T3_4_shot.effect | 特效（转场/滤镜/花字，best-effort）
-- @col T3_4_shot.description | 画面描述，一句话
-- @col T3_4_shot.body_md | Markdown 正文
CREATE TABLE T3_4_shot (
  id            INTEGER PRIMARY KEY,
  scene_id      INTEGER NOT NULL REFERENCES T3_2_scene(id) ON DELETE CASCADE,
  ordinal       INTEGER NOT NULL,
  start_ms      INTEGER NOT NULL CHECK (start_ms >= 0),
  end_ms        INTEGER NOT NULL CHECK (end_ms > start_ms),
  time_ms       INTEGER NOT NULL CHECK (time_ms = end_ms - start_ms),
  shot_size     TEXT CHECK (shot_size IN ('特写','近景','中景','远景')),
  camera_pos    TEXT,
  camera_mov    TEXT CHECK (camera_mov IN ('定','拉','推')),
  camera_zoom   TEXT,
  camera_angle  TEXT CHECK (camera_angle IN ('平','俯','仰')),
  effect        TEXT,
  description   TEXT,
  body_md TEXT NOT NULL DEFAULT '',
  UNIQUE (scene_id, ordinal)
) STRICT;

CREATE INDEX ix_shot_scene ON T3_4_shot(scene_id, ordinal);

CREATE TRIGGER trg_entity_character_profile
AFTER INSERT ON T1_2_entity WHEN NEW.kind = 'character'
BEGIN
  INSERT OR IGNORE INTO T1_4_character_profile (entity_id) VALUES (NEW.id);
END;

CREATE TRIGGER trg_entity_location_profile
AFTER INSERT ON T1_2_entity WHEN NEW.kind = 'location'
BEGIN
  INSERT OR IGNORE INTO T1_5_location_profile (entity_id) VALUES (NEW.id);
END;

CREATE TRIGGER trg_entity_faction_profile
AFTER INSERT ON T1_2_entity WHEN NEW.kind = 'faction'
BEGIN
  INSERT OR IGNORE INTO T1_6_faction_profile (entity_id) VALUES (NEW.id);
END;

CREATE TRIGGER trg_entity_rekind_character
AFTER UPDATE OF kind ON T1_2_entity WHEN NEW.kind = 'character'
BEGIN
  INSERT OR IGNORE INTO T1_4_character_profile (entity_id) VALUES (NEW.id);
END;

CREATE TRIGGER trg_entity_rekind_location
AFTER UPDATE OF kind ON T1_2_entity WHEN NEW.kind = 'location'
BEGIN
  INSERT OR IGNORE INTO T1_5_location_profile (entity_id) VALUES (NEW.id);
END;

CREATE TRIGGER trg_entity_rekind_faction
AFTER UPDATE OF kind ON T1_2_entity WHEN NEW.kind = 'faction'
BEGIN
  INSERT OR IGNORE INTO T1_6_faction_profile (entity_id) VALUES (NEW.id);
END;

CREATE TRIGGER trg_scene_sum_to_episode_ins
AFTER INSERT ON T3_2_scene
BEGIN
  UPDATE T3_1_episode
     SET word_count = (SELECT COALESCE(SUM(word_count), 0)
                         FROM T3_2_scene WHERE episode_id = NEW.episode_id)
   WHERE id = NEW.episode_id;
END;

CREATE TRIGGER trg_scene_sum_to_episode_upd
AFTER UPDATE OF word_count, episode_id ON T3_2_scene
BEGIN
  UPDATE T3_1_episode
     SET word_count = (SELECT COALESCE(SUM(word_count), 0)
                         FROM T3_2_scene WHERE episode_id = OLD.episode_id)
   WHERE id = OLD.episode_id;
  UPDATE T3_1_episode
     SET word_count = (SELECT COALESCE(SUM(word_count), 0)
                         FROM T3_2_scene WHERE episode_id = NEW.episode_id)
   WHERE id = NEW.episode_id;
END;

CREATE TRIGGER trg_scene_sum_to_episode_del
AFTER DELETE ON T3_2_scene
BEGIN
  UPDATE T3_1_episode
     SET word_count = (SELECT COALESCE(SUM(word_count), 0)
                         FROM T3_2_scene WHERE episode_id = OLD.episode_id)
   WHERE id = OLD.episode_id;
END;

CREATE TRIGGER trg_episode_sum_to_manuscript_ins
AFTER INSERT ON T3_1_episode
BEGIN
  UPDATE T3_5_manuscript
     SET word_count = (SELECT COALESCE(SUM(word_count), 0)
                         FROM T3_1_episode WHERE manuscript_id = NEW.manuscript_id)
   WHERE id = NEW.manuscript_id;
END;

CREATE TRIGGER trg_episode_sum_to_manuscript_upd
AFTER UPDATE OF word_count, manuscript_id ON T3_1_episode
BEGIN
  UPDATE T3_5_manuscript
     SET word_count = (SELECT COALESCE(SUM(word_count), 0)
                         FROM T3_1_episode WHERE manuscript_id = OLD.manuscript_id)
   WHERE id = OLD.manuscript_id;
  UPDATE T3_5_manuscript
     SET word_count = (SELECT COALESCE(SUM(word_count), 0)
                         FROM T3_1_episode WHERE manuscript_id = NEW.manuscript_id)
   WHERE id = NEW.manuscript_id;
END;

CREATE TRIGGER trg_episode_sum_to_manuscript_del
AFTER DELETE ON T3_1_episode
BEGIN
  UPDATE T3_5_manuscript
     SET word_count = (SELECT COALESCE(SUM(word_count), 0)
                         FROM T3_1_episode WHERE manuscript_id = OLD.manuscript_id)
   WHERE id = OLD.manuscript_id;
END;

CREATE TRIGGER trg_episode_wordcount_insert
BEFORE INSERT ON T3_1_episode
WHEN NEW.word_count <> 0
BEGIN
  SELECT RAISE(ABORT, 'episode.word_count 由触发器从场汇总，插入时必须为 0');
END;

CREATE TRIGGER trg_manuscript_wordcount_insert
BEFORE INSERT ON T3_5_manuscript
WHEN NEW.word_count <> 0
BEGIN
  SELECT RAISE(ABORT, 'manuscript.word_count 由触发器从集汇总，插入时必须为 0');
END;

CREATE TRIGGER trg_foreshadow_beat_terminal_once
BEFORE INSERT ON T2_8_foreshadow_beat
WHEN NEW.status IN ('paid','subverted')
 AND EXISTS (SELECT 1 FROM T2_8_foreshadow_beat x
              WHERE x.foreshadow_id = NEW.foreshadow_id
                AND x.status IN ('paid','subverted'))
BEGIN
  SELECT RAISE(ABORT, '一个伏笔只能有一个回收或反转事件');
END;

CREATE TRIGGER trg_foreshadow_beat_after_plant
BEFORE INSERT ON T2_8_foreshadow_beat
WHEN NEW.status IN ('paid','subverted')
 AND NOT EXISTS (
   SELECT 1 FROM T2_8_foreshadow_beat x
     JOIN T2_1_beat pb ON pb.id = x.beat_id
     JOIN T2_1_beat nb ON nb.id = NEW.beat_id
    WHERE x.foreshadow_id = NEW.foreshadow_id
      AND x.status = 'planted' AND pb.ordinal < nb.ordinal)
BEGIN
  SELECT RAISE(ABORT, '回收/反转必须晚于埋设');
END;

CREATE TRIGGER trg_relation_beat_after_start
BEFORE INSERT ON T2_9_relation_beat
WHEN NEW.status = 'end'
 AND NOT EXISTS (
   SELECT 1 FROM T2_9_relation_beat x
     JOIN T2_1_beat sb ON sb.id = x.beat_id
     JOIN T2_1_beat nb ON nb.id = NEW.beat_id
    WHERE x.relation_id = NEW.relation_id
      AND x.status = 'start' AND sb.ordinal <= nb.ordinal)
BEGIN
  SELECT RAISE(ABORT, '关系结束不能早于开始');
END;

CREATE TRIGGER trg_relation_beat_changed_after_start
BEFORE INSERT ON T2_9_relation_beat
WHEN NEW.status = 'changed'
 AND NOT EXISTS (
   SELECT 1 FROM T2_9_relation_beat x
     JOIN T2_1_beat sb ON sb.id = x.beat_id
     JOIN T2_1_beat nb ON nb.id = NEW.beat_id
    WHERE x.relation_id = NEW.relation_id
      AND x.status = 'start' AND sb.ordinal <= nb.ordinal)
BEGIN
  SELECT RAISE(ABORT, '关系变化必须晚于开始');
END;

CREATE TRIGGER trg_alias_beat_after_start
BEFORE INSERT ON T2_10_alias_beat
WHEN NEW.status = 'end'
 AND NOT EXISTS (
   SELECT 1 FROM T2_10_alias_beat x
     JOIN T2_1_beat sb ON sb.id = x.beat_id
     JOIN T2_1_beat nb ON nb.id = NEW.beat_id
    WHERE x.alias_id = NEW.alias_id
      AND x.status = 'start' AND sb.ordinal <= nb.ordinal)
BEGIN
  SELECT RAISE(ABORT, '称呼结束不能早于开始');
END;

-- @table T2_11_beat_plotline | 拍与情节线的多对多关系：一条拍可以同时推进多条线，并说明它对每条线的作用。
-- @col T2_11_beat_plotline.beat_id | 拍 id
-- @col T2_11_beat_plotline.plotline_id | 情节线 id
-- @col T2_11_beat_plotline.description | 这一拍对该线的作用，如「推进」「埋线」「回收」「转折」
CREATE TABLE T2_11_beat_plotline (
  beat_id           INTEGER NOT NULL REFERENCES T2_1_beat(id)      ON DELETE CASCADE,
  plotline_id       INTEGER NOT NULL REFERENCES T1_9_plotline(id)  ON DELETE CASCADE,
  description       TEXT    NOT NULL DEFAULT '',
  PRIMARY KEY (beat_id, plotline_id)
) STRICT;

CREATE INDEX ix_beat_plotline_plot ON T2_11_beat_plotline(plotline_id);

CREATE VIEW v_review_queue AS
SELECT 'entity' AS source, e.id AS ref_id, 'T1_2_entity' AS target_table, e.id AS target_id,
       'missing_field' AS issue, 'warn' AS severity, '实体没有描述：' || e.name AS detail
  FROM T1_2_entity e
 WHERE e.description IS NULL OR e.description = ''
 UNION ALL
SELECT 'entity', e.id, 'T1_2_entity', e.id, 'placeholder', 'warn',
       '占位实体待替换：' || e.name
  FROM T1_2_entity e
 WHERE e.description LIKE '【待定】%'
 UNION ALL
SELECT 'entity', e.id, 'T1_2_entity', e.id, 'suspicious_kind', 'warn',
       'kind=character 但名字像地点或泛称：' || e.name
  FROM T1_2_entity e
 WHERE e.kind = 'character'
   AND (e.name LIKE '%屋%' OR e.name LIKE '%街%' OR e.name LIKE '%店%' OR e.name LIKE '%院%'
        OR e.name LIKE '%门口%' OR e.name LIKE '%门外%' OR e.name LIKE '%家中%' OR e.name LIKE '%屋中%'
        OR e.name LIKE '%街上%' OR e.name LIKE '%路上%' OR e.name LIKE '%道%' OR e.name LIKE '%外%'
        OR e.name LIKE '%中%' OR e.name LIKE '%内%' OR e.name LIKE '%口%'
        OR e.name IN ('大家','众人','所有人','人们','两人','他们','小姐','先生','太太','老板娘'))
 UNION ALL
SELECT 'beat', b.id, 'T2_1_beat', b.id, 'unmapped', 'error', '情节点没有进任何一集：' || b.title
  FROM T2_1_beat b
 WHERE EXISTS (SELECT 1 FROM T3_1_episode)
   AND NOT EXISTS (SELECT 1 FROM T3_3_scene_beat sb WHERE sb.beat_id = b.id)
 UNION ALL
SELECT 'beat', b.id, 'T2_1_beat', b.id, 'missing_field', 'info',
       '情节点缺情绪或张力值：' || b.title
  FROM T2_1_beat b
 WHERE b.emotion IS NULL OR b.tension IS NULL
 UNION ALL
SELECT 'foreshadow', f.id, 'T2_4_foreshadow', f.id, 'unplanted', 'error',
       '伏笔没有任何事件（连提及都没有）：' || f.subject
  FROM T2_4_foreshadow f
 WHERE NOT EXISTS (SELECT 1 FROM T2_8_foreshadow_beat x
                    WHERE x.foreshadow_id = f.id)
 UNION ALL
SELECT 'foreshadow', f.id, 'T2_4_foreshadow', f.id, 'emphasized_without_plant', 'warn',
       '有强调事件但没有埋设：' || f.subject
  FROM T2_4_foreshadow f
 WHERE NOT EXISTS (SELECT 1 FROM T2_8_foreshadow_beat x
                    WHERE x.foreshadow_id = f.id AND x.status = 'planted')
   AND EXISTS (SELECT 1 FROM T2_8_foreshadow_beat x
                WHERE x.foreshadow_id = f.id AND x.status = 'emphasized')
 UNION ALL
SELECT 'foreshadow', f.id, 'T2_4_foreshadow', f.id, 'unpaid_foreshadow', 'warn',
       '已埋未收：' || f.subject
  FROM T2_4_foreshadow f
 WHERE EXISTS (SELECT 1 FROM T2_8_foreshadow_beat x
                WHERE x.foreshadow_id = f.id AND x.status = 'planted')
   AND NOT EXISTS (SELECT 1 FROM T2_8_foreshadow_beat x
                    WHERE x.foreshadow_id = f.id AND x.status IN ('paid','subverted'))
 UNION ALL
SELECT 'relation', r.id, 'T1_7_relation', r.id, 'open_relation', 'info',
       '关系未标结束拍：' || a.name || ' → ' || b.name || '（' || r.kind || '）'
  FROM T1_7_relation r
  JOIN T1_2_entity a ON a.id = r.from_entity_id
  JOIN T1_2_entity b ON b.id = r.to_entity_id
 WHERE NOT EXISTS (SELECT 1 FROM T2_9_relation_beat x
                    WHERE x.relation_id = r.id AND x.status = 'end')
 UNION ALL
SELECT 'beat', b.id, 'T2_1_beat', b.id, 'beat_missing_summary', 'warn',
                  '拍缺少摘要：' || b.title
           FROM T2_1_beat b WHERE COALESCE(TRIM(b.summary), '') = ''
 UNION ALL
SELECT 'beat', b.id, 'T2_1_beat', b.id, 'beat_without_participants', 'info',
                  '拍没有出场记录：' || b.title
           FROM T2_1_beat b WHERE NOT EXISTS (SELECT 1 FROM T2_2_beat_entity p WHERE p.beat_id=b.id)
 UNION ALL
SELECT 'foreshadow', f.id, 'T2_4_foreshadow', f.id, 'payoff_without_plant', 'warn',
                  '伏笔有回收事件但没有埋设：' || f.subject
           FROM T2_4_foreshadow f
           WHERE EXISTS (SELECT 1 FROM T2_8_foreshadow_beat x WHERE x.foreshadow_id=f.id AND x.status IN ('paid','subverted'))
             AND NOT EXISTS (SELECT 1 FROM T2_8_foreshadow_beat x WHERE x.foreshadow_id=f.id AND x.status='planted')
 UNION ALL
SELECT 'scene', s.id, 'T3_2_scene', s.id, 'scene_without_shots', 'info',
                      '同章已有镜头，此场缺少镜头：' || COALESCE(s.slugline, '场景 ' || s.ordinal)
               FROM T3_2_scene s
               WHERE NOT EXISTS (SELECT 1 FROM T3_4_shot t WHERE t.scene_id=s.id)
                 AND EXISTS (SELECT 1 FROM T3_2_scene other JOIN T3_4_shot t ON t.scene_id=other.id WHERE other.episode_id=s.episode_id)
 UNION ALL
SELECT 'shot', t.id, 'T3_4_shot', t.id, 'overlapping_shot', 'warn',
                      '镜头时间与同章其他镜头重叠：' || COALESCE(s.slugline, '场景 ' || s.ordinal) || ' · 镜头 ' || t.ordinal
               FROM T3_4_shot t JOIN T3_2_scene s ON s.id=t.scene_id
               WHERE EXISTS (
                   SELECT 1 FROM T3_2_scene other JOIN T3_4_shot earlier ON earlier.scene_id=other.id
                   WHERE other.episode_id=s.episode_id AND earlier.id != t.id
                     AND earlier.start_ms < t.end_ms AND earlier.end_ms > t.start_ms
                     AND (earlier.start_ms < t.start_ms OR (earlier.start_ms=t.start_ms AND earlier.id<t.id))
               )
 UNION ALL
SELECT 'beat', b.id, 'T2_1_beat', b.id, 'cause_after_effect', 'error',
       '因果拍在故事时间上晚于结果：' || MIN(a.title) || ' → ' || b.title
  FROM T2_3_beat_edge e
  JOIN T2_1_beat a ON a.id=e.from_beat_id
  JOIN T2_1_beat b ON b.id=e.to_beat_id
 WHERE e.kind='causes' AND a.story_time_order > b.story_time_order
 GROUP BY b.id
 UNION ALL
SELECT 'fact', f.id, 'T2_5_fact', f.id, 'missing_reveal_beat', 'error', '读者揭示拍已不存在：' || f.statement
  FROM T2_5_fact f
 WHERE f.reader_reveal_beat_id > 0
   AND NOT EXISTS (SELECT 1 FROM T2_1_beat b WHERE b.id=f.reader_reveal_beat_id)
 UNION ALL
SELECT 'foreshadow', f.id, 'T2_4_foreshadow', f.id, 'duplicate_payoff', 'error', '伏笔存在多个收尾：' || f.subject
  FROM T2_4_foreshadow f JOIN T2_8_foreshadow_beat x ON x.foreshadow_id=f.id
 WHERE x.status IN ('paid','subverted')
 GROUP BY f.id HAVING COUNT(*) > 1
 UNION ALL
SELECT 'foreshadow', f.id, 'T2_4_foreshadow', f.id, 'payoff_before_plant', 'error', '伏笔收尾早于或等于埋设拍：' || f.subject
  FROM T2_4_foreshadow f
 WHERE (SELECT MIN(b.ordinal) FROM T2_8_foreshadow_beat x JOIN T2_1_beat b ON b.id=x.beat_id
        WHERE x.foreshadow_id=f.id AND x.status IN ('paid','subverted'))
       <= (SELECT MIN(b.ordinal) FROM T2_8_foreshadow_beat x JOIN T2_1_beat b ON b.id=x.beat_id
           WHERE x.foreshadow_id=f.id AND x.status='planted');


-- 时长汇总：仅 script 体裁；其他体裁强制 NULL。
CREATE TRIGGER trg_scene_sum_duration_to_episode_ins
AFTER INSERT ON T3_2_scene
BEGIN
  UPDATE T3_1_episode
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = (SELECT manuscript_id FROM T3_1_episode WHERE id = NEW.episode_id)) = 'script'
       THEN (SELECT SUM(duration_sec) FROM T3_2_scene WHERE episode_id = NEW.episode_id)
       ELSE NULL END
   WHERE id = NEW.episode_id;
END;

CREATE TRIGGER trg_scene_sum_duration_to_episode_upd
AFTER UPDATE OF duration_sec, episode_id ON T3_2_scene
BEGIN
  UPDATE T3_1_episode
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = (SELECT manuscript_id FROM T3_1_episode WHERE id = OLD.episode_id)) = 'script'
       THEN (SELECT SUM(duration_sec) FROM T3_2_scene WHERE episode_id = OLD.episode_id)
       ELSE NULL END
   WHERE id = OLD.episode_id;
  UPDATE T3_1_episode
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = (SELECT manuscript_id FROM T3_1_episode WHERE id = NEW.episode_id)) = 'script'
       THEN (SELECT SUM(duration_sec) FROM T3_2_scene WHERE episode_id = NEW.episode_id)
       ELSE NULL END
   WHERE id = NEW.episode_id;
END;

CREATE TRIGGER trg_scene_sum_duration_to_episode_del
AFTER DELETE ON T3_2_scene
BEGIN
  UPDATE T3_1_episode
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = (SELECT manuscript_id FROM T3_1_episode WHERE id = OLD.episode_id)) = 'script'
       THEN (SELECT SUM(duration_sec) FROM T3_2_scene WHERE episode_id = OLD.episode_id)
       ELSE NULL END
   WHERE id = OLD.episode_id;
END;

-- 镜头时长汇总：T3_4_shot -> T3_2_scene（仅 script 体裁）。
CREATE TRIGGER trg_shot_sum_duration_to_scene_ins
AFTER INSERT ON T3_4_shot
BEGIN
  UPDATE T3_2_scene
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = (SELECT manuscript_id FROM T3_1_episode WHERE id = (SELECT episode_id FROM T3_2_scene WHERE id = NEW.scene_id))) = 'script'
       THEN (SELECT CASE WHEN COALESCE(SUM(time_ms), 0) > 0 AND COALESCE(SUM(time_ms), 0) < 1000 THEN 1 ELSE CAST(COALESCE(SUM(time_ms), 0) / 1000 AS INTEGER) END FROM T3_4_shot WHERE scene_id = NEW.scene_id)
       ELSE NULL END
   WHERE id = NEW.scene_id;
END;

CREATE TRIGGER trg_shot_sum_duration_to_scene_upd
AFTER UPDATE OF time_ms, scene_id ON T3_4_shot
BEGIN
  UPDATE T3_2_scene
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = (SELECT manuscript_id FROM T3_1_episode WHERE id = (SELECT episode_id FROM T3_2_scene WHERE id = OLD.scene_id))) = 'script'
       THEN (SELECT CASE WHEN COALESCE(SUM(time_ms), 0) > 0 AND COALESCE(SUM(time_ms), 0) < 1000 THEN 1 ELSE CAST(COALESCE(SUM(time_ms), 0) / 1000 AS INTEGER) END FROM T3_4_shot WHERE scene_id = OLD.scene_id)
       ELSE NULL END
   WHERE id = OLD.scene_id;
  UPDATE T3_2_scene
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = (SELECT manuscript_id FROM T3_1_episode WHERE id = (SELECT episode_id FROM T3_2_scene WHERE id = NEW.scene_id))) = 'script'
       THEN (SELECT CASE WHEN COALESCE(SUM(time_ms), 0) > 0 AND COALESCE(SUM(time_ms), 0) < 1000 THEN 1 ELSE CAST(COALESCE(SUM(time_ms), 0) / 1000 AS INTEGER) END FROM T3_4_shot WHERE scene_id = NEW.scene_id)
       ELSE NULL END
   WHERE id = NEW.scene_id;
END;

CREATE TRIGGER trg_shot_sum_duration_to_scene_del
AFTER DELETE ON T3_4_shot
BEGIN
  UPDATE T3_2_scene
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = (SELECT manuscript_id FROM T3_1_episode WHERE id = (SELECT episode_id FROM T3_2_scene WHERE id = OLD.scene_id))) = 'script'
       THEN (SELECT CASE WHEN COALESCE(SUM(time_ms), 0) > 0 AND COALESCE(SUM(time_ms), 0) < 1000 THEN 1 ELSE CAST(COALESCE(SUM(time_ms), 0) / 1000 AS INTEGER) END FROM T3_4_shot WHERE scene_id = OLD.scene_id)
       ELSE NULL END
   WHERE id = OLD.scene_id;
END;

CREATE TRIGGER trg_episode_sum_duration_to_manuscript_ins
AFTER INSERT ON T3_1_episode
BEGIN
  UPDATE T3_5_manuscript
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = NEW.manuscript_id) = 'script'
       THEN (SELECT SUM(duration_sec) FROM T3_1_episode WHERE manuscript_id = NEW.manuscript_id)
       ELSE NULL END
   WHERE id = NEW.manuscript_id;
END;

CREATE TRIGGER trg_episode_sum_duration_to_manuscript_upd
AFTER UPDATE OF duration_sec, manuscript_id ON T3_1_episode
BEGIN
  UPDATE T3_5_manuscript
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = OLD.manuscript_id) = 'script'
       THEN (SELECT SUM(duration_sec) FROM T3_1_episode WHERE manuscript_id = OLD.manuscript_id)
       ELSE NULL END
   WHERE id = OLD.manuscript_id;
  UPDATE T3_5_manuscript
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = NEW.manuscript_id) = 'script'
       THEN (SELECT SUM(duration_sec) FROM T3_1_episode WHERE manuscript_id = NEW.manuscript_id)
       ELSE NULL END
   WHERE id = NEW.manuscript_id;
END;

CREATE TRIGGER trg_episode_sum_duration_to_manuscript_del
AFTER DELETE ON T3_1_episode
BEGIN
  UPDATE T3_5_manuscript
     SET duration_sec = CASE
       WHEN (SELECT form FROM T3_5_manuscript WHERE id = OLD.manuscript_id) = 'script'
       THEN (SELECT SUM(duration_sec) FROM T3_1_episode WHERE manuscript_id = OLD.manuscript_id)
       ELSE NULL END
   WHERE id = OLD.manuscript_id;
END;

-- 正文批注按章定位，引用关系只属于工作空间。
CREATE TABLE _story_body_note (
  id TEXT PRIMARY KEY,
  episode_id INTEGER NOT NULL REFERENCES T3_1_episode(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  quote TEXT NOT NULL,
  start INTEGER NOT NULL,
  stop INTEGER NOT NULL
) STRICT;

-- First/last shot transitions also apply to edits outside the writing page.
CREATE TRIGGER body_scene_guard BEFORE UPDATE OF body_md ON T3_2_scene
WHEN NEW.body_md <> '' AND EXISTS (SELECT 1 FROM T3_4_shot WHERE scene_id=NEW.id)
BEGIN
  SELECT RAISE(ABORT, '场景已有镜头，请把正文分配到镜头');
END;
CREATE TRIGGER body_first_shot AFTER INSERT ON T3_4_shot
WHEN (SELECT body_md FROM T3_2_scene WHERE id=NEW.scene_id) <> ''
BEGIN
  SELECT CASE WHEN NEW.body_md <> '' THEN RAISE(ABORT, '场景已有正文，请先新建空镜头以接收正文') END;
  UPDATE T3_4_shot SET body_md=(SELECT body_md FROM T3_2_scene WHERE id=NEW.scene_id) WHERE id=NEW.id;
  UPDATE T3_2_scene SET body_md='' WHERE id=NEW.scene_id;
END;
CREATE TRIGGER body_last_shot AFTER DELETE ON T3_4_shot
WHEN OLD.body_md <> '' AND NOT EXISTS (SELECT 1 FROM T3_4_shot WHERE scene_id=OLD.scene_id)
BEGIN
  UPDATE T3_2_scene SET body_md=OLD.body_md WHERE id=OLD.scene_id;
END;
CREATE TRIGGER body_move_shot BEFORE UPDATE OF scene_id ON T3_4_shot
WHEN NEW.scene_id<>OLD.scene_id AND (OLD.body_md<>'' OR (SELECT body_md FROM T3_2_scene WHERE id=NEW.scene_id)<>'')
BEGIN
  SELECT RAISE(ABORT, '请先在正文页重新分配正文再移动镜头');
END;

PRAGMA user_version = 26;
