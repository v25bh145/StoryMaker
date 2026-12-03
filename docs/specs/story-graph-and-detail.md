# 故事图谱与故事详情

> 历史设计稿 · 2026-11-25。当前故事窗口以 [发布说明](story-graph-and-detail-release.md) 中的全图、节点列表与详情关联图为准。
> 取代：`docs/specs/storydb-integration.md` 中旧「故事窗口」的浏览与发起部分（服务层、agent 注入、打包仍沿用）
> 关联：ADR-0016（storyDB 服务与双入口）、`docs/CONTEXT.md`（窗口/标签/组/dedupeKey）、storyDB schema v25
> 涉及 `plugins/story/storydb` 的 serve API v2、core `tasks` 插件及 `story-graph` / `story-detail` 窗口。

## v25 创作与审阅

- 新建故事库可从一句设想生成三个开场。作者可添加提示技能，选中并修改一个开场后确认写入，首场与拍和角色一起落库。
- 「由提示词生成」和「从摘要整理拍」在提交前提供「上下文控制」。生成任务可自动推断或选择叙事位置。摘要整理随插入位置确定叙事位置。两处均可选择客观、读者或角色视角，可固定或排除条目，也可查看上次任务实际使用的记忆。
- 「由提示词生成」可预览新增、修改和删除，删除项显示级联、解绑和软引用重置。空方案显示无变更。连续性校验发现的规则问题也会在变更预览中提示。
- 「连续性校验」可添加提示技能。结果含结构规则和有证据的 AI 建议，支持定位记录，并将建议带入生成表单审核。校验过程为只读。
- 「审阅」使用唯一视图 `v_review_queue`，按严重程度、记录类型及问题筛选。升级 v24 时原位替换内置视图，保留故事表和已有行。


## 0. 摘要

删掉旧的一体化「故事窗口」，拆成四个窗口：

1. **故事图谱**（`story-graph`）：一本 `.db` 一个窗口，可多开。侧边栏 = 概览 / 图谱 / 列表 / 原始数据；图谱是完整图谱，不再是 7 个预设视图。
2. **故事详情**（`story-detail`）：一个节点一个窗口，可多开；覆盖 15 类节点，支持关联表编辑、Ctrl+S 手动保存、create 模式。
3. **任务管理**（`tasks`）：shell 级、全局、core 插件；只管理任务，不发起任务。
4. **故事设置**（`story-settings`）：保留并扩展；新建故事库（构建）入口搬到这里，另含最近库、迁移、运行时与密钥。

「发起任务」只剩两处：图谱窗口的**任务页**（编排/渲染/追加一集/抽模板）和**故事设置**（新建库/构建）。旧故事窗口的构建、编排、渲染、视频建库入口全部按此归位。

数据层不另起网关：**扩 `storydb serve`**，新增 schema / table rows / record / graph / search / probe / delete-plan / jobs logs。`write_guard`、触发器、单事务都留在服务端；story 插件只做代理和窗口装配。

## 1. 已定决策

| # | 问题 | 决定 |
|---|---|---|
| Q1 | 旧窗口删除后作业入口放哪 | 任务页直接发起；任务页 = 新建任务 +（在新的任务管理窗口里）管理任务 |
| Q2 | 图模型 | 关系/称谓/知晓**作为节点**；纯关联表作为边；15 类节点 |
| Q3 | 数据层 | 扩 `storydb serve`，不在 JS 侧碰 SQLite |
| Q4 | 「带 url 多开」 | 窗口参数/state + dedupeKey；不做地址栏、不做外部协议 |
| Q5 | 详情范围 | 15 类全做；spec + tickets 分批交付；P0 六类先行 |
| Q6 | 边创建 | 详情窗关联行 + 图上连线态，两者都支持 |
| Q7 | 删除 | 硬删除 + 二次确认；确认框列出级联对象，可保留子行并置空/改挂 |
| Q8 | 侧边栏 | 概览 / 图谱（完整图谱，无下拉）/ 列表（拍、编排、世界观、审阅、任务）/ 原始数据 |
| Q9 | 世界观列表范围 | 只 `T1_8_world_rule` |
| Q10 | 原始数据编辑 | 单元格 + 新增行 + 删除行；视图/embedding 只读 |
| Q11 | 任务页职责 | 任务页只发起；新建库入口移到故事设置；新增任务管理窗口 |
| Q12 | 任务管理窗口归属 | shell 级全局窗口；story 是第一个 provider，未来插件可注册 |
| Q13 | 任务页作业类型 | 编排、渲染、追加一集、抽模板；构建移到设置 |
| Q14 | 图谱布局 | 力导向为主 + 编排子树 dagre 分层 |
| Q15 | 规模 | 先按 10k 可见节点设计；`GraphRenderer` 抽象，canvas 先行，布局放 worker |
| Q16 | folder 探测 | 列表时批量异步探测；故事库角标；path+mtime 缓存；点击直接开 |
| Q17 | 退出 | 加 shell 级退出守卫；收集 dirty、汇总确认、可保存全部 |
| Q18 | 新增项 | 详情窗 create 模式；Ctrl+S 才 INSERT；取消不落库 |

### 1.1 2026-11-25 第二轮确认

| # | 问题 | 决定 |
|---|---|---|
| R1 | 原始数据行过滤 | `GET /tables/{table}/rows` 加服务端 `filters`（列白名单 + eq/ne/contains/in/gt/gte/lt/lte/is_null/not_null），UI 只做单表过滤。 |
| R2 | 搜索历史 | 按库存 localStorage，最近 10 条；可删单条/全部；不做云同步。 |
| R3 | 搜索默认范围 | 默认「标题」，按库记住上次选择（标题/全表）。 |
| R4 | 搜索结果多选 | Cmd/Ctrl 点选 + hover 复选框 + Shift 连选；「聚焦所选」批量；清空查询只清搜索聚焦。 |
| R5 | 实体改 kind | 保存前确认「将删除旧档案」，确认后同事务删旧档案并改 kind；取消则整个 kind 修改回退。 |
| R6 | 详情冲突 | 给「覆盖我的修改」：拉最新行、列出被外部改过的字段，只把本地改过的字段用最新 base 重提交；不做整行 force。 |
| R7 | 详情引用左键 | 一律新开详情窗（同节点则聚焦已有窗口），不做同窗导航。 |
| R8 | 审阅新建 | 本期不做；审阅只修现有三类问题。 |
| R9 | create 文案 | 实现前逐条审完 15 类问题式文案；文案表见 `docs/specs/story-create-copy.md`。 |
| R10 | 图谱规模 | 不采样、不截断、不做视口裁剪；全量节点参与布局与渲染；>20k 显示进度/可取消，不自动降级。 |
| R11 | 普通 SQLite | 不支持以原始数据打开；folder 仍按二进制 toast。 |
| R12 | 预设/视图存储 | 一套存储放 `workspace/.storymaker/views/<db-key>.json`；预设存 filters+hiddenTypes，视图再加 camera+pinned；每库各最多 20 个。 |
| R13 | 任务通知 | 应用内 toast + 系统通知（点击聚焦任务管理）+ 任务窗未读点；开关默认开；不做菜单角标。 |
| R14 | 退出守卫 | 不强制超时；renderer 无响应时保持等待/提示，不自动退出。 |
| R15 | 其余确认 | 概览健康度本期做；拍列表纵向折线；原始数据显示视图；`T0_1_meta` 禁增删；允许拖拽固定；默认不隐藏边；任务列表分页可搜索；日志不提供下载；旧 story 标签丢弃；任务页不显示最近提交/不提供重试。 |

## 2. 术语

- **故事库**：一个符合 storyDB schema 的 `.db` 文件。一个窗口只服务一本。
- **节点**：图谱里的 15 类实体之一，键为 `<nodeType>:<id>`（例如 `entity:12`、`beat:5`）。
- **边**：节点之间的关系。纯关联表产生的边没有独立详情窗，用**边检查器**编辑；关系/称谓/知晓是节点，不是边。
- **聚焦（focus）**：持续高亮，可多选。分「手动聚焦」和「搜索聚焦」两个来源。
- **手动保存**：用户按 Ctrl/Cmd+S 才写库。与 `docs/CONTEXT.md` 里旧的「保存=自动会话恢复」区分；本 spec 一律写「手动保存」。
- **dirty**：窗口有未保存编辑；通过 `focus.dirty` 上下文告诉 shell。
- **任务 / 作业**：`storydb serve` 的 job；任务管理窗口展示的也是它。
- **章节**：`T3_1_episode`；**场**：`T3_2_scene`；**镜头**：`T3_4_shot`；**拍**：`T2_1_beat`。
- **编排**：草稿 → 章节 → 场 → 镜头这棵四层树，以及场与拍的映射。

## 3. 窗口模型

### 3.1 窗口类型

| typeId | 插件 | singleton | launchable | 建窗参数 | dedupeKey | 默认尺寸 |
|---|---|---|---|---|---|---|
| `story-graph` | story | 否 | 否 | `{dbPath, focus?}` | `story-graph:<realpath>` | 1200×820，min 900×560 |
| `story-detail` | story | 否 | 否 | `{dbPath, nodeType, id?, mode, draft?}` | `story-detail:<db>:<type>:<id>`；create 用 `...:create:<uuid>` | 880×760，min 720×520 |
| `tasks` | tasks | 是 | 是 | `{}` | `tasks` | 980×680，min 760×480 |
| `story-settings` | story | 是 | 是 | `{section?}` | `story-settings` | 640×760，min 560×640 |

旧 `story` 类型删除（见 §13）。`story-settings` 保留 id，避免旧工作区直接失效。

### 3.2 多开与去重

