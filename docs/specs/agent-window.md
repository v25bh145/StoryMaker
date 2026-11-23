# 代理agent 窗口

> 状态：已实现 · 2026-11-20（v1.2：工作区树折叠、对话内 Markdown、斜杠菜单）
> 源自：`docs/adr/0014-agent cli代理装配方案.md`（把 agent 循环整体外包给外部 CLI）
> 会推翻的旧约定：v1 的「单窗口左右分栏」与「窗口聚焦时出现『代理agent』顶层菜单」——前者拆成两个单例窗口，后者整体删除

## Problem Statement

StoryMaker 现在只有文件夹、编辑器、Markdown 三类窗口，写代码时得切到终端里跑 `dsh`，对话、会话、权限、模型都散在终端和别的界面里。调研文档（ADR-0014）的结论是把 agent 循环整个交给外部 CLI，宿主只做装配：探测、拉起、会话账本、事件归一化。但仓库里还没有这样一个宿主：没有代理配置，没有对话记录，没有把 `dsh --profile acp` 的多轮会话接进来的通道。

v1 把工作区和对话塞进一个窗口，用一个常驻列表管对话；实际用起来有两个问题：工作区需要长期挂在旁边（像侧栏），对话需要占据大块屏幕（像主编辑区），两者抢同一块宽度；「新建对话」在列表里一出现就是一条空记录，点错、切走都会留下垃圾。

## Solution

新增 `agent` 插件，提供两个全局单例窗口：

- **代理agent 工作区**（窄、常驻）：按工作区文件夹分组的对话树。文件夹行悬停显示 `＋` 新建对话；右键文件夹删除（连同里面的对话）。点对话让对话窗口切过去。
- **代理agent 对话**（宽）：当前对话。没有选中对话时就是「新对话」视图；发送第一条消息时才真正落一条对话记录，切走即丢弃草稿。
- 代理配置（可多个，都是 dsh）和对话记录写在 `<userData>/agent-state.json`，与 `workspace.json` 同级。
- 切换代理只在工作区左下角；没有「代理agent」顶层菜单。
- 模型 / 推理力度 / 权限收在输入框里，对下一次发送生效；新对话的工作区选择在输入框上方。新对话的模型默认值来自 dsh 首次探测的 `configOptions`，不必先发一条才能选。
- 对话走 ACP：`dsh --profile acp` 的 stdio JSON-RPC；一个进程承载一个（代理, 权限）组合，一个对话一个 session。
- 发送、暂停（`session/cancel`）、插入引导（取消当前轮后立刻发新消息）、附件（`resource_link` 文件引用）、上下文用量、每条消息的时间与用量。
- 助手回复按 Markdown 渲染；顺序是「思考 → 工具调用 → 正文」，正文放在最下面，思考和工具各自可折叠。
- 输入框里敲 `/` 调出斜杠菜单：列出代理可用的 skill 与当前工作区文件夹里的文件，选中即作为附件加入这一轮。
- 工作区树的文件夹折叠标记与「文件夹」插件一致（实心三角），不再用文字字符。

## User Stories

