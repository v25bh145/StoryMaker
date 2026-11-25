# 故事图谱 / 故事详情发布说明

日期：2026-11-25

## 交付内容

- 新增 `story-graph`（故事图谱）与 `story-detail`（故事详情）窗口；均可多开，按库/节点去重。
- 故事图谱：概览、完整图谱、拍/编排/世界观/审阅/任务列表、原始数据；过滤、搜索、聚焦、删除、连线、边检查器、视图与拖拽固定。
- 故事详情：15 类节点字段编辑、关联表编辑、create 问题式引导、冲突覆盖、kind 改档、FK 引用动作、Ctrl+S 与关闭守卫。
- storyDB serve v2：schema/rows/mutate/records/delete-plan/graph/search/stats/probe/job logs；版本 `0.5.0`，schema v24（删除 FTS 表、embedding 表、`scene.draft_id`、`scene_beat.draft_id`）。
- core `tasks` 插件 + `task-provider` capability；story 为第一个 provider；系统通知/未读点。
- 设置：最近库、打开已有库、迁移、新建故事库、关于、服务信息。
- folder：`.db` 批量异步探测，故事库/二进制角标，故事库双击开图谱。
- shell：退出守卫（取消/保存全部/不保存/保存失败）、旧 `story` 标签恢复时丢弃并提示。
- 旧故事窗口下线；旧 e2e 迁移到服务 API/图谱窗口。

## 验证

- `pnpm -s typecheck`、`pnpm -s build`、`pnpm -s build:plugins`：通过。
- 单元：221 passed。
- story e2e：25 passed。
- 全量 e2e：157 passed（2.8m，2026-11-25 最终轮）。
- storyDB pytest：258 passed。
- storyDB wheel `0.5.0` 构建并装入内置运行时。

## 运行时要求

- 内置 Python 运行时必须包含 storyDB `>= 0.5.0`（serve v2）。升级代码后若仍报 `E_STORY_HTTP_404 ... /stats`，说明应用还在用旧的 `resources/python`，重新执行 `pnpm run prepare:python` 或把新 wheel 装进该运行时，然后完全退出并重启应用。

## 已知限制

- 真实 `build_text` / `build_video` 成功路径需要外部 LLM/GLM 密钥与视频源，e2e 未覆盖；任务创建、参数校验、取消、失败与日志路径已覆盖。
- 10k 节点验证了布局函数 <3s 与 canvas 可渲染；目标机人工帧率/手感仍需验收。
- 图谱连线按常用节点对给类型；未做 27 类边的全量通用菜单。
- 视图保存用 `localStorage`，与 spec 规划的 `workspace/.storymaker/views` 文件存储不一致。
- 原始数据按 100 行分页，未做虚拟滚动。
- 旧 `StoryApp` / `Jobs.tsx` 源码保留但未被入口引用，不再打包进故事窗口入口。

## 升级提示

- 旧 `story` 标签不会恢复；会提示从「窗口 → 故事图谱」重新打开。
- 旧 schema（<23）打开时只读并提示迁移；设置页可迁移。
