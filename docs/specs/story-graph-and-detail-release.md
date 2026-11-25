# 故事图谱 / 故事详情发布说明

日期：2026-11-25

## 交付内容

- 新增 `story-graph`（故事图谱）与 `story-detail`（故事详情）窗口；均可多开，按库/节点去重。
- 全图默认展示所有节点类型与镜头，支持拖拽、缩放、标题与全库搜索、节点类型与字段值筛选、连线、删除和保存筛选视图。节点列表覆盖全部 16 类；编排支持展开层级、右键或双击打开镜头详情。
- 故事详情包含记录和关联图谱。关联图谱以当前节点为中心，可查看直接关联或两层关联，复用全图的搜索与筛选。两个窗口的标签与头部显示数据库文件名。
- storyDB serve v2：schema/rows/mutate/records/delete-plan/graph/search/stats/probe/job logs；版本 `0.5.0`，schema v24（删除 FTS 表、embedding 表、`scene.draft_id`、`scene_beat.draft_id`）。
- core `tasks` 插件 + `task-provider` capability；story 为第一个 provider；系统通知/未读点。
- 设置：最近库、打开已有库、迁移、新建故事库、关于、服务信息。
- folder：`.db` 批量异步探测，故事库/二进制角标，故事库双击开图谱。
- shell：退出守卫（取消/保存全部/不保存/保存失败）、旧 `story` 标签恢复时丢弃并提示。
- 旧故事窗口下线；旧 e2e 迁移到服务 API/图谱窗口。

## 验证

- `pnpm -s typecheck`、`pnpm -s build`、`pnpm -s build:plugins`：通过。
- StoryMaker 单元测试 219 项通过。
- 全量端到端测试 157 项通过，其中故事测试 37 项。另用内置运行时实测了节点拖拽和详情图。
- storyDB pytest 259 项通过。
- storyDB wheel `0.5.0` 构建并装入内置运行时。

## 运行时要求

- 内置 Python 运行时必须包含 storyDB `>= 0.5.0`（serve v2）。升级代码后若仍报 `E_STORY_HTTP_404 ... /stats`，说明应用还在用旧的 `resources/python`，重新执行 `pnpm run prepare:python --download` 或把新 wheel 装进该运行时，然后完全退出并重启应用。

## 已知限制

- 真实 `build_text` / `build_video` 成功路径需要外部 LLM/GLM 密钥与视频源，e2e 未覆盖；任务创建、参数校验、取消、失败与日志路径已覆盖。
- 10,000 节点的布局测试在本机低于 3 秒，交互验收使用 670 节点示例库。
- 建立连线菜单按常用节点对提供类型；边检查器可查看其他连线。
- 筛选视图按数据库保存至本机 `localStorage`。旧图谱视图包含旧版布局设置，需在新界面重建。
- 原始数据按 100 行分页，未做虚拟滚动。
- 旧 `StoryApp` / `Jobs.tsx` 源码保留但未被入口引用，不再打包进故事窗口入口。

## 升级提示

- 旧 `story` 标签不会恢复；会提示从「窗口 → 故事图谱」重新打开。
- 旧 schema 打开时可浏览；原始数据与节点编辑在设置页升级数据库后可用。
