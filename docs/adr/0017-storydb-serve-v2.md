# ADR-0017：storyDB serve v2 以通用读写接口支撑故事窗口

- 状态：已接受
- 日期：2026-11-25

## 背景

旧故事窗口只读 `overview/entities/beats/...` 聚合接口，写只开放审阅队列的三类修复。新的故事图谱、详情、原始数据需要按 schema 读任意表/行，按 15 类节点读写记录、生成删除计划、读整张图、搜索和探测未打开过的库。把这些都塞进旧聚合接口会让每个 UI 需求都变成一次 storyDB 发版。

## 决策

1. **serve 升到 v2，新增 `/schema`、`/tables/{table}/rows`、`/tables/{table}/mutate`、`/records/*`、`/graph`、`/search`、`/probe`、`/stats`、`/jobs/{id}/logs`。** 旧读接口和 MCP 路径保留。
2. **通用写只走白名单 + 元数据校验 + 单事务。** 表/列白名单由 schema 元数据生成；自动列、视图、FTS、embedding 只读；`T0_1_meta` 禁增删；`shot.time_ms` 由服务端算；draft/episode 的 `word_count` 插入必须为 0。
3. **写锁统一用 `write_guard(db_path, owner)`。** 作业占用时抛 `E_JOB_BUSY`；审阅默认 owner 为 `review`，通用编辑为 `edit`，迁移为 `migrate`。所有写在一个 `BEGIN IMMEDIATE` 里，成功后失效连接缓存。
4. **并发用行级乐观锁。** 客户端带 `base`（本地读到的旧值），`UPDATE ... WHERE pk AND 旧列值`，`changes()==0` 返回 `E_STALE`，不做整行 force。
5. **v2 能力由 `/api/health` 的 `apiVersion` + `features` 声明。** 插件在打开图谱/详情前检查；`apiVersion<2` 或缺少所需 feature 时给「请升级 storyDB」提示，不静默降级。
6. **删除计划由 `PRAGMA foreign_key_list` 动态生成。** 区分级联删除、可空置空、NOT NULL 改挂、软引用（`fact.reader_reveal_beat_id` 默认置 −1）；不维护手写表清单。
7. **图/搜索不采样、不截断。** `/graph` 一次返回全量节点与边；`/search` v1 用 LIKE，不依赖未填充的 FTS 虚表。

## 后果

正面：UI 不再为每个字段改 storyDB；删除影响可解释；写锁与触发器仍由服务端统一负责。

负面：跨仓兼容要同时维护 v1 读接口与 v2；通用表接口把 schema 细节暴露给 UI，前端必须按元数据渲染而不是硬编码表单；全量图在超大库上要求前端承担渲染压力。