- 图谱：同一本库只开一个；`dedupeKey = story-graph:<realpath>`。从详情/搜索/另一窗口再开同一本库时，命中已有窗口 → 聚焦，并投递 `story.focus`（`{nodeType,id}`）让它滚动/高亮目标。
- 图谱开不同库：各自一个窗口。没有数量上限；标题为「故事图谱 · <meta.title 或文件名>」。
- 详情：同一节点只开一个（`story-detail:<db>:<type>:<id>`）；不同节点各自窗口。create 模式每次一个临时 key；保存成功后用 `window.retarget` 改成稳定 key，避免之后重复打开。
- 任务管理：全局单例；菜单、任务页的「打开任务管理」、设置里的任务链接都走同一窗口。

### 3.3 建窗与参数

- 插件 main 用 `ctx.bus.request('main','window.create',{typeId, params, dedupeKey, title})`；`window.create` 命中 dedupe 时返回 `{created:false, tabId}`，main 再 `ctx.windows.send(tabId,'story.focus',focus)`。
- 窗口内拿 `sdk.whenReady` 的 `init.state`；不把业务参数塞进 iframe URL（`#windowUrl` 只有 windowId/pluginId/typeId/nonce）。
- 「url」在本 spec 里就是这组窗口参数；未来若要做浏览器式地址栏/外部 `story://` 协议，另开 ADR，不混进本期。

### 3.4 会话状态

`story-graph` 的 `sdk.saveState`（上限 256KB）：

```ts
{
  dbPath: string
  sidebar: 'overview' | 'graph' | 'list' | 'raw'
  list: 'beats' | 'arrange' | 'worldview' | 'review' | 'tasks'
  rawTable?: string
  graph: {
    focus: Array<{type: string; id: number; source: 'manual' | 'search'}>
    hiddenTypes: string[]
    filters: FilterState
    camera: {x: number; y: number; zoom: number}
    collapsed: string[]          // 折叠的 draft/episode/scene 节点键
    pinned: string[]             // 拖拽固定的节点键
    viewId?: string              // 当前套用的视图/预设
  }
}
```

`story-detail`：

```ts
{ dbPath, nodeType, id?, mode: 'edit' | 'create', draft?: unknown }
```

`story-settings`：`{ section?: 'service' | 'keys' | 'library' | 'about' }`。

### 3.5 标题、缺文件、只读

- 图谱标题随 `meta.title` 更新；详情标题为「<类型中文> · <label>」，dirty 时标题前加 `•`（沿用编辑器习惯）。
- 恢复工作区时库文件不存在：窗口保留，显示「库文件不存在」+ 重新定位/关闭；不自动清掉窗口。
- 库只读（权限/`PRAGMA query_only` 探测）：顶部黄色条「只读打开」，所有写操作禁用；不阻塞浏览。
- schema 低于当前：黄条「需要迁移」；可浏览，写操作禁用，提供「去设置迁移」。schema 高于插件支持：红条，拒绝打开图谱/详情。
- 服务未起/重启中：图谱骨架 + 「服务启动中」；不白屏。

## 4. 故事图谱窗口

### 4.1 布局

```
┌──────────────────────────────────────────────────────────────┐
│ 顶栏：库标题 · schema 徽标 · 服务状态 · 打开/刷新 · 任务管理入口 │
├──────────────┬───────────────────────────────────────────────┤
│ 侧边栏        │ 内容区                                        │
│ 概览          │                                               │
│ 图谱          │                                               │
│ 列表 ▾        │                                               │
│   拍          │                                               │
│   编排        │                                               │
│   世界观      │                                               │
│   审阅        │                                               │
│   任务        │                                               │
│ 原始数据 ▾    │                                               │
│   T0_1_meta…  │                                               │
└──────────────┴───────────────────────────────────────────────┘
```

- 侧边栏可折叠；宽 240px，折叠后 48px 图标条。
- 图谱页底部状态栏：节点/边计数、当前选中、缩放、过滤条数、布局状态、库路径（可复制）。
- 图谱右下角浮动 `+`（新增）和「连线」按钮；`+` 向上展开 15 类节点菜单（见 §4.7）。
- 顶栏左侧显示库标题、路径 tooltip；右侧：**任务管理**、**刷新**、**在文件夹中显示**、**设置**。

### 4.2 概览

数据来自 `GET /api/projects/{id}/stats`（§11.7）。统计由服务直接查询故事表。

**第一屏**

- 标题、`kind`、`language`、`target_form`、schema 版本、文件大小、路径。
- 创建时间：所有带 `created_at` 的表（`meta`/`entity`/`draft`）里的最小值；修改时间：所有 `updated_at`（`meta`/`entity`）与文件 mtime 的最大值。分别标注「记录最早/最晚」与「文件修改」；口径按此实现。
- 计数卡片：实体（按 kind 分解）、拍、关系、称谓、事实、知晓、状态变化、伏笔（未回收/已回收）、时间线、情节线、主题、世界观、草稿/章节/场/镜头、边。
- 健康度（本期做）：`v_review_queue` 按 severity/issue 计数；未回收伏笔；知识缺口；无场映射的拍；无镜头的场；无档案的人物。可点击跳到对应列表/审阅。
- 最近任务：当前库最近 5 个 job（状态/进度/时间），点击打开任务管理并定位。
- 快捷动作：打开图谱、审阅、原始数据、新建实体/拍、任务管理。

**统计图（轻量，不引图表库）**

- 实体 kind 分布（横条）。
- 每章/每场字数或时长（横条）。
- 拍 emotion/tension 均值与极值（数字）。
- 关系 strength 分布（横条）。
- 镜头景别分布（横条）。

本期先做计数、时间、健康度、最近任务；上面这些统计图放 P1，不在首版范围。

### 4.3 图谱数据模型

#### 节点（15 类）

| nodeType | 表 | 键 | 显示名 | 默认样式 | 备注 |
|---|---|---|---|---|---|
| `entity` | `T1_2_entity` | id | name | 圆，蓝 | kind 用图标/内圈色区分 |
| `beat` | `T2_1_beat` | id | title | 圆角矩形，橙 | emotion/tension 可作边框/角标 |
| `relation` | `T1_7_relation` | id | label 或 kind | 菱形，紫 | 两端各一条有向边 |
| `alias` | `T1_3_alias` | id | alias | 标签形，青 | 可连 target/from |
| `fact` | `T2_5_fact` | id | statement（截断） | 方形，红 | truth 用实/虚边框 |
| `knowledge` | `T2_6_knowledge` | id | 「<entity> 对 <fact>：<state>」 | 六边形，粉 | 连 fact/entity/since beat |
| `timeline` | `T1_1_timeline` | id | name | 横条，灰蓝 | kind 图标 |
| `plotline` | `T1_9_plotline` | id | name | 缎带，绿 | kind 图标 |
| `theme` | `T1_10_theme` | id | name | 星形，金 | 无关联表，通常孤立 |
| `world_rule` | `T1_8_world_rule` | id | name | 盾形，棕 | 无关联表，通常孤立 |
| `foreshadow` | `T2_4_foreshadow` | id | subject | 三角，紫罗兰 | 状态派生 |
| `shot` | `T3_4_shot` | id | `#<ordinal>` 或 description | 小矩形，灰 | 默认折叠 |
| `scene` | `T3_2_scene` | id | slugline 或 summary | 矩形，青灰 | 编排第三层 |
| `episode` | `T3_1_episode` | id | title 或 `第<no>集` | 文件夹，蓝灰 | 编排第二层 |
| `draft` | `T3_5_draft` | id | title 或 form | 书本，深灰 | 编排第一层 |

节点 `id` 字符串统一为 `<nodeType>:<rowid>`；详情窗用 `{nodeType,id}`。所有 15 类都有整数主键，无需复合键。

节点 `attrs`（图 API 返回，供过滤/角标）：

- entity：kind、importance、original、alias 文本、description 摘要。
- beat：emotion、tension、timelineId、locationId、povId、castIds、plotlineIds、foreshadowIds、draftIds（经 scene_beat 派生）、ordinal、function_tag、value_from/to。
- relation：kind、directed、strength、fromId、toId、label。
- alias：type、targetId、fromId、alias。
- fact：kind、truth、importance、aboutId、revealBeatId。
- knowledge：state、factId、entityId、sinceBeatId。
- timeline：kind、ordinal。
- plotline：kind。
- theme：无。
- world_rule：kind。
- foreshadow：kind、importance、status（派生：planted/emphasized/paid/subverted/未埋）。
- shot：sceneId、ordinal、shot_size、camera_mov、camera_angle、time_ms。
- scene：episodeId、draftId、ordinal、int_ext、time_of_day、locationId、povId、word_count、duration_sec。
- episode：draftId、no。
- draft：form、parentId。

#### 边（类型目录）