1. 作为用户，我想从菜单栏「窗口 → 代理agent 工作区 / 代理agent 对话」分别打开两个窗口，重复打开只把已有窗口提到前面。
2. 作为用户，我想第一次打开时在工作区看到代理选择器：列出已配置的代理，可以新增一个 dsh 代理（名称、命令覆盖、默认权限）。
3. 作为用户，我想选择器只在第一次、代理失效或我主动点左下角代理按钮时出现。
4. 作为用户，我想工作区是树：每个工作区文件夹一行，下面是它自己的对话；点文件夹行展开/收起。
5. 作为用户，我想鼠标移到文件夹行上才出现 `＋`，点它在该文件夹开一条新对话。
6. 作为用户，我想右键文件夹把整个文件夹从工作区移除（连同里面的对话，确认后执行）。
7. 作为用户，我想单击对话就让对话窗口切过去；右键对话可以置顶/取消置顶、重命名、复制 session id、删除。
8. 作为用户，我想新对话一开始不出现在树里；发出第一条消息后才落成一条对话记录。
8b. 作为用户，我想打开「新对话」时输入框在中下方居中，像一张干净的卡片，而不是一条空荡荡的对话区。
9. 作为用户，我想在新对话里选工作区文件夹（已有文件夹或新建一个），不选就不能发。
10. 作为用户，我想没选对话时，对话窗口默认就是「新对话」，不会空白。
11. 作为用户，我想在输入框里随时改模型 / 推理力度 / 权限，下一轮发送用新配置。
12. 作为用户，我想在新建对话时就看到默认模型，而不是「发送后才可选」。
13. 作为用户，我想在生成的对话里点「暂停」真正中断当前轮，已生成的部分保留并标成已暂停。
13b. 作为用户，我想模型某一轮什么都没说时，消息里明确写「这一轮没有文字输出」，而不是一条只有耗时和空白的卡片。
14. 作为用户，我想点「插入引导」时先中断当前轮、再把我新写的内容作为下一轮发出去。
15. 作为用户，我想在已有消息的对话上切权限时得到明确提示：下一轮换新会话，模型不再保留之前的上下文。
15e. 作为用户，我在把权限切到「完全访问」时会被问一次；我可以说「确认」「取消」，也可以说「本次启动内默许」，之后这一次启动里不再问。
15b. 作为用户，我想 agent 回复里的 Markdown（标题、列表、表格、代码块、行内代码、链接）都按格式显示，代码块可读。
15c. 作为用户，我想在输入框里敲 `/` 就能挑 skill 或工作区文件，不用记得路径。
15d. 作为用户，我想删掉正在看的对话后，右侧自动回到能直接发消息的新对话，工作区可选、模型/力度可选。
16. 作为用户，我想每条已发送消息都能右键复制，助手消息还能看这条消息结束时的上下文用量和时间。
17. 作为用户，我想在对话头部看到当前文件夹、上下文占用、session 前缀。
18. 作为开发者，我想 ACP 连接、进程池、会话恢复都封装在插件主进程里，两个窗口都只走总线，不碰 Node。
19. 作为开发者，我想未安装 dsh 时得到明确错误（含探测过的路径），而不是一个永远转圈的窗口。
20. 作为开发者，我想 dsh 进程退出后，下一次发送能自动重启进程并 `session/resume` 接回原 session；恢复失败才新建 session 并提示。
21. 作为开发者，我想所有对话记录与代理配置是原子写入的纯 JSON，损坏时备份并从空状态启动，不阻塞应用启动。

## Implementation Decisions

### 两个窗口

| 窗口类型 | 标题 | 尺寸 | 内容 |
| --- | --- | --- | --- |
| `agent-workspace` | 代理agent 工作区 | 420×720（min 320×420） | 对话树 + 左下角代理按钮 |
| `agent-conversation` | 代理agent 对话 | 900×760（min 520×420） | 配置栏 + 消息 + 输入框 |

两个都是 `singleton`；同一个 `dist/index.html` 入口，UI 按 `sdk.typeId` 分支。插件主进程持有 `activeConversationId`（落盘）与内存里的 `draft`；`active` 事件同时广播给两个窗口，工作区用它高亮、对话窗口用它决定显示哪条。

### 数据与存储

`<userData>/agent-state.json`（`app.getPath('userData')` 下，与 `workspace.json` 同级）：

```ts
interface AgentState {
  version: 1
  selectedAgentId: string | null
  activeConversationId: string | null  // 对话窗口重启后接回哪条
  folders: WorkspaceFolder[]           // 顺序即树里的顺序
  lastFolderPath: string | null
  agents: AgentConfig[]
  conversations: ConversationRecord[]
}

interface WorkspaceFolder { path: string; name: string; addedAt: number }

interface AgentConfig {
  id: string                            // a1, a2…
  name: string
  command: string | null                // null = 自动探测；非空 = 用户覆盖的命令行
  permission: PermissionMode            // 新对话的默认权限
  model: string                         // 最近一次会话里的默认模型值
  effort: string
  options: ConfigOption[]               // dsh 报告的模型/力度选项（探测后缓存）
  defaults: { model?: string; effort?: string; permission?: PermissionMode }
  createdAt: number
  updatedAt: number
}

interface ConversationRecord {
  id: string                            // c1, c2…
  agentId: string
  folderPath: string
  title: string                         // 首条用户消息推导，60 字
  customTitle: string | null
  permission: PermissionMode
  model: string                         // ACP config option 的 value 原样（JSON 数组字符串）
  effort: string                        // reasoning_effort 的 value
  sessionId: string | null
  pinned: boolean
  createdAt: number
  updatedAt: number
  usage: { used: number; size: number } | null
  messages: MessageRecord[]
}
```

