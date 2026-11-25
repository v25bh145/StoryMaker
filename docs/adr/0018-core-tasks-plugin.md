# ADR-0018：任务管理做成 core 插件，story 是第一个 task provider

- 状态：已接受
- 日期：2026-11-25

## 背景

任务页只负责发起故事作业，但「管理整个软件的后台任务」不该由 story 插件独占：未来其他插件也会有长任务。shell 没有内建窗口，所有窗口都是插件 iframe；把任务管理写进 shell 会破坏这个边界。

## 决策

1. **新增随包 core 插件 `plugins/tasks`，窗口类型 `tasks`（单例）。** 它只管理、不发起；菜单「窗口 → 任务管理」，命令 `tasks.open`。
2. **provider 通过 `capabilities:["task-provider"]` 被发现。** tasks 用 `main.plugin.status` 找 provider，通过 `tasks.list/detail/logs/cancel` 总线话题聚合；provider 错误隔离，单个插件挂掉不影响其他任务。
3. **story 实现这四个话题，并保留 `story.tasks.*` 别名。** 任务数据仍来自 storyDB serve 的 `/api/jobs`；tasks 只做聚合、分页、通知和取消转发。
4. **通知在 tasks 侧统一处理。** 应用内 toast + 系统 Notification + 窗口未读点；开关存 tasks 的 `ctx.storage`，默认开；不做菜单角标。
5. **任务页只发起，不列出任务。** 发起成功后给「打开任务管理」入口；构建类作业在故事设置里发起。

## 后果

正面：任务管理可复用到其他插件；story 不再拥有全局任务窗口；通知/未读只有一处实现。

负面：tasks 必须容忍 provider 超时/不可用；跨插件任务详情字段需要约定（当前用 story 的 `Job` 形状）；新增 provider 要同时实现四个话题。