| edgeType | 来源 | 端点 | 方向 | 标签/属性 | 说明 |
|---|---|---|---|---|---|
| `entity_relation` | `T1_7_relation` | entity(from)→relation、relation→entity(to) | 随 `directed`（1: from→relation→to；0: 两边无箭头） | from/to、kind、strength | 两跳路径；无向关系两边都不画箭头 |
| `relation_beat` | `T2_9_relation_beat` | relation—beat | 无 | status、publicity、description | 关系变化 |
| `entity_alias` | `T1_3_alias` | entity(target)→alias；entity(from)→alias | 有 | target/from、type | 全局称谓只有 target 端 |
| `alias_beat` | `T2_10_alias_beat` | alias—beat | 无 | status、description | 称谓变化 |
| `beat_edge` | `T2_3_beat_edge` | beat→beat | 有 | kind、description | 拍间因果 |
| `beat_entity` | `T2_2_beat_entity` | entity—beat | 无 | role、appearance、emotion | 实体出场 |
| `state_change` | `T2_7_state_change` | entity—beat | 无 | field、old/new、cause | 状态变化 |
| `fact_entity` | `T2_5_fact.about_entity_id` | fact—entity | 无 | — | 事实相关；about 为空则无边 |
| `fact_reveal` | `T2_5_fact.reader_reveal_beat_id` | fact—beat | 无 | — | `-1` 不画；无 FK，悬空要标红 |
| `knowledge_fact` | `T2_6_knowledge` | knowledge—fact | 无 | state | 知晓变化 |
| `knowledge_entity` | `T2_6_knowledge` | knowledge—entity | 无 | state | 同上 |
| `knowledge_beat` | `T2_6_knowledge` | knowledge—beat(since) | 无 | — | 同上 |
| `foreshadow_beat` | `T2_8_foreshadow_beat` | foreshadow—beat | 无 | status、description | 伏笔揭晓 |
| `beat_plotline` | `T2_11_beat_plotline` | plotline—beat | 无 | description | 拍属情节 |
| `shot_scene` | `T3_4_shot.scene_id` | shot→scene | 有 | — | 镜头所属 |
| `scene_beat` | `T3_3_scene_beat` | scene—beat | 无 | — | 场景关联 |
| `scene_episode` | `T3_2_scene.episode_id` | scene→episode | 有 | — | 场景所属 |
| `episode_draft` | `T3_1_episode.draft_id` | episode→draft | 有 | — | 章节所属 |
| `beat_timeline` | `T2_1_beat.timeline_id` | timeline—beat | 无 | — | **补充**：拍属时间线 |
| `beat_location` | `T2_1_beat.location_entity_id` | entity—beat | 无 | 地点 | **补充**：拍的地点 |
| `beat_pov` | `T2_1_beat.pov_entity_id` | entity—beat | 无 | 视角 | **补充**：拍的视角 |
| `scene_location` | `T3_2_scene.location_entity_id` | entity—scene | 无 | 地点 | **补充**：场的地点 |
| `scene_pov` | `T3_2_scene.pov_entity_id` | entity—scene | 无 | 视角 | **补充**：场的视角 |
| `faction_leader` | `T1_6_faction_profile.leader_entity_id` | entity→entity | 有 | 领袖 | **补充**，可关 |
| `faction_territory` | `T1_6_faction_profile.territory_entity_id` | entity—entity | 无 | 地盘 | **补充**，可关 |
| `location_parent` | `T1_5_location_profile.parent_id` | entity→entity | 有 | 上级地点 | **补充**，可关 |
| `draft_parent` | `T3_5_draft.parent_draft_id` | draft→draft | 有 | 上一本 | **补充**，可关 |

规则：

- 关系/称谓/知晓节点与它们的端点边在同一次写事务里维护；删除节点由级联/删除计划处理。
- 同一对节点可能有多条不同类型的边（例如既是亲属又是敌对），边上要能区分；渲染时按类型分色/分虚线，允许并行边偏移。
- 无向边不画箭头；有向边箭头落在目标端。`relation.directed=0` 时 `entity_relation` 两条边都不画箭头。
- **单向 / 双向 / 无向**：schema 只有 `directed` 0/1，没有「双向」标志。**双向 = 两条有向边**（A→B + B→A），连线菜单选「双向」时一次事务建两条；`beat_edge` 可这样建。`relation` 的对称关系优先用 `directed=0`（无向），不要为了「双向」建两条语义相同的关系，除非确实需要两个方向的不同说明。边检查器提供「添加反向边」。
- 悬空引用（`beat.location_entity_id` 指向已删实体、`fact.reader_reveal_beat_id` 指向已删拍）不隐藏：画红色虚线边 + 「悬空」角标，详情里可修。
- 主题/世界观没有关联表，作为孤立节点进入「未连接」带（按类型分组），不是错误。
- 边 `id` 用稳定字符串：有行 id 的用 `<edgeType>:<rowid>`；FK 派生的用 `<edgeType>:<fromKey>-><toKey>`；并行边加序号。

#### 与 2.4.4 的差异

用户原列表没有时间线、地点/视角、势力/地点档案、草稿父级这些边；为了让「完整图谱」不断裂，本 spec 补上，标【补充】。默认不隐藏任何边；`shot` 节点默认折叠，其边随节点不可见；某类太吵时由图例手动隐藏。

### 4.4 布局与渲染

- **目标**：10k 可见节点、30k 边仍可操作；670 节点的示例库首屏 < 1s。
- **渲染**：canvas 2D；`GraphRenderer` 接口（mount/setData/setViewport/setFocus/setHidden/hitTest/destroy）；React 只负责壳与面板，不参与逐帧绘制。
- **布局**：
  1. 编排子树（draft→episode→scene→shot）用 `@dagrejs/dagre` 做 TB 分层；每个 draft 一个簇，簇间横向排开。
  2. 其余节点用 `d3-force`；编排节点固定坐标，作为锚点；外部边（scene—beat、episode—? 等）参与力计算。
  3. 力导向跑在 Web Worker；主线程只接收坐标。CSP 允许同源 worker（`script-src 'self'`）；Vite 用 `new Worker(new URL('./layout.worker.ts', import.meta.url), {type:'module'})`。
  4. 首次进入自动布局；之后**过滤/搜索/切列表不重排**，只改可见性与高亮；顶栏「重新布局」显式触发。
- **LOD**：
  - 默认隐藏 `shot`；`scene` 显示。展开某个 scene/episode 时再显示其镜头。
  - 缩放 < 0.6：只画节点形状与类型色，不画标签；0.6–1.2：主标签；>1.2：边标签、角标。
  - 不采样、不截断、不做视口裁剪：全量节点交给布局与渲染。超过 20k 节点时状态栏显示节点数并给「布局中/可取消」提示；不自动降级，不丢节点。
- **样式**：节点类型色/形状见表；边按族分色（关系紫、拍橙、事实红、伏笔紫罗兰、编排灰、档案棕），有向实线箭头、无向无箭头、状态类虚线；默认不隐藏边。选中 = 外发光 + 加粗；聚焦 = 持续金边；搜索命中 = 青边；被过滤 = 不画。
- **交互性能**：hit test 用网格空间索引；拖拽/缩放只重绘，不 React setState 每帧；边标签只在 hover/选中时画。
- **空态**：库为空时显示「这本库还没有内容」+ 新建实体/拍/打开设置。

**图库选型**：不引 cytoscape；用 canvas + d3-force + dagre，保持包体小、worker 可控。若后续需要 WebGL，再实现 `GraphRenderer` 的第二个适配器。

### 4.5 过滤器

#### 模型

```ts
type FilterState = {
  nodeTypes: string[]                  // 空 = 全选
  edgeTypes: string[]                  // 空 = 全选
  rows: FilterRow[]                    // 行间 AND
}
type FilterRow = {
  scope: 'node' | 'edge'
  nodeType?: string                    // scope=node
  edgeType?: string                    // scope=edge
  field: string
  op: Operator
  values: unknown[]                    // 多选；列内 OR
}
```

- **行间 AND**；同一行多值 OR；节点类型/边类型的多选是顶层开关。
- 顶层类型列表：每类一个 checkbox；顶部「全选 / 取消全选」；每类显示当前可见计数。
- 字段值下拉：枚举多选（全选/取消全选）；实体/拍引用用可搜索多选；数字用输入 + 单位；布尔用三态（是/否/不限）；文本用 contains。
- 操作符：`eq/ne/in/not_in/contains/starts_with/gt/gte/lt/lte/between/is_null/not_null`。UI 按字段类型只给可用项。
- 过滤在客户端执行（图数据已带回 attrs）；图 API 不做过滤，避免两套语义。
- 过滤状态进 session state；提供「清除全部」；过滤条数显示在状态栏。
- 过滤掉搜索聚焦的节点时：保留聚焦记录但节点不画；搜索结果里该行标「被过滤」，不可选中。

#### 字段目录

**实体（用户指定 + 补充）**

| 项 | 类型 | 操作符 | 值 |
|---|---|---|---|
| 类型 kind | 枚举多选 | in/not_in | 9 类 |
| 重要度 importance | 数字 1–5 | eq/gt/gte/lt/lte/between | 1–5 |
| 是否原创 original | 布尔 | eq | 是/否 |
| 相关称谓 | 文本 combobox | contains/eq | 已有 alias 提示，可自填 |
| 名称 | 文本 | contains/starts_with | — |
| 描述 | 文本 | contains | — |
| 创建时间 | 日期 | before/after/between | — |

**拍（用户指定 + 补充）**

| 项 | 类型 | 操作符 | 值/来源 |
|---|---|---|---|
| 情绪 emotion | 数字 −5–5 | eq/gt/gte/lt/lte/between | — |
| 张力 tension | 数字 0–10 | 同上 | — |
| 地点 | 实体多选 | in/not_in | `beat.location_entity_id` |
| 视角 | 实体多选 | in/not_in | `beat.pov_entity_id` |
| 出场实体 | 实体多选 | in/not_in | `beat_entity`（任一命中） |
| 所属时间线 | 时间线多选 | in/not_in | `beat.timeline_id` |
| 所属情节线 | 情节线多选 | in/not_in | `beat_plotline` |
| 所属伏笔 | 伏笔多选 | in/not_in | `foreshadow_beat` |
| 所属草稿 | 草稿多选 | in/not_in | `scene_beat → scene.episode_id → episode.draft_id`（可多本） |
| 标题 | 文本 | contains/starts_with | — |
| 功能标签 function_tag | 文本 | contains/eq | — |
| 价值转变 | 文本 | contains | value_from/value_to |

**其余节点**

| 类型 | 可过滤项 |
|---|---|
| 关系 | kind、directed、strength、from、to、label |
| 称谓 | type、target、from、alias |
| 事实 | kind、truth、importance、about、reveal beat、statement |
| 知晓 | state、fact、entity、since beat |
| 时间线 | kind、name |
| 情节线 | kind、name |
| 主题 | name、statement |
| 世界观 | kind、name、statement |
| 伏笔 | kind、importance、subject、状态（未埋/已埋/已回收/反转/强调） |
| 镜头 | scene、ordinal、shot_size、camera_mov、camera_angle、time_ms |
| 场景 | episode、draft、ordinal、int_ext、time_of_day、location、pov、word_count、duration_sec |
| 章节 | draft、no、title |
| 草稿 | form、title、parent |

**边**