`MessageRecord` 分 `user` / `assistant` / `system`。助手消息带 `thoughts`、`tools[]`（`toolCallId/title/kind/status/input/output`）、`usageAtEnd`、`status: streaming|done|cancelled|error`、`createdAt`。system 消息只用于「权限已切换」「重新连接」这类分界提示，UI 渲染成一条居中通知。

写入：400ms 防抖 + 原子写（tmp + rename）。读取失败时把原文件改名成 `agent-state.<ts>.bak`，用空状态启动并在窗口里提示。

`draft` 不落盘：它是「还没发出去的新对话」，只活在插件主进程里；对话窗口关掉或切换对话就清掉。

### dsh 探测与进程

优先级：`STORYMAKER_AGENT_DSH`（测试用）→ 代理配置里的 `command` → PATH 上的 `dsh` → macOS 上 `/Applications/DeepSeek Harness.app`（以及 `~/Applications`）里的 `Contents/MacOS/DeepSeek Harness` + `ELECTRON_RUN_AS_NODE=1` + asar 内 `@deepseek-ai/dsh/lib/bin.js`。启动参数 `--profile acp`。

进程池 key 是 `agentId + permission`：DSH 的 sandbox 模式由进程环境决定（`DSH_PERMISSION_MODE`），一个进程只服务一种权限。进程首次使用时 `initialize`；`session/new` 建立会话，`session/resume` 接回旧会话。进程退出时把池里对应条目标死，并 reject 所有挂起的 prompt；下次使用重新拉起。

每轮 `session/prompt` 用 `Promise` 挂着直到返回 `stopReason`；`session/cancel` 之后等这个 promise 落地再发下一轮。若 15 秒内不落地，杀掉进程、按「进程退出」处理。

### 默认模型与配置栏

草稿还没有 session，拿不到 `session/new` 返回的 `configOptions`。做法：代理记录上缓存 `options`；缓存为空时先开一个临时 session 读 `configOptions` 再 `session/close`（`agent.agent.config`，探测结果写回代理记录）。新建对话时用 `defaults` 预填模型 / 力度 / 权限；配置栏的下拉框就来自这份缓存。

配置控件在输入框内，对下一次发送生效：对话已有 session 时直接 `session/set_config_option`；草稿只改内存里的 `draft`。新对话页把输入框居中（`.chat-empty`），不写空状态说明文字；工作区选择只在草稿时出现在输入框上方。

空回复：一轮结束但没有任何文字、思考或工具时，消息体渲染一行「（这一轮没有文字输出）」，不隐藏这条消息的耗时/状态。

### 会话与权限

- 打开一条对话时确保 session 存在（`session/new` 或 `session/resume`），拿 `configOptions` 刷新缓存。
- 权限是对话属性，也是进程属性。已有消息的对话切权限时：取消当前轮、关掉旧 session、清掉 `sessionId`、追加一条 system 提示；下一轮按新权限的池子建新 session。ACP / dsh 会把权限钉在 session 上，`session/resume` 不会改，所以只能换会话——这一点在 UI 上明说，不假装能保留上下文。
- **切到完全访问（`danger-full-access`）要二次确认。** 完全访问是进程级环境变量（`DSH_PERMISSION_MODE`），等于把整台机器交给 agent，不该是一次下拉点击就完成的动作。两个入口都挡：对话配置栏的权限下拉，以及新建 / 编辑 agent 时把默认权限设成完全访问。
  - 确认框走 `dialog.confirm`（原生消息框）：标题「切换到完全访问？」，正文「这个 agent 将能读写这台机器上的任何文件。」，`detail` 补一句「该对话会换一个新会话。」，按钮 `[取消, 确认, 本次启动内默许]`，`cancelId: 0`，`defaultId: 0`（回车落在取消上）。
  - 「本次启动内默许」= 立即切过去，并且本次启动内所有入口都不再问；状态只存在内存里（agent 插件主模块的模块级变量），重启后重置。权限值本身照常落进 `agent-state.json` / 对话记录，默许标记不落盘。
  - 从完全访问切回别的档位不问。
  - 这项检查放在插件主模块（`agent.permissions.guard`）：UI 只发意图，主模块决定弹不弹。这样「对话里切」和「agent 默认权限」两条路共用同一份判断与同一份默许标记。