- 边类型多选（全选/取消）。
- 通用：方向（有向/无向）、标签文本。
- 按类型：`beat_edge.kind`、`beat_entity.role`、`state_change.field`、`foreshadow_beat.status`、`relation_beat.status/publicity`、`alias_beat.status`、`beat_plotline.description`。
- 端点过滤：任一端是某类/某个节点。

- 过滤器预设与「视图」共用一套存储：`workspace/.storymaker/views/<db-key>.json`（db-key = realpath 的短哈希）。
- 预设只存 `filters + hiddenTypes`；视图再存 `camera + pinned`；每库各最多 20 个，可改名/删除，不做导出/分享。

### 4.6 搜索

- 顶栏搜索框；默认「标题」范围（id + 各类型 label），可切「全表」；默认值与上次选择按库记住。
- 服务端 `GET /search`（§11.6）；LIKE，转义 `%`/`_`；不建全文索引。
- 结果列表：类型图标、label、类型、匹配字段摘要；最多 50 条，显示总数。
- 点一条 = 聚焦该节点（手动聚焦）；Cmd/Ctrl+点击、hover 复选框、Shift 连选多选；「聚焦所选」批量。
- **被过滤的节点**：结果行置灰、不可选中，tooltip 说明是哪条过滤；可在过滤面板里清掉对应条件。
- 搜索聚焦用独立来源 `search`；「清除搜索」清结果 + 所有 `search` 聚焦，不动手动聚焦；清空查询框等同「清除搜索」。
- 选中结果时：
  - 若该类型被图例隐藏 → 自动打开该类型；
  - 若在折叠的编排子树里 → 展开祖先链；
  - 若被图例隐藏 → 自动打开该类型；若在折叠子树 → 展开祖先链；
  - 相机平滑移动到节点（不改变缩放太多）。
- 键盘：↑/↓ 选结果，Enter 聚焦，Esc 清空。
- 搜索历史：按库存 localStorage，最近 10 条；可删单条/全部；不做云同步。

### 4.7 交互

- 左键单击选中；Shift/Cmd 多选；拖动节点即固定其位置（手动布局）；右键可取消固定；「重新布局」复位全部固定。
- 双击节点 = 打开详情；双击边 = 边检查器；双击空白 = 适应画布。
- 右键节点：打开详情 / 聚焦（切换）/ 以此为起点连线 / 复制名称 / 复制节点 ID / 删除。
- 右键边：边检查器 / 聚焦 / 删除 / 复制边 ID。
- 右键空白：适应画布 / 重新布局 / 清除聚焦 / 清除搜索。
- 右下角 `+`：向上展开 15 类节点；点选 → 打开详情 create 模式（§7.6）。纯边类型不在此列；通过连线态或详情关联行创建。
- 「连线」按钮（或按住 Shift）：进入连线态；从一个节点拖到另一个节点；松手弹**合法边类型**菜单（按两端类型过滤），选中后：
  - 纯关联边：直接建行（最小字段），再打开边检查器补属性；
  - 关系/称谓/知晓：一次事务建节点 + 两端边，然后打开新节点详情；
  - 方向：单向/双向/无向；双向按 §4.3 的规则建两条有向边（`relation` 对称关系优先无向）；
  - 已有同类型边：提示重复/允许并行（按唯一约束判断）。
- 图例：类型 checkbox + 计数；默认全部显示（`shot` 节点默认折叠）；可折叠；「只显示选中类型」快捷。
- 状态栏：节点/边数、选中数、聚焦数、缩放、过滤条数、布局中/可取消。
- 键盘：`F` 适应画布，`L` 重新布局，`Esc` 退出连线/清选，`/` 聚焦搜索框，`Delete` 删除选中（弹确认）。

### 4.8 删除

**流程**

1. 选中节点/边 → 右键删除（或 Delete）→ 请求删除计划。
2. 弹确认框：标题「删除 <类型> · <label>？」；正文列出：
   - **将一并删除**：按表分组的级联行（计数 + 前 3 个示例）；可展开。
   - **需要你决定**（blockers）：每个引用列一行，显示表/列/数量/示例，三选一：
     - 一并删除（仅当子行可删/可级联）；
     - 保留并置空（仅 nullable）；
     - 保留并改挂到…（NOT NULL；弹出选择器）。
   - **无外键的软引用**：如 `fact.reader_reveal_beat_id`；默认置 `-1`，可改为改挂/一并处理（软引用没有级联，必须显式）。
   - 目标行自身。
3. 所有 blocker 有选择前「删除」禁用；确认后一次事务执行；返回各表影响行数；刷新图/列表/详情。
4. 若事务中遇到未预期的 FK 错误 → 回滚，提示「还有未列出的引用」，并给出错误详情；不半删。

**分类规则（服务端按 `PRAGMA foreign_key_list` 动态生成，不硬编码）**

- `on_delete=CASCADE` → 一并删除。
- `on_delete=SET NULL` → 保留并置空（默认）。
- `on_delete=NO ACTION/RESTRICT`：
  - nullable → 保留并置空；
  - NOT NULL → 保留并改挂 / 一并删除（若子行可删）。
- 无 FK 的已知软引用（v1：`T2_5_fact.reader_reveal_beat_id`）→ 单独列出，默认置 `-1`。
- 触发器可能阻止删除（如 `knowledge.since_beat_id` NOT NULL FK）；计划里作为 blocker 呈现，不靠捕获错误猜。

**注意**

- 删除实体可能连带关系、称谓、档案、出场、事实 about（可空会挡）；删除拍可能被知晓的 since_beat 挡住；删除草稿会级联章节/场/镜头，必须先展示数量。
- 硬删除，无回收站；确认框写明「不可撤销」。
- 有作业占用该库时，删除直接 `E_JOB_BUSY`；提示「任务运行中，完成后重试」。
- 删除后所有打开该库的窗口收到 `story.dbChanged`，图谱刷新、详情若指向已删节点显示「节点已删除」。

### 4.9 数据新鲜度与错误

- story main 用 chokidar 监听打开的库（按 realpath 去重），mtime 变化 → `story.dbChanged` 广播给该库所有窗口。
- 图谱：显示「库已更新，刷新」条；不自动重排/不丢相机。用户点刷新才拉数据。
- 详情：非 dirty 时自动重载；dirty 时只显示黄条「库已被外部修改」，保存走冲突检测。
- 服务错误映射：`E_STORYDB_UPGRADE`（缺 API/版本旧）、`E_SCHEMA`（库版本不支持）、`E_READONLY`、`E_JOB_BUSY`、`E_CONFLICT`、`E_NOT_FOUND`、`E_LIMIT`。
- 错误展示：顶栏红条 + 重试；不吞错。写失败保留编辑内容。

## 5. 列表

### 5.1 拍

- 表格列：ordinal、标题、时间线、情节线、情绪、张力、地点、视角、出场数、功能、价值 from→to、故事时间。
- 情绪/张力列**纵向折线**：以当前行序为纵轴，数值为横轴，在列内画一条折线。
  - emotion：0 在列中线；负值向左、蓝色；正值向右、红色；−5..5。
  - tension：0 在左缘；0..10 向右、红色渐变（schema 没有负值）。
  - 排序改变时折线跟随行序；画全部行（拍通常 < 1000）。
- 右键：打开详情、聚焦（多选）、在图谱中查看、复制 ID。
- 双击 = 打开详情。
- 顶部：搜索/按时间线/情节线筛选；列排序；行高紧凑。
- 聚焦同步到图谱：切到图谱时高亮；若列表里聚焦的节点在图谱被过滤，提示。

### 5.2 编排

- 四层树：草稿 → 章节 → 场 → 镜头；默认展开到章节，场折叠，镜头折叠。
- 列：层级名称/标题、序号、字数、时长、场数/镜数、状态（有/无）。
- 右键：展开/折叠、打开详情、聚焦（多选）、在图谱中查看、新增子项（章节/场/镜头）。
- 双击 = 打开详情；点 chevron 展开。
- 顶部：展开全部/折叠全部、按草稿筛选。
- 新增子项走 create 模式，父级预填；`ordinal`/`no` 默认下一个。
- 镜头行显示 start/end/time、景别、机位；只读计算列。

### 5.3 世界观

- 只列 `T1_8_world_rule`；列：kind、name、statement、cost、limits、enforcement。
- 右键：打开详情、聚焦（多选）、在图谱中查看。
- 双击 = 打开详情。
- 顶部：按 kind 筛选、搜索。
- 主题/时间线/情节线不在此列表（Q9）；从图谱/搜索/详情进。

### 5.4 审阅

- 复用旧 `plugins/story/ui/panels.tsx` 的审阅面板行为：summary、全部/三类 issue chips、行内修复、整次重建。
- 三类可修复保持：`open_relation`、`unpaid_foreshadow`、`suspicious_kind`；其余只读 + 定位。
- 新增「在图谱中定位」：entity/beat/foreshadow/relation 行可跳到图谱并聚焦；没有对应节点的行禁用。
- 保存后局部刷新；重建按钮文案保持「未变的段落会命中缓存，不会全额重算」。
- 写走 `PATCH /review`（保留），不并入通用 CRUD 的 UI。

### 5.5 任务（发起）

**只发起，不管理**。页面顶部是「新建任务」，按类型展开表单；提交后 toast + 「打开任务管理」。不在本页展示任务列表（列表在 `tasks` 窗口）。

| 作业 | 字段 | 说明 |
|---|---|---|
| 编排 `arrange` | prompt（多行）、mode（text/…） | 旧表单字段沿用 |
| 渲染 `render` | draftId（下拉）、prompt | 旧表单字段沿用 |
| 追加一集 `video_add_episode` | draftId、source（视频文件） | 文件选择 |
| 抽模板 `template` | action（abstract 等）、out_db（保存路径） | 输出新库 |

- 提交前校验：库可写、无作业占用、必填；失败就地显示。
- 构建 `build_text` **不在这里**；去故事设置（§9）。
- 页脚一个「打开任务管理」链接；不重复任务列表。
- 作业类型/字段以 storyDB `KINDS` 为准；如果 provider 不支持某类型，隐藏并说明。任务页不显示最近提交，也不提供重试入口；历史统一在任务管理窗口。

## 6. 原始数据

### 6.1 表清单

- 侧边栏「原始数据」下拉：所有基表（`T0_1_meta` … `T3_5_draft`），按 T0/T1/T2/T3 分组；底部「视图（只读）」放 `v_*`（本期显示，只读）。
- 选中表 → 网格；切表/切侧边栏前检查 dirty。

### 6.2 网格

- 服务端分页（`limit/offset`，默认 100，最大 500）；显示总行数；按主键排序，可改排序。
- 过滤条：单表列白名单 + eq/ne/contains/in/gt/gte/lt/lte/is_null/not_null；服务端执行，跨页有效；不做跨表/全文搜索。
- 列：schema 顺序；类型徽标；NULL 显示 `∅`；长文本截断 + 展开。
- 单元格编辑：文本/数字/枚举下拉/布尔/外键选择器（可搜索）/NULL 开关；日期时间文本。
- 新增行：按 schema 生成表单；必填、默认值、枚举、FK 校验；自动列禁用。
- 删除行：走删除计划确认（§4.8），不直接 `DELETE`。
- 只读列：`id`、`created_at`、`updated_at`、`word_count`、`duration_sec`、`time_ms` 以及任何触发器维护列；`T0_1_meta.id` 固定 1。
- 只读表：视图；`T0_1_meta` 固定 id=1，不允许新增/删除，只允许改可编辑列；新增/删除按钮禁用并说明。
- 批量：选中多行删除；复制单元格；Tab/Enter 移动；Esc 取消当前单元格。
- 未保存：黄条「N 处未保存」+ 保存/放弃；Ctrl/Cmd+S 保存；切表、切侧边栏、关窗、退出都二次确认。
- 保存：一次事务提交所有 update/insert/delete；行级乐观锁（原值 WHERE + `changes()`）；0 行 → 冲突，列出冲突行，只给「重新加载 / 取消」，不做逐行重试或覆盖。
- 校验错误定位到单元格；服务端错误码映射。
- 作业占用/只读/schema 旧：顶部条 + 禁用保存。

### 6.3 API

走 `GET /tables/{table}/rows`（带 filters）+ `POST /tables/{table}/mutate`（§11.3）；删除走 `DELETE /records/...` 的计划接口，不复用 mutate 的裸 delete。

## 7. 故事详情

### 7.1 窗口

- 顶栏：类型图标 + 标题（`•` dirty）+ 库标题 + 节点 ID；右侧「在图谱中查看」「保存」「关闭」。
- 主体：分区折叠面板（基本 / 关联 / 元数据）；不是每个字段一行的大表单，按语义分组。
- 底栏：保存状态（已保存/未保存/保存中/冲突）、Ctrl+S 提示、错误摘要。
- 多开：同节点去重；不同节点各自窗口；create 模式临时 key。
- 只读/schema 旧/作业占用：顶部条 + 禁用编辑；仍可看图谱/关联。

### 7.2 编辑与保存

- 所有编辑先落本地 draft；`focus.dirty=true`；Ctrl/Cmd+S 调用 `POST /records/{type}/{id}/save`。
- 保存内容：基本字段 patch + 关联表变更（upsert/delete）+ create 模式的 insert + 边。
- 服务端一个事务；失败全回滚；返回字段级错误。
- 成功：清 dirty；`updated_at` 由服务端维护；标题更新；`window.retarget`（create 后）。
- 冲突：`E_CONFLICT` 带当前行；弹「库已被修改」：重新加载（丢本地）/ 覆盖我的修改 / 取消。选覆盖时先拉最新行，列出被外部改过的字段；确认后只把本地改过的字段用最新 base 重新提交。不做整行 force，也不在原始数据里批量覆盖。
- 关闭：dirty → 二次确认「保存并关闭 / 不保存关闭 / 取消」；保存失败不关闭。
- 退出：shell 级守卫（§12.1）收集 dirty；保存全部时逐个调 `window.save`。
- 快捷键：Ctrl/Cmd+S；Esc 关闭下拉；不做自动保存。

### 7.3 字段矩阵（15 类）

`*` = 必填（schema NOT NULL 且无默认或默认不适用）；`†` = 服务端/触发器维护，只读。

| 类型 | 基本字段 | 关联/子表 |
|---|---|---|
| 实体 entity | kind*、name*、description、importance*、original* | character/location/faction profile（按 kind）；别名；作为 from/to 的关系；出场；about 事实；知晓；状态变化；势力领袖/地盘；地点父级 |
| 拍 beat | timeline_id、ordinal*、title*、summary、function_tag、goal、obstacle、outcome、value_from、value_to、emotion*、tension*、story_time_text、story_time_order、location_entity_id、pov_entity_id | 出场（beat_entity）；因果出/入（beat_edge）；状态变化；伏笔事件；关系变化；称谓变化；情节线；场映射；作为 reveal 的事实；知晓 since |
| 关系 relation | from_entity_id*、to_entity_id*、kind*、label、directed*、strength*、description | relation_beat 起止/变化 |
| 称谓 alias | target_entity_id*、from_entity_id、type*、alias* | alias_beat 起止 |
| 事实 fact | statement*、kind*、truth*、about_entity_id、reader_reveal_beat_id*、importance*、description | 知晓行 |
| 知晓 knowledge | fact_id*、entity_id*、state*、since_beat_id*、learned_from、description | 无 |
| 时间线 timeline | name*、kind*、ordinal、description | 拍列表 |
| 情节线 plotline | name*、kind*、premise | 拍映射 |
| 主题 theme | name*、statement、motif、description | 无 |
| 世界观 world_rule | name*、kind*、statement*、cost、limits、exceptions、enforcement、description | 无 |
| 伏笔 foreshadow | subject*、kind*、importance*、description | foreshadow_beat 事件 |
| 镜头 shot | scene_id*、ordinal*、start_ms*、end_ms*、time_ms*†、shot_size、camera_pos、camera_mov、camera_zoom、camera_angle、effect、description | 无 |
| 场景 scene | episode_id*、ordinal*、slugline、int_ext、location_entity_id、time_of_day、story_time_text、summary、duration_sec†、word_count*†、pov_entity_id、bgm | 场拍映射；镜头列表 |
| 章节 episode | draft_id*、no*、title、logline、hook、cliffhanger、reversal、duration_sec†、word_count*† | 场列表 |
| 草稿 draft | title、logline、premise、theme_line、form*、word_count*†、duration_sec†、parent_draft_id | 章节列表；父/子稿 |

实现注意：

- `scene` 不存 `draft_id`，所属草稿由 `episode.draft_id` 推导。
- `shot.time_ms` 由 start/end 计算；详情只让改 start/end，服务端写 time_ms；不满足 `end>start` 拒绝。
- `draft.title` 可空；列表显示 `form` 兜底。
- `episode.no` 在 draft 内唯一；`scene.ordinal` 在 episode 内唯一；`shot.ordinal` 在 scene 内唯一；冲突给字段级错误。
- `entity.kind` 改成 character/location/faction 时触发器自动补档案；保存前弹确认「将删除旧 <kind> 档案（N 个字段），不可撤销」，确认后同一事务删旧档案并改 kind；取消则整个 kind 修改回退，旧档案不动。
- `T1_3_alias` 的 `from_entity_id` 可空；全局别名有额外唯一索引；错误要可读。
- `knowledge` 的 `since_beat_id` 是 NOT NULL FK；创建时必选拍。
- `fact.reader_reveal_beat_id` 默认 −1（未揭示），没有 FK；详情下拉里提供「未揭示」；选已删拍会显示悬空。

### 7.4 关联表编辑

- 每个关联区是一个小表格：列 + 行内编辑 + 新增/删除；新增用行内空行或小弹层。
- 关联行也进 dirty/保存事务；删除关联行直接删（它们是边，不弹级联确认），但如果该行被别处引用则显示错误。
- 关系/称谓/知晓节点的两端不在关联表里重复编辑：在节点基本字段里选；图谱上连线创建。
- `relation_beat`：beat、status、publicity、description；触发器限制单 start/单 end、时间顺序；错误就地显示。
- `foreshadow_beat`：beat、status、description；触发器限制单 planted/paid/subverted、回收晚于埋设。
- `beat_entity`：entity、role、appearance、emotion；PK(beat,entity) 重复给可读错误。
- `state_change`：entity、beat、field、old/new、cause；field 枚举。
- `alias_beat`：status、beat、description。
- `beat_plotline`：plotline、description。
- `scene_beat`：beat；不存 draft_id，所属草稿由 scene→episode 推导；重复给错误。
- `relation_beat` / `alias_beat` / `foreshadow_beat` 的 beat 选择器显示拍序号 + 标题。
- 关联表删除若影响触发器终态（如删掉唯一的 planted），服务端允许但审阅会报 unplanted；UI 提示。

### 7.5 跨窗动作

- 节点引用（显示为 chip/link）右键：
  - 打开详情（新窗口或聚焦已有）；
  - 在图谱中查看（打开/聚焦图谱并高亮）；
  - 设为聚焦（当前图谱）；
  - 复制名称 / 复制节点 ID；
  - 以此作为过滤条件（打开图谱并加一条过滤）；
  - 查看引用/被引用（跳转图谱或列表）；
  - 在原始数据中查看（打开该库的原始数据并定位到行）；
  - 删除（走删除计划）。
- 左键单击引用 = 一律新开详情窗（命中同节点则聚焦已有窗口），不在当前窗口换节点，避免顶掉未保存编辑。
- 关联行里的实体/拍 chip 同样支持以上动作。
- 本期做打开详情/在图谱查看/设为聚焦/复制名称/复制 ID/作为过滤条件/查看引用/在原始数据查看/删除；合并重复实体、批量改 kind、设为当前图谱中心、复制为 Markdown 引用、创建关系快捷入口放后续。