- 每轮 prompt 的 `content`：`[{type:'text', text}]` + 每个附件一个 `{type:'resource_link', uri:'file://…', name, mimeType}`。图片路由未开放（`promptCapabilities.image=false`），附件按普通文件引用。
- `session/request_permission` 转到 UI（允许一次 / 拒绝一次），120 秒无响应自动拒绝；没有窗口时直接拒绝。

### ACP 事件归一化

`agent_message_chunk` / `agent_thought_chunk` 按 `messageId` 合并进助手消息；`tool_call` / `tool_call_update` 按 `toolCallId` 更新工具记录并挂到当前助手消息；`usage_update` 写对话用量并快照到结束的助手消息；`config_option_update` 回写模型/推理强度。prompt 的 `stopReason` 决定消息状态：`end_turn` → done，`cancelled` → cancelled，其它 → error。消息与标题变化会再广播一次 `conversation`，工作区树才能立刻看到新标题。

### UI 与总线

窗口内不碰 Node：全部通过 `bridge.request('plugin:agent', …)`。主题：

- `agent.state.get` → 全量状态；`agent.active.get` → `{conversationId, draft}`
- `agent.agent.config` → 代理的模型/力度选项与默认值（必要时先探测）
- `agent.agents.create/update/delete/select`
- `agent.folders.add`（走 host `dialog.openFolder`）/ `agent.folders.remove`（连同对话一起删）
- `agent.conversations.activate/create/open/rename/pin/delete/setConfig/setPermission/config`
- `agent.draft.start/update/discard/send`
- `agent.messages.send/steer/cancel/approval`
- `agent.skills.list` → 代理可用的 skill（dsh 的 `$DSH_HOME/skills`、`profiles/acp/skills`、profile 依赖包里的 `*/skills`、以及 `<userData>/skills`；读 `SKILL.md` 的 name/description）
- `agent.files.list {folderPath}` → 该文件夹根目录的文件（斜杠菜单用，跳过点文件、最多 80 个）
- `agent.clipboard.write`（`electron.clipboard`）
- 事件 `agent.event`：`{type:'conversation'|'conversation-removed'|'agents'|'folders'|'message'|'message-start'|'message-delta'|'thought-delta'|'tool'|'message-end'|'usage'|'approval'|'active'}`

上下文菜单三组：`agent.folder`（将文件夹从工作区移除）、`agent.conversation`（置顶/取消置顶、重命名、复制 session id、删除）、`agent.message`（复制、查看用量）。右键时用 `sdk.openContextMenu(scope, extra)` 把 `folderPath` / `conversationPinned` / `conversationHasSession` / 目标 id 作为 extra 带过去；shell 把 extra 合进 `when` 求值的 facts（facts 是扁平表，不是 `context.` 命名空间）。

工作区窗口的树状态（展开/收起）留在本地；不再有分割线宽度需要持久化。文件夹的展开标记与「文件夹」插件同款：行首 14px 的实心三角（`border-width: 5px 0 5px 8px`，展开时转 90°，悬停变深色），对话行没有箭头，工作区标题本身不可折叠——三种层级在视觉上分开。

对话窗口的输入区是一个 `.composer`：新对话时整块居中成卡片（限宽 720、圆角 16、轻阴影），有消息时贴底。工作区下拉只在新对话出现，位于输入框上方；模型 / 力度 / 权限收在输入框内部、附件按钮右侧，改动只对下一次发送生效。

助手消息的渲染顺序固定为：可折叠的思考 → 可折叠的工具调用 → Markdown 正文。`Markdown.tsx` 是无第三方依赖的渲染器（围栏代码、标题、列表、引用、表格、行内代码/粗体/斜体/删除线/链接），不注入 HTML。正文为空且没有思考/工具时显示「（这一轮没有文字输出）」。

斜杠菜单：`/` 后按正在输入的词过滤，技能最多 8 条、文件最多 6 条，再兜底一条「选择文件…」。上下键移动、Enter/Tab 选中、Esc 关闭；选中技能或文件就把它作为附件（`resource_link`）加入本轮，并把 `/词` 从输入框里删掉。

### 标签拖放

标签拖动的投放区不再只认标题栏那一行：命中判定同时接受组标题栏和它下面的标签条（`.window-tabs` 的实际包围盒），拖到标签条中下部也能投放。拖回自己所在的组时允许投放，按落点算插入位置，等于组内换位（`mergeTargetAt(..., { allowSource: true })`）。

### 贴合拉伸

窗口管理器把共享边当成一条几何线，而不是按「投影重叠」配对的线段：只要某个窗口的这条边和拖动中的那条边坐标相同（容差 1px），它就算这条线上的一员，哪怕两者在长度方向上并不重叠。拖动边线时，这条线上的**所有**邻居一起动（`edgeLine` / `attachesToEdge` / `moveEdgeLine`），边线整体平移；位移量同时受主动窗口和每个邻居的最小尺寸约束，压到最小的那个就顶住。

### 菜单

没有顶层自定义菜单。两个窗口都能从「窗口」菜单里打开：`窗口` 会自动列出单例窗口类型（`window.show:agent-workspace` / `window.show:agent-conversation`）。「文件 → 打开代理agent」和快捷键 `CmdOrCtrl+Shift+A` 打开两个窗口。

### 非目标

- 不实现分叉（用户明确取消；ACP 也不暴露 fork）。
- 不做对话级文件树、不做拖拽附件、不做图片附件。
- 不改窗口分组/标签模型；代理窗口不参与标签合并以外的特殊逻辑。
- 不做多 agent 类型（只有 dsh）。
- 不做「对话窗口多开」：对话窗口单例，由工作区驱动切换。

## Acceptance

- `pnpm verify` 全绿（typecheck、94 条 vitest、build、76 条 Playwright e2e）。
- e2e `e2e/specs/agent-plugin.spec.ts`：**只用本地假 ACP 服务端**（`STORYMAKER_AGENT_DSH=<node> plugins/agent/test/fixtures/fake-acp-server.js`），并断言探测来源是 `env`、`detail` 里是假服务端路径——测试永远不会拉起真实 dsh、不会产生模型费用。覆盖：没有顶层「代理agent」菜单、窗口菜单列出两个类型、树里的文件夹与计数、悬停 `＋`、草稿默认模型、发送前改力度/权限、发送后才入树（标题/权限徽标/高亮）、审批卡片与允许、切走丢弃草稿、对话中切权限产生 system 提示且 `sessionId` 清空、右键文件夹删除、`agent-state.json` 里的 `activeConversationId` 与标题、删除对话后回到可发送的新对话、Markdown 回复按块渲染、空回复占位、`/` 斜杠菜单插入工作区文件与 skills 目录里的技能；标签拖放另有 `e2e/specs/drag-merge.spec.ts` 覆盖拖到标签条下沿与拖到另一组。
- 单元：`plugins/agent/test/` 覆盖 dsh 探测优先级与命令行切分、状态存储（防抖落盘/原子写/损坏备份/标题推导/活动对话清理）、ACP 客户端（initialize、请求、通知、服务端审批反向请求、超时）；`packages/framework/test/geometry.test.ts` 覆盖共享边多邻居的按点选择。
- e2e 还覆盖「模型什么都没说」：假 ACP 服务端收到含「空回复」的 prompt 时直接结束，界面显示占位文案而不是空白消息。
- 真实 dsh 手工验证（一次性，已删除，不在 e2e 里）：`dsh --profile acp` 一轮「只回复两个字：你好」返回 `你好`，`usage_update` 6076/1000000，结束后状态 done。