### 7.6 create 模式

- 入口：图谱 `+`、编排列表「新增子项」、详情关联区「新建…」。审阅页本期不做新建。
- 流程：
  1. 选类型（若入口已定类型则跳过）。
  2. **问题式引导**：只显示业务文案，不显示字段名。例：
     - 实体：「这个角色/地点叫什么？」「它属于哪一类？」「对故事有多重要？」「是原创设定吗？」
     - 拍：「这一拍发生了什么？」「情绪从几到几？」「张力多大？」「发生在哪条时间线？」
     - 关系：「谁和谁？」「是什么关系？」「有方向吗？」「有多强？」
  3. 必填项填完才允许保存；可展开「更多设定」填选填。
  4. 需要父级的类型（场/章节/镜头/关系/称谓/知晓）：先选父级，父级下拉支持搜索 + 「新建…」内联创建（嵌套事务）。
  5. Ctrl/Cmd+S 保存 → INSERT + 关联行 + 边，一次事务；成功后切 edit 模式，retarget dedupeKey，标题更新。
  6. 取消/关闭：未保存且填过内容 → 二次确认；取消不落库。
- 新建项在保存前不进入图谱/列表；保存后广播 `story.dbChanged`，图谱刷新并聚焦新节点。
- 默认值：beat.ordinal = max+1（可改）；scene.ordinal = 同 episode 下 max+1；shot.ordinal 同理；episode.no 同理；emotion/tension 0；original 1；importance 3；truth 1；reader_reveal −1。
- 15 类问题式文案见 `docs/specs/story-create-copy.md`，实现前由作者逐条审一遍；`ui/copy.ts` 从该表同步。

### 7.7 边检查器

- 纯边（beat_edge、beat_entity、state_change、foreshadow_beat、relation_beat、alias_beat、beat_plotline、scene_beat）用右侧/弹层检查器：
  - 显示两端 chip（可跳详情）、边类型、字段；
  - 保存 = update 行；删除 = 直接删（确认）；
  - 约束错误就地显示。
- 树边（shot→scene、scene→episode、episode→draft）只读：FK 在子节点上；给「打开子节点详情」。
- 关系/称谓/知晓的端点边不是独立行；检查器显示「这是 <节点> 的端点，请打开节点详情」。
- 边检查器可在图谱双击边/右键打开；也可从详情关联行打开。

## 8. 任务管理（core `tasks` 插件）

### 8.1 定位

- shell 级、全局、单例窗口；不属于 story。
- 只管理：列表、进度、状态、详情、日志、取消；不发起。
- 菜单「窗口 → 任务管理」、任务页「打开任务管理」、设置里的任务链接都打开它。
- 未来插件通过 manifest `capabilities: ["task-provider"]` 注册；tasks 插件在启动时从 `main` `registry.describe` 读取 provider 列表，运行期不动态注册（符合 CONTEXT 不变量 4）。

### 8.2 Provider 契约（bus topic）

| topic | 方向 | payload | 返回 |
|---|---|---|---|
| `tasks.list` | tasks → provider | `{offset?, limit?, q?, state?}` | `{tasks: TaskSummary[], total}` |
| `tasks.detail` | tasks → provider | `{id}` | `TaskDetail` |
| `tasks.logs` | tasks → provider | `{id, tail?}` | `{text, truncated, bytes}` |
| `tasks.cancel` | tasks → provider | `{id}` | `{ok}` |
| `tasks.changed` | provider → tasks | `{provider, id?}` | event |

```ts
type TaskSummary = {
  provider: string; id: string; title: string; kind: string
  dbPath?: string; state: 'queued'|'running'|'succeeded'|'failed'|'cancelled'
  phase?: string; progress?: number; createdAt: string; startedAt?: string; finishedAt?: string
  error?: string; cancellable: boolean
}
type TaskListArgs = { offset?: number; limit?: number; q?: string; state?: TaskSummary['state'] }
type TaskDetail = TaskSummary & {
  args?: unknown; result?: unknown; warnings?: string[]; usage?: unknown
  logAvailable: boolean; pid?: number; cancelRequested?: boolean
}
```

- story provider：`story.tasks.list/detail/logs/cancel` 代理到 serve job API；`jobs` 已有字段见 §11.9。
- 无 provider 时显示空态；provider 报错只影响该 provider 的分区，不拖垮窗口。
- 事件：provider 发 `tasks.changed` 到 `plugin:tasks`；tasks UI 收到后增量刷新；无事件时 3s 轮询兜底。

### 8.3 UI

- 左列表：按 provider 分组；列：任务、库、状态、进度、开始时间、耗时；服务端分页（offset/limit）+ 搜索（q）+ 状态筛选；自动刷新开关。
- 右详情：摘要、入参（JSON 折叠）、结果/错误、warnings、usage、日志（tail 200 行，等宽、可复制、不提供下载）、取消按钮（二次确认）。
- 取消：queued 立即取消；running 发 cancel，显示「取消中」；终态不可取消。
- 空态：暂无任务。
- 通知：任务完成/失败时应用内 toast + 系统通知（Electron Notification，点击聚焦任务管理窗口）+ 任务窗口未读点；开关在任务窗口标题栏，默认开，存 tasks 插件；不做菜单角标。系统通知权限被拒时只保留应用内通知。
- 窗口不持有 DB 连接；关闭不影响任务。

## 9. 故事设置

保留现有设置页，新增/调整：

1. **运行时**：Python 路径/版本、ffmpeg/ffprobe、服务状态、重启；现有。
2. **密钥**：DeepSeek/GLM；现有。
3. **故事库**：
   - 最近库列表（最多 20）：标题、路径、schema、最近打开；操作：打开图谱、在文件夹中显示、从最近移除、迁移。
   - 「新建故事库」：源文件（md/txt）、输出 `.db` 路径、标题、kind、language、覆盖开关；提交 `build_text` 作业；显示进度；成功后打开图谱。
   - 「打开已有库」：文件选择 `.db` → probe → 打开图谱或提示不是故事库。
   - 迁移：对旧 schema 库执行；确认备份/风险；进度；完成后刷新。
4. **关于**：版本、API 版本、features、schema 支持范围。

- 新建库是作业；设置页只显示进度 + 「打开任务管理」，不在设置里做任务列表。
- `story.newProject` 命令 → 打开设置并定位 `library`；`story.openGraph` → 最近库/文件选择。
- 兼容性：serve `apiVersion < 2` 或 features 缺失 → 设置页红条「请升级 storyDB」，新建/编辑禁用；旧读接口仍可用于诊断。

## 10. folder 集成

- `plugins/folder` 仍是文件浏览器；**不碰 SQLite**。
- 列表返回后，UI 对 `.db` 条目批量异步调 `sdk.request('plugin:story','story.probePaths',{paths})`：
  - 每批 ≤ 20，最多 4 批并发；不阻塞列表；
  - 结果 `{path, kind:'story'|'sqlite'|'missing'|'error', schemaVersion, title, needsMigration}`；
  - story 插件内缓存 `path -> {mtime,size,result}`，同 path+mtime 不重复探测；
  - 一次 Python 进程批量开库（`plugins/story/lib/probe.py`，只读 URI），不逐文件起进程。
- UI：
  - `story` → 「故事库」角标 + 书本图标；点击 → `story.openGraph`；无需再 probe。
  - `sqlite`（普通 SQLite）→ 仍「二进制」，点击 toast「这不是故事库」；本期不提供原始数据打开。
  - `missing/error` → 普通二进制，点击原 toast。
  - 探测中 → 小 spinner 角标，不阻塞点击；点击时若未完成，等待该文件结果。
- story 插件不可用 → 全部按二进制；folder 不报错。
- 文件菜单/拖拽打开的 `.db`：走 story `openPath`，probe 后决定；不是故事库给明确 toast。
- 该层逻辑全部在 story 插件；folder 只调 topic + 显示角标。

## 11. storyDB serve API v2

所有路径前缀 `/api/projects/{projectId}`，projectId 仍为 base64url(realpath)。新增接口保持现有读接口不变。

### 11.1 版本与健康

`GET /api/health` 增加：

```json
{
  "ok": true,
  "version": "0.x.y",
  "apiVersion": 2,
  "features": ["schema","rows","records","graph","search","probe","deletePlan","jobLogs","stats"],
  "schemaVersion": 25
}
```

- 插件要求 `apiVersion >= 2` 且 `features` 包含所需项；缺 → `E_STORYDB_UPGRADE`，设置页给升级指引。
- 旧字段保留；旧客户端不受影响。

### 11.2 schema

`GET /schema`

```json
{
  "schemaVersion": 25,
  "tables": [{
    "name": "T1_2_entity", "kind": "table", "readonly": false,
    "columns": [{
      "name": "importance", "type": "INTEGER", "notNull": true, "default": "3",
      "pk": false, "readonly": false, "enum": [1,2,3,4,5], "fk": null
    }],
    "primaryKey": ["id"],
    "foreignKeys": [{"column":"kind","table":"...","onDelete":"CASCADE"}]
  }],
  "views": [{"name":"v_review_queue","readonly":true,"columns":[...]}],
  "nodeTypes": [{"type":"entity","table":"T1_2_entity","labelField":"name","detail":true}]
}
```

- 只暴露白名单基表/视图；`sqlite_*` 不返回。
- `readonly` 标记：视图、embedding、自动列。
- `enum` 从 schema 的 CHECK 解析或服务端常量表；v1 用常量表，测试对照 schema。
- `onDelete` 从 `PRAGMA foreign_key_list` 取。

### 11.3 表行

`GET /tables/{table}/rows?limit=100&offset=0&order=id&dir=asc&filters=...`

```json
{"rows":[{...}],"total":123,"columns":[...],"readonly":false}
```

- 只允许白名单基表；视图走只读同接口（`readonly:true`）。
- 默认按主键；limit ≤ 500。
- `filters`：JSON 数组 `[{column,op,value}]`，列白名单，op ∈ eq/ne/contains/in/gt/gte/lt/lte/is_null/not_null；服务端 WHERE，跨页有效；不做跨表/全文搜索。

`POST /tables/{table}/mutate`

```json
{
  "updates": [{"pk": {"id": 5}, "values": {"name": "新名"}, "base": {"name": "旧名"}}],
  "inserts": [{"values": {"kind":"character","name":"新角色"}}],
  "deletes": [{"pk": {"id": 9}}]
}
```

- 单事务；`write_guard(db, "edit")`；`PRAGMA foreign_keys=ON`。
- `base` 用于乐观锁：`UPDATE ... WHERE pk=? AND col IS ?`；0 行 → `E_CONFLICT`。
- 插入后返回新行（含自增 id）；**原始数据的 delete 也走计划接口**，mutate 的 `deletes` 仅供内部/测试，UI 不用。
- `T0_1_meta` 固定 id=1：拒绝 insert/delete，只允许 update 可编辑列。
- 校验：NOT NULL、枚举、FK、唯一、CHECK；错误带 `{table,column,code,message}`。
- 自动列（`id`/`created_at`/`updated_at`/`word_count`/`duration_sec`/`time_ms`）拒绝写入；服务端负责 time_ms/updated_at。
- 影响行数返回；任何失败全回滚。

### 11.4 记录

节点注册表（15 类）映射 `nodeType -> table, pk, label`。

- `GET /records/{type}/{id}` → `{node, fields, related: {table: rows[]}, meta:{schemaVersion}}`
- `POST /records/{type}` → create；body `{fields, related?, links?}`；返回 `{id, node}`。
- `POST /records/{type}/{id}/save` → body `{fields, related?: [{table, op:'upsert'|'delete', row}]}`；单事务；乐观锁；返回 `{node}`。
- `GET /records/{type}/{id}/delete-plan` → 见 §11.8。
- `DELETE /records/{type}/{id}` → body `{actions:[...]}`；单事务；返回 `{deleted:{table:count}}`。
- `related` 白名单按类型（§7.3/7.4）；不接受任意表。
- 创建关系/称谓/知晓时，`links` 由服务端在同一事务里生成端点边（不是单独的边表）；图谱边是派生，不需要写。
- `save` 的 `fields` 只允许该类型可编辑列；`id`/时间戳/汇总列拒绝。

### 11.5 图

`GET /graph?types=...&edgeTypes=...`

```json
{
  "nodes": [{"id":"entity:12","type":"entity","rowId":12,"label":"张三","attrs":{...},"flags":{"isolated":false,"missing":false}}],
  "edges": [{"id":"beat_entity:3","type":"beat_entity","from":"entity:12","to":"beat:5","directed":false,"attrs":{...}}],
  "counts": {"byType": {...}, "byEdgeType": {...}},
  "totalNodes": 672, "totalEdges": 2103
}
```

- 服务端组装；一次连接；只读。
- 不采样、不截断：一次返回全部匹配节点/边；>20k 时由 UI 显示进度并允许取消布局，不丢节点。
- `types`/`edgeTypes` 可选；不传 = 全部；图 API 不做采样/截断，返回全部匹配项；默认包含 shot，UI 按折叠状态决定是否绘制。
- 悬空 FK 仍返回边，`flags.missing=true`；不静默丢。
- 缓存：按 `(realpath, mtime, size)` 缓存 JSON；写操作/文件变化失效；内存上限 2 份（实现细节，可先不做）。

### 11.6 搜索

`GET /search?q=...&scope=label|full&types=...&limit=50`

```json
{"results":[{"nodeId":"entity:12","type":"entity","rowId":12,"label":"张三","snippet":"...","rank":0,"matchedField":"name"}],"total":3,"scope":"label"}
```

- `label`：id + 各类型 label 字段；`full`：白名单文本列（description/summary/statement/premise/alias/…）。
- LIKE，`%`/`_` 转义；不区分大小写；limit ≤ 100。
- 排序：完全匹配 > 前缀 > 包含；同分按类型/重要度。
- 空 q 返回空。

### 11.7 probe 与 stats

`POST /probe`（不需要 projectId）

```json
{"paths":["/a.db","/b.db"]}
→ {"results":[{"path":"/a.db","kind":"story","schemaVersion":25,"title":"...","needsMigration":false}]}
```

- 只读 URI；检查 `user_version`、`T0_1_meta`、`T1_2_entity`、`T2_1_beat` 等关键表；非 SQLite → `sqlite`/`error`。
- 批量上限 50；单文件超时 500ms；不迁移、不写。
- 插件侧 `probe.py` 复用同一逻辑（不启动 serve）。

`GET /stats`

```json
{
  "meta": {"title":"...","kind":"...","language":"...","targetForm":"...","schemaVersion":25},
  "times": {"recordCreated":"...","recordUpdated":"...","fileMtime":"..."},
  "counts": {"entities":52,"beats":20,"relations":15,"aliases":25,"facts":41,"knowledge":39,"stateChanges":13,"foreshadows":25,"openForeshadows":8,"timelines":2,"plotlines":13,"themes":9,"worldRules":10,"drafts":2,"episodes":8,"scenes":51,"shots":345,"edges":2103},
  "byKind": {"entity": {"character":20,...}},
  "words": {"draft": 123456, "scene": 120000},
  "durationSec": {"draft": 3600},
  "review": {"total": 12, "bySeverity": {"error":3,"warning":9}, "byIssue": {...}},
  "health": {"beatsWithoutScene":0,"scenesWithoutShot":0,"entitiesWithoutProfile":0}
}
```

- 计数用 `COUNT(*)`；时间用 MIN/MAX；文件 mtime 用 `os.stat`。
- 不做重统计/embedding；10k 库也要 < 300ms。

### 11.8 删除计划

`GET /records/{type}/{id}/delete-plan`

```json
{
  "target": {"type":"beat","id":5,"label":"第5拍"},
  "cascade": [{"table":"T2_2_beat_entity","column":"beat_id","count":3,"samples":["张三","李四"]}],
  "blockers": [{
    "table":"T2_6_knowledge","column":"since_beat_id","nullable":false,
    "count":2,"samples":["张三 knows ..."],
    "options":["reassign","delete"],
    "refType":"knowledge","refIds":[7,8]
  }],
  "softRefs": [{"table":"T2_5_fact","column":"reader_reveal_beat_id","count":1,"defaultAction":"set:-1"}]
}
```

- 由 `PRAGMA foreign_key_list` + 已知软引用生成；不硬编码级联表。
- `DELETE` body：`{actions:[{table,column,mode:'delete'|'null'|'reassign',to?:pk}]}`；服务端校验 blocker 全部覆盖；执行顺序：先处理引用，再删目标；单事务。
- 触发器的 RAISE 作为 `E_CONFLICT` 返回，事务回滚。
- 删除实体/拍/草稿的级联数量可能很大；计划接口只返回 count + 前 3 个样本，避免大 payload。

### 11.9 jobs 与日志

现有 `GET /api/jobs?limit`、`GET /api/jobs/{id}`、`POST /api/jobs`、`POST /api/jobs/{id}/cancel`、`GET /api/jobs/{id}/events` 保留；列表扩展为 `offset&limit&q&state`，返回 `{ok,jobs,total}`。

新增 `GET /api/jobs/{id}/logs?tail=200`：

```json
{"text":"...","truncated":true,"bytes":123456}
```

- `tail` 默认 200 行，最大 2000；总读取上限 1MB；UTF-8 replace。
- 路径来自 `JobManager.log_path(id)`；id 必须匹配 `^[a-f0-9]{12}$`；不存在 → `E_NOT_FOUND`。
- `GET /api/jobs/{id}` 增加 `logAvailable`、`provider:"story"`。
- 任务列表：`offset/limit` 分页；`q` 匹配 id/kind/db_path/error；`state` 过滤；`total` 为过滤后总数。
- 任务管理 provider 适配：`story.tasks.list` 映射 job 字段；`story.tasks.detail` 带 args/result/error/warnings/usage；`story.tasks.logs` 代理 logs；`story.tasks.cancel` 代理 cancel。
- SSE 已有；story main 转发 `job.*` 事件为 `tasks.changed`。

### 11.10 写锁、事务、错误

- `JobManager.write_guard(db_path, owner="review")`：改为可传 owner；`_external[path]=owner`；退出时仅当 owner 匹配才清除。
- 通用编辑 owner = `"edit"`；迁移 `"migrate"`；审阅 `"review"`。
- 每次写：`with jobs.write_guard(db, "edit")` + 单连接事务 + `foreign_keys=ON`；失败 rollback。
- 作业运行中（`_owners` 有值）→ `JobBusy` → HTTP 409 `E_JOB_BUSY`。
- 错误码：`E_INVALID` 400、`E_NOT_FOUND` 404、`E_CONFLICT` 409、`E_JOB_BUSY` 409、`E_READONLY` 403、`E_SCHEMA` 409、`E_LIMIT` 413。
- 请求体上限 2MB；超限 `E_LIMIT`。

### 11.11 安全与白名单

- 表/列/类型白名单；不接受客户端拼 SQL、排序表达式、任意 WHERE。
- 动态排序只允许 schema 列名；方向 asc/desc。
- 搜索 LIKE 转义；长度限制 200。
- 路径参数只接受绝对路径；probe 只读；不跟随 symlink 写。
- 服务仍只监听 127.0.0.1；token 沿用现有。

## 12. Shell 与插件改动

### 12.1 shell 退出守卫

- `before-quit` 不再只发 flush + 1.5s 超时；改为：
  1. main 发 `quit-request` 给 renderer；`quitting` 标记，阻止二次触发。
  2. renderer 收集所有 `tab.context['focus.dirty'] === true` 的标签；弹一个原生确认框：列出窗口标题；按钮「取消 / 不保存退出 / 保存全部并退出」。
  3. 保存全部：逐个 `window.save`（单窗超时用 `USER_INTERACTION_TIMEOUT_MS`，不是 1.5s；不是整体强制超时）；任一失败 → 中止退出，显示错误，保留窗口。
  4. 不保存/全部成功 → `flush()` 工作区 → `beforeQuitDone`；main `shutdown()`。
  5. 取消 → renderer 发 `quit-cancelled`；main 重置 `quitting/quittingStarted`，不退出。
- 无 dirty：直接 flush + 退出。
- 不设强制超时：renderer 无响应时保持等待/提示，不自动退出，避免丢稿。
- 组关闭的 `canSaveAll`/`window.save` 复用；story 详情/原始数据实现 `onRequest('window.save')` 和 `onBeforeClose`。
- `focus.dirty` 仍由各窗口 `sdk.setContext` 维护；shell 不猜。

### 12.2 core `tasks` 插件

- 新增 `plugins/tasks/`：`manifest.json`（id `tasks`，windowTypes `tasks` singleton/launchable，commands `tasks.open`，菜单「窗口」），`main.js`（provider 聚合 + 转发），`ui/`（列表/详情/日志/取消）。
- `main.js` 启动时 `registry.describe` 拿 `plugins`，筛 `capabilities` 含 `task-provider`；不动态注册。
- 打开窗口：`ctx.windows.open('tasks', {state})`；菜单命令 `tasks.open` target main → `windows.open`。
- 无 DB、无 Python；只转发 bus。
- story manifest 增加 `capabilities: ["task-provider"]`。

### 12.3 story 插件

- manifest：
  - 删除 `story` 类型；新增 `story-graph`、`story-detail`；保留 `story-settings`。
  - commands：`story.openGraph`（最近/文件选择）、`story.openGraphPath`（内部）、`story.openDetail`（内部）、`story.settings`、`story.newProject`（→设置 library）、`story.refresh`?（去掉或作用于聚焦图谱）。
  - 菜单：窗口 → 故事图谱/任务管理；文件 → 新建故事库；设置。
  - keybinding：`CmdOrCtrl+Shift+S` → `story.openGraph`。
  - `capabilities`: `["task-provider"]`。
- main.js：
  - 新 topics：`story.probePaths`、`story.openGraph`、`story.openDetail`、`story.schema`、`story.rows`、`story.mutateRows`、`story.record`、`story.saveRecord`、`story.createRecord`、`story.deletePlan`、`story.deleteRecord`、`story.graph`、`story.search`、`story.stats`、`story.tasks.*`。
  - 每个 topic 解析 `dbPath` → projectId → serve；错误映射；超时。
  - 打开窗口：`main.window.create` + dedupeKey；命中则发 `story.focus`。
  - 监听库文件（chokidar）→ `story.dbChanged` 广播；窗口关闭时清理。
  - probe：spawn `probe.py` 批量；缓存。
- UI：
  - `ui/GraphApp.tsx`（新）：sidebar + pages；`ui/GraphCanvas.tsx`；`ui/layout.worker.ts`；`ui/DetailApp.tsx`；`ui/SettingsApp.tsx` 扩展；`ui/TasksPage.tsx`。
  - 复用 `panels.tsx` 的 Review、`Jobs.tsx` 的表单；删除旧 `StoryApp.tsx`/旧三栏（或保留内部组件但不再入口）。
  - `ui/copy.ts`：15 类中文标签、枚举中文、create 问题文案。
- `lib/`：`probe.py`、`graph.js`? 主进程只代理，不做图计算。

### 12.4 folder 插件

- UI 类型加 `storyDb?: boolean`；`openFile` 对 `.db` 走 story probe/open；角标；批量探测；缓存。
- main 不改（不需要 SQLite）；只增加 UI → story 的 request。
- 非故事库保持现有二进制 toast；故事库点击不再 toast。

### 12.5 构建/窗口注册

- `scripts/build-plugins.mjs` 已扫描 `plugins/*/manifest.json`；新 `plugins/tasks` 自动进构建。
- `story` manifest 的 `windowTypes` 是顶层；entry 继续用 `dist/index.html`（fallback），或显式 `entry` 指向每个窗口的 html。v1 一个 `dist/index.html` 按 typeId 路由（`init.typeId`）最省；新增 `ui/index.html` 仍一个入口。
- CSP 允许同源 worker；打包后验证 worker 加载。

## 13. 迁移与删除旧窗口

- 删除 `story` 窗口类型、菜单项、命令 `story.open`（或重定向到 `story.openGraph`）。
- 旧工作区中的 `story` 标签：恢复时丢弃，并 toast 一次「旧故事窗口已移除；请从文件夹或故事设置打开故事库」。不迁移 sessionState（旧 `{projectId,tab,selectedId}` 无对应新窗口）。
- 旧 `story` 的「项目列表/最近 20」能力迁到设置「故事库」；图谱窗口顶栏可「打开其他库」。
- 旧 `story-settings` 保留；若旧状态有 `section` 不识别，回退 service。
- `story.newProject` 不再开旧窗口；改为设置 library + 聚焦新建表单。
- 文档：
  - `docs/specs/storydb-integration.md` 顶部加「旧故事窗口部分被 story-graph-and-detail.md 取代」。
  - `docs/CONTEXT.md` 的「保存」词条补充「手动保存/dirty」；不改窗口/组定义。
  - `docs/SPEC.md` 索引加本 spec。
  - ADR-0017：serve API v2 + API version/feature 协商 + 通用写白名单。
  - ADR-0018：core tasks 插件 + task provider capability。
- 不删除 storyDB 旧读接口；agent/MCP 路径不动。

## 14. 交付批次与票据

票据目录：`.scratch/story-graph-and-detail/issues/`。批次按依赖推进；每张票自带验收。

| 批次 | 票据 | 目标 |
|---|---|---|
| A 数据与底座 | 01 serve schema/rows、02 records/delete、03 graph/search/probe/stats、04 jobs logs/release、05 shell quit guard | serve v2 可用；退出守卫可用 |
| B 窗口与图谱骨架 | 06 tasks 插件、07 story 插件基础、08 图谱渲染、15 folder probe、16 设置/新建库 | 能开图谱、能看图、能从 folder 进、能建库 |
| C 图谱交互与首屏 | 09 图谱交互、10 概览/列表/审阅/任务发起、11 详情 P0、13 create | 主流程可用 |
| D 收尾 | 12 详情 P1、14 原始数据、17 菜单/迁移/文档、18 e2e/closeout | 全量交付 |

依赖：

- 01 无；02←01；03←01；04←01；05 无。
- 06←04；07←01,02,03；08←07,03；09←08,02,03；10←07,03；11←07,02；12←11；13←11,02；14←01,02；15←03,07；16←07,04；17←06,07,10,11,15,16；18←全部。

## 15. 验收场景

1. **folder**：一个目录含故事库 `.db`、普通 `.db`、`.md`；列表出现「故事库」角标；点故事库开图谱；点普通 `.db` 仍是二进制 toast；点 `.md` 仍是编辑器。
2. **图谱首屏**：示例库 670 节点；概览计数与底层故事表一致；图谱默认隐藏镜头；切到拍列表再回图谱，布局不跳。
3. **过滤/搜索**：实体按 kind=character + importance≥4 过滤；拍按情绪<0 + 出场实体过滤；搜索「张三」聚焦并展开折叠祖先；清除搜索后手动聚焦仍在；过滤掉的搜索结果不可选。
4. **详情**：改实体名/重要度/档案/别名/关系，Ctrl+S 保存；关窗弹 dirty 确认；再次打开同节点命中同一窗口；两个不同节点可并排。
5. **create**：`+` 新建拍，问题式文案、ordinal 默认下一个；Ctrl+S 前不落库；保存后图谱出现并聚焦；取消无行。
6. **连线**：从实体拖到实体，选「关系」，一次事务建 relation + 两条边；详情里改 strength；图上箭头随 directed 变化。
7. **删除**：删一个被知晓引用的拍，确认框列出 knowledge blocker；选「改挂」到另一拍；事务成功；选「一并删除」则 knowledge 消失；删草稿展示章节/场/镜头级联数。
8. **原始数据**：改 `T1_2_entity.name`、新增 timeline、删一行；Ctrl+S；切侧边栏弹未保存；制造冲突（另一窗口改同一行）→ 冲突提示；按 name contains 过滤跨页命中；`T0_1_meta` 增删禁用；视图只读。
9. **任务**：任务页提交 arrange；任务管理窗口出现 running/进度/日志；取消；设置里新建库 build_text 进度；完成后打开图谱；完成/失败弹应用内 + 系统通知，点击聚焦任务管理。
10. **退出**：详情 + 原始数据都 dirty；⌘Q 弹汇总；保存全部成功退出；保存失败中止；取消不退出。
11. **多开**：两本库两个图谱；同一本库从详情再开只聚焦；两个详情并排；任务管理单例。
12. **兼容**：v20 库打开显示迁移条、写禁用；迁移后可用；旧 serve 缺 API → 设置页升级提示，不崩。
13. **作业占用**：起一个写作业，详情保存 → E_JOB_BUSY，内容不丢；作业结束后重试成功。
14. **性能**：合成 10k 节点库；图谱首屏 < 3s，布局 < 8s，平移缩放 ≥ 30fps；超过 20k 仍全量加载，显示进度/可取消，不采样、不截断。

## 16. 确认记录与剩余项

§16 的 15 项已在 2026-11-25 逐条确认，关键结果见 §1.1；不再保留“待确认”清单。实现前仅剩：

- create 15 类问题式文案：见 `docs/specs/story-create-copy.md`，需作者逐条审后进 `ui/copy.ts`。
- 系统通知的权限/点击行为按 §8.3 实现；若平台拒绝权限，降级为应用内通知。
- 视图/预设文件写入的并发策略：按库单文件，写前读-改-写 + 原子 rename；同库多窗口以最后写入为准，不做实时合并。
