# Agent CLI 代理装配方案

> **副标题**：OpenDesign 如何在外部 coding-agent CLI 之上装配出「对话式 agent」
> **文档性质**：实现说明 + 接入规范（可直接作为二次实现或新 CLI 接入的检查表）
> **依据**：`github.com/nexu-io/open-design`（Apache-2.0）main 分支快照，2026-11-19 解压于 `/tmp/od`。文中路径行号以该快照为准；上游改动后行号会漂移，函数名与文件名相对稳定。

---

## 0. 摘要

OpenDesign 不实现 agent 循环。它把「对话式 agent」拆成两半：

- **agent 那一半**外包给用户机器上已装的 CLI（Claude Code、Codex、Cursor Agent、Devin、OpenCode、DeepSeek Harness……）。模型调用、工具执行、上下文压缩、权限判定、原生会话续跑，全部由 CLI 自己负责。
- **对话那一半**由 daemon 自己做深：检测与启动、prompt 装配、会话映射与降级、stdout 归一化成事件流、SQLite 记账与恢复、以及一套「宿主文本协议」把 UI 能力塞回给模型。

一句话公式：

```
一次对话轮 = 一条 ChatRequest → 一次 prompt 装配 → 一次 CLI 子进程 → 一条归一化事件流 → 一条 assistant 消息
```

它赌的是「code agent 的循环已经收敛了，接上所有实现优于重写一个」。代价写在 §14：能力取决于适配器、prompt 要在两条路径上手工同步、协议是软的。

---

## 1. 设计前提

### 1.1 三个「不拥有」

| 不拥有 | 结果 |
|---|---|
| 不拥有模型 | 没有 daemon 侧的模型路由/计费主链路；BYOK 凭据只在本轮 run 的生命周期内存在，不落库 |
| 不拥有 agent 循环 | 没有 daemon 实现的 `Read`/`Write`/`Edit` 白名单，没有 daemon 侧的上下文压缩器 |
| 不拥有技能目录 | 技能是文件（`SKILL.md`），运行时**复制**进项目，不改写 CLI 的 home 目录、不写 `.cursorrules` |

`docs/agent-adapters.md` 开篇原文：

> We delegate the **entire agent loop** — model calls, tool use, context management, permission handling, resume, cancel — to the user's existing code agent CLI. OD's job is to detect it, feed it a skill + prompt + working directory, and stream its output back to the web UI.

### 1.2 分工表

| 关注点 | 归属 |
|---|---|
| 模型调用、工具实现、上下文管理/压缩、原生会话状态、工具级权限 | **CLI 子进程** |
| 检测/启动/参数拼装、prompt 装配、skill 落盘、会话映射、事件归一化、持久化、取消、审批姿态 | **daemon**（`apps/daemon`，产品权威） |
| 渲染、交互（表单/折叠/建议）、预览、SSE 消费与重连 | **web**（`apps/web`，Next.js App Router） |

---

## 2. 总体架构

### 2.1 三层

```
apps/web  ──同源 HTTP + SSE──►  apps/daemon  ──stdio(JSONL/JSON-RPC)──►  CLI 子进程
(Next.js)                      (Express)                                  (agent loop 在那边)
                                   │
                                   ├─ SQLite：projects / conversations / messages / runs / agent_sessions
                                   └─ 项目文件目录：真实工作区，CLI 的 cwd
```

- 不是 WebSocket，也不是浏览器直连模型（BYOK 文本路径是例外，见 §11.1）。
- daemon 默认只监听 loopback；非 loopback 需显式 bind/origin/auth。外部 fetch 走 SSRF 策略，预览走 sandbox iframe。
- `apps/daemon/src/server.ts` 负责组合应用，`apps/daemon/src/routes/` 按边界拆路由，共享 DTO 在 `packages/contracts`。

### 2.2 一轮对话的时序

```
用户 ──► web(ChatPane)
          │ 1. POST /api/runs {agentId, projectId, conversationId, message, currentPrompt,
          │                    skillIds, designSystemId, sessionMode, model, locale…}
          ▼
   routes/runs.ts:1412  handleRunCreate
          │ 2. 鉴权 / submission 幂等 / 插件快照 / 选 agent / 解析会话归属
          │ 3. 创建 Run(queued)，钉住本轮 assistant message（条件 UPDATE 抢占）
          ▼
   server.ts:11582  startChatRun
          │ 4. 解析 resume 上下文 → 组装 prompt（稳定段 + 每轮段）
          │ 5. 决定投递方式：文件 stdin / stdin 帧 / argv / profile-stdio
          ▼
   runtimes/agent-process.ts:276  spawnAgentProcess
          │ 6. detached 进程组 + 文件化 stdin + 进程记录（供崩溃后 reap）
          ▼
   CLI 子进程：自己跑循环、自己调模型、自己写文件
          │ 7. stdout：JSONL / JSON-RPC / 纯文本
          ▼
   stream parser（按 def.streamFormat 分派）
          │ 8. 归一化事件 → 持久化 → artifact diff → SSE
          ▼
   web: build-turn-blocks.ts
          │ 9. 折成块：done 之前收进"执行记录"，之后是结论
          ▼
   用户看到：折叠的执行记录 + 结论 + 三条可点的下一步
```

### 2.3 端点一览（与对话直接相关的）

| 端点 | 用途 |
|---|---|
| `POST /api/runs` | **主入口**。创建一次 run；`stream` 响应即 SSE |
| `POST /api/chat` | 同一处理器的兼容入口（`handleRunCreate(..., stream=true)`，`routes/runs.ts:3500`） |
| `GET /api/runs/:id` | run 状态快照（含 `resumable`、失败分类、任务投影） |
| `GET /api/runs/:id/events` | **重连**用：重放持久化事件 |
| `POST /api/runs/:id/cancel` | 取消（杀进程组，`origin: 'user_stop'`） |
| `POST /api/runs/:id/steer` | 中途引导：向仍开着的 stdin 再写一个 user 帧 |
| `POST /api/runs/:id/feedback` | 反馈旁路（Langfuse，需遥测同意） |
| `GET /api/agents` | 适配器清单（`?stream=1` 逐探针推 SSE） |
| `GET /api/skills` / `design-templates` / `design-systems` / `plugins` | 内容注册表 |
| `GET /api/projects/:id/files`、`POST .../upload`、`POST /api/import/folder` | 工作区与导入 |

### 2.4 装配模块清单（若要重写一遍，一共就这几件）

| 模块 | 职责 | 不可退让的边界 |
|---|---|---|
| 契约 + 注册表 | `RuntimeAgentDef` + 唯一 id 数组 | 只放数据/纯 arg-builder；行为进引擎，不进 def |
| 检测器 | 解析真实启动路径 → version → help/models/auth 并行 | 故障隔离；不猜 auth；不缓存可用性 |
| 启动器 | argv 拼装、投递方式、进程组、孤儿回收、参数预算 | prompt 不走 argv；帧协议 stdin 不能被截断 |
| prompt 装配器 | 稳定段/每轮段、skill 落盘、稳定段 hash | nonce 绝不进稳定段；稳定段顺序即字节 |
| 会话账本 | session id、稳定段 hash、usage、失效原因 | 任何「续不上」都必须能退回全量重放 |
| 流解析器 | 每线格式一个，压成同一小组事件 | 只增不改、一行不重开、秒数在客户端 tick |
| 事件总线 | SSE 扇出 + 持久化 + 重放 | 进行中形态不持久化；心跳独立于 agent 是否输出 |
| 宿主协议 | marker 定义/解析/key 校验/别名容忍 | 会被用户可见地利用的标记必须 keyed |

这八件里，只有「流解析器」是随 CLI 数量线性增长的；其余六件的改动都不该因为「多接了一个 CLI」而发生。这条线就是判断一次接入是否做对了的标准。

---

## 3. 装配契约：`RuntimeAgentDef`

### 3.1 为什么是数据而不是类

一个 CLI = 一个**纯对象字面量**。没有 `run()` / `cancel()` / 子类；通用引擎读字段做检测、启动、调用、解析。加 CLI 只需要加一个文件。

```ts
// apps/daemon/src/runtimes/types.ts（节选）
type RuntimeAgentDef = {
  id: string;                    // 唯一键，注册表去重
  name: string;
  bin: string;                   // PATH 上要探测的可执行文件
  fallbackBins?: string[];
  versionArgs: string[];         // 检测探针
  buildArgs: (prompt, imagePaths, extraAllowedDirs?, options?, runtimeContext?) => string[];
  streamFormat: string;          // 决定用哪个解析器
  eventParser?: string;
  promptViaStdin?: boolean;
  promptViaFile?: boolean;
  promptInputFormat?: 'text' | 'stream-json';
  // 能力声明（全是数据，没有行为）
  supportsImagePaths?: boolean;
  externalMcpInjection?: 'claude-mcp-json' | 'acp-merge' | 'opencode-env-content';
  authProbe?: { args: string[]; timeoutMs?: number };
  listModels?: RuntimeListModels;
  // …约 40 个字段
};
```

### 3.2 字段分组（装配时真正要读的那些）

| 组 | 字段 | 引擎怎么用 |
|---|---|---|
| 身份 | `id` `name` `bin` `fallbackBins` `docsUrl` `installUrl` | 注册表、picker、诊断 |
| 检测 | `versionArgs` `versionProbeTimeoutMs` `helpArgs` `capabilityFlags` `hiddenCapabilityFlags` `authProbe` `compatibilityProbe` `listModels` `fetchModels` | §4 的探针链 |
| 调用 | `buildArgs` `env` `encodeStdinPrompt` `maxPromptArgBytes` | §5.4 的参数拼装与预算守卫 |
| 投递 | `promptViaStdin` `promptViaFile` `promptInputFormat` | 决定 prompt 走文件 stdin / stdin 帧 / argv / 临时文件 |
| 传输 | `streamFormat` `eventParser` | §5.5 解析器分派 |
| 续跑 | `resumesSessionViaCli` `resumesSessionViaProfileStdio` `resumesSessionViaAcpLoad` `capturesSessionIdFromStream` | §7 的会话策略 |
| 能力 | `supportsImagePaths` `externalMcpInjection` `acpMcpEnvFormat` `acpTurnEndCompletesPrompt` `acpStdioMcpRemovedInVersion` | 参数与 MCP 注入是否可用 |
| 超时 | `firstOutputTimeoutMs` `inactivityTimeoutMs` | 看门狗 |
| 模型 | `fallbackModels` `reasoningOptions` `defaultModelEnvVar` `supportsCustomModel` | 模型选择器 |

硬约束：**每个字段要么是数据，要么是纯 arg-builder**。一旦某个 CLI 需要「行为」，正确的落点是新增一种 `streamFormat` 或一个共享能力模块，而不是在 def 里塞回调。

### 3.3 注册表

```ts
// apps/daemon/src/runtimes/registry.ts
export const SHIPPED_AGENT_DEFS: RuntimeAgentDef[] = [ amrAgentDef, claudeAgentDef, … ]; // 27 个
export const AGENT_DEFS = [...SHIPPED_AGENT_DEFS, ...readLocalAgentProfileDefs(SHIPPED_AGENT_DEFS)];

// 启动时不变量：id 不得重复
for (const def of AGENT_DEFS) {
  if (ids.has(def.id)) throw new Error(`Duplicate agent definition id: ${def.id}`);
  ids.add(def.id);
}
```

- `SHIPPED_AGENT_DEFS` 回答「这个 build 装了什么」；`AGENT_DEFS` 回答「这台机器能跑什么」（含用户本地 profile）。
- 本地 profile 的 id 禁止与内置冲突，`createLocalAgentDef` 会拦。
- `apps/daemon/src/agents.ts` 只是公共桶文件，本身不定义任何东西。

### 3.4 线格式（8 种）

| `streamFormat` | 解析器 | 适配器 |
|---|---|---|
| `claude-stream-json` | `runtimes/claude-stream.ts` | claude、amp、codebuddy |
| `json-event-stream` | `runtimes/json-event-stream.ts`（+ `eventParser`） | codex、cursor-agent、opencode、antigravity、mimo、byok-opencode |
| `acp-json-rpc` | `agent-protocol/acp/` | amr、devin、hermes、kimi、kiro、kilo、reasonix、trae-cli、vibe |
| `pi-rpc` | `agent-protocol/pi-rpc/` | pi |
| `dsh-profile-jsonl` | profile-stdio | deepseek-harness |
| `qoder-stream-json` | `runtimes/qoder-stream.ts` | qoder |
| `copilot-stream-json` | `copilot-stream.ts` | copilot |
| `plain` | `runtimes/plain-stream.ts` | aider、atomcode、deepseek、qwen、grok-build |

「新 CLI 用已存在的线格式」是常态：一个 def 文件即可。「新线格式」才需要新增 `*-stream.ts` 并加一个 `streamFormat` 值。

### 3.5 已装清单（27 个 shipped def）

```
amr, claude, codex, devin, opencode, byok-opencode, hermes, trae-cli, grok-build,
kimi, cursor-agent, qwen, qoder, copilot, amp, pi, kiro, kilo, vibe, deepseek,
deepseek-harness, aider, antigravity, reasonix, codebuddy, mimo, atomcode
```

---

## 4. 检测与可用性

每次需要「当前可用性」时都现场探测（启动时预热一次，`/api/agents` 或 run 路径再触发），**没有持久化的 24 小时缓存**。

单 def 的探测顺序：

1. `resolveAgentLaunch()` —— 先解析出「运行时真正会 spawn 的那个路径」，而不是 PATH 上碰到的第一个 shim（打包版/自定义安装路径的关键）。
2. version 探针 —— OS 级缺失/不可执行 → 标记不可用；能启动但拒绝 `--version` → 仍算可用，只是没有版本号。
3. 可用性确认后，**并行**跑：help/capability 探针、模型发现、`authProbe`（若有）。

三条设计纪律：

- **故障隔离**：一个坏二进制不能清空整个选择器。
- **不猜测 auth**：没有 `authProbe` 的 def 不根据「配置目录存在与否」编造登录状态，auth 留空/未知。
- **帮助探针结果进进程内 map**（`runtimes/capabilities.ts`），供 arg-builder 判断「这个版本认不认这个 flag」，避免给旧版本塞未知参数（例：Claude 的 partial messages、Cursor 的 `--trust`）。

`/api/agents` 返回 `AgentInfo`：availability、解析路径、version、auth、诊断（带修复动作）、models/model source、reasoning 选项、MCP 元数据。`?stream=1` 时每个探针落地推一条 `agent` 事件，最后 `done`，设置页不必等最慢的 CLI。

---

## 5. 一轮 Run 的生命周期

### 5.1 入口与幂等

`routes/runs.ts:1412 handleRunCreate` 在创建 run 之前做完整校验：

- submission 形状校验 + `getProjectUserSubmission` 幂等（同一 submission 重复到达不重复执行）；
- conversation 归属项目校验（`CONVERSATION_NOT_FOUND`）；
- `DESIGN_SYSTEM_ENRICHMENT_IN_PROGRESS` —— 同会话正在跑设计系统富化的 run 会挡住新 run，返回 409 并让客户端继续跟随已有 runId（视为 no-op）；
- 插件快照必须先解析并 pin（`appliedPluginSnapshotId`），否则拒绝；
- `agentId` 缺省时的默认规则：**配置里的 agent 若当前可用就用它，否则用第一个可用的 def**。这是「run 前默认」，不是失败兜底。

### 5.2 归属与消息钉住

- run 创建时把本轮 assistant 消息行钉住：`pinAssistantMessageOnRunCreate`（`runtimes/chat-run-messages.ts:762`）。实现是一次条件 `UPDATE` 的立即事务，`changes > 0` 才算本次 run 拿到这条消息；并发 run 抢同一条会直接拒绝启动。
- 用户消息在客户端就带 `userMessageId`，daemon 先钉用户行再钉 assistant 行，保证并发尽力持久化时可见轮次顺序不错乱。
- run 结束 `reconcileAssistantMessageOnRunEnd` 收尾（状态、usage、artifact 结果）。

### 5.3 组装

`startChatRun` 是本轮 run 的闭包：解析 `agentId/message/currentPrompt/priorTranscript/resumeContinuation/skillId(s)/designSystemId/sessionMode/model/reasoning/serviceTier/locale/context/...`，然后依次做：

1. 校验 runtime def 的 timeout 提示（在任何副作用之前，避免坏值跑到 watchdog 才炸）；
2. 自动记忆提取（`remember:` / 「我是 X」/「I prefer Y」标记 → `<dataDir>/memory/*.md`，失败不影响 run）；
3. 解析项目 cwd（没有项目则退回 `PROJECT_ROOT`）；
4. 图片路径净化（限 `UPLOAD_DIR` + 大小上限）、附件路径穿越校验；
5. MCP 配置与 OAuth token 预解析（供 prompt 里提醒模型别调合成的 `*_authenticate` 工具）；
6. 组装 prompt（§6）；
7. 记录 artifact 基线快照（供结束时 diff）。

### 5.4 启动

`spawnAgentProcess`（`runtimes/agent-process.ts:276`）：

- **prompt 以文件做 stdin**：整段 prompt 写进 `<dataDir>/runs/<runId>/`，用文件描述符当子进程 stdin —— 规避 argv 长度上限，也避免管道写入的截断。只有 argv-only 的适配器才走参数。
- **`detached: true`**（POSIX）：子进程自成进程组，取消时按组 kill。
- **进程记录**：写 `runs/<runId>` 记录（launchPath、pid、ownerPid、时间戳），daemon 崩溃重启后据此判定 `own` / `owner_alive` / `gone` / `identity_mismatch` / `reap`，回收孤儿 agent。
- **stdin 模式三态**：`'pipe'`（帧协议：stream-json / JSON-RPC，不能截断）、`'ignore'`（argv/file 投递）、`{ prompt }`（纯文本 stdin）。
- Windows 上 `.cmd/.bat` shim 需要 `windowsVerbatimArguments`，否则 Node 二次转义会坏含空格路径。

### 5.5 解析

`def.streamFormat` 分派到对应 parser，parser 只做一件事：把 CLI 的原始输出压成**一小组 UI 事件**。`claude-stream.ts` 的头注释把目标写得很清楚：

```
status / text_delta / thinking_delta / tool_use / tool_result / usage
```

`claude-stream.ts` 同时处理两种 Claude 输出（有没有 `--include-partial-messages`）、累积分片的 tool_use JSON、在参数流里扫描出「要写的文件路径」（`tool_input_target` + 每约 512 字符一条 `tool_input_progress`），并为每行记一个**不可移动的起点** `startedAt` —— 秒数在客户端 tick，daemon 不每秒推事件。

### 5.6 终态

- **artifact 结果**优先用文件系统 diff（run 前基线 vs run 后快照），拿不到基线再退回工具流计数（`filesWrittenSource: 'filesystem' | 'tool_stream'`）。
- usage / cost / duration 只在 CLI 报告时保留，不编造。
- `end` 帧携带 `status`、`artifactCount/artifactPaths`、`resumable`、`endedWithUnfinishedWork`、媒体失败记录等；客户端据此决定终态文案，不需要再拉一次状态。

### 5.7 失败、重试、恢复

- **run 级自动重试**：`run_retry_attempted` 事件（今天 `retry_max_attempts = 1`）。重试期间第一次的 `error` 帧被刻意缓存不直接暴露，UI 显示「还在重试」。
- **失败分类**：`failureCategory` / `failureDetail` / `failureAction` / `retryable` 是 daemon 的**判决**，落在持久化事件上，刷新后同一张卡片还会给同样的按钮。
- **不做跨 agent 兜底**：崩溃/鉴权失败/超时就是这一轮失败；用户换 agent 重发。唯一的自动恢复是**同一 agent** 的过期 session 清理 + 全量重放（§7.4）。

### 5.8 取消与中途引导

| 动作 | 语义 |
|---|---|
| `POST /cancel` | 打断：杀进程组，`origin: 'user_stop'`，终态 `canceled` |
| `POST /steer` | 纠偏：不打断，向仍开着的 stdin 再写一个 `user` 帧，模型飞行中读到；被 steer 的文本同样落库为一条 user 消息（append-only，位置就在它 steering 的那条 assistant 之后） |
| 能力判定 | `runtimeAcceptsMidTurnInput(def)`。不支持 → `409 RUN_STEERING_UNSUPPORTED`（永久，前端应停止展示该入口）；run 已过收口阶段 → 另一种 code，「当成新的一轮发」 |

---

## 6. Prompt 装配

### 6.1 两截式

一次 run 的输入是「**稳定段** + **每轮段**」。分开的唯一理由是上游 prompt cache：稳定段逐字节相同 → 命中缓存；nonce/时间戳进稳定段 → 每轮必 miss。

```ts
// apps/daemon/src/server.ts:12961 附近
const stableInstructionFingerprint = (…).join('\n\n---\n\n');
const currentStableHash = hashStableInstructions(stableInstructionFingerprint);
const includeStableInstructions = computeIncludeStable(
  agentResumePromptPolicy.skipTranscript,   // 是否真的续上了原生会话
  agentResumeCtx.storedStablePromptHash,    // 上次这个 session 收到的稳定段 hash
  currentStableHash,
);
run.promptCache = describeStablePromptCache({…});  // 诊断：为何重发/为何跳过
```

判定只有一行（`agent-session-resume.ts:417`）：

```ts
return !isResuming || storedStableHash !== currentStableHash;
```

即：**只有「确实在续一个原生会话」且「稳定段逐字节没变」时，才不重发稳定段**。创建轮、换 agent、hash 变了、旧 session 没有记录 hash —— 一律重发。

### 6.2 稳定段构成

| 块 | 内容 |
|---|---|
| `daemonSystemPrompt` | 契约、输出约定、UI locale 规则（`apps/daemon/src/prompts/`），以及 `composeSystemPrompt` 组进来的 **design system tokens、选中的 `SKILL.md` 正文、craft 通用规则、memory、项目元数据** |
| `runtimeToolPrompt` | 本轮有效的工具/权限说明；工具 token 授权存在与否会翻转它的内容 |
| `systemPrompt`（客户端） | 客户端显式覆盖位；daemon 路径上通常为空（web 只在 BYOK proxy 路径传 `system`） |
| `odNextStableContextPrompt` | 仅 OD Next 路径，任务包投影 |

分节 hash 会一起记录（`StableSectionHashes`），**只用于诊断**「是哪一节漂了」，绝不参与重发决策。

### 6.3 每轮段构成

- 用户这句话（`currentPrompt`；`message` 里可能还带着历史 transcript）
- 附件清单（项目内相对路径，逐个过路径穿越守卫）
- 上一轮未完成的 TodoWrite 清单（`renderUnfinishedTodoRecall`，没有未完成项时整段不渲染）
- **每轮 nonce 切片**：done marker、三条 follow-up 建议、artifact focus、标题任务、locale 复述

> 为什么 nonce 必须在每轮段：一个每轮都变的 key 放进稳定前缀，等于每轮保证一次 cache miss，还会把整段对话历史下游的缓存全废掉（`server.ts` 的注释原话）。

### 6.4 本地 CLI 没有 system 通道

Claude Code 等本地 CLI 不像 Messages API 有独立 `system` 字段，所以 **整段组装好的 system prompt（含 design system + skill + craft + memory）是被折进 user message 一起送的**：

> Local code agents don't accept a separate "system" channel the way the Messages API does — we fold the skill + design-system prompt into the user message.

推论：**「prompt 常量里写了什么」和「模型实际收到的 system」不是一回事**。排查生成物行为时要看最终拼接结果（稳定段是否被跳过、折叠进了哪条消息），而不是单个 prompt 文件。

### 6.5 skill 落盘：复制，不是软链

每个 run：

1. 解析主 skill + `@` 提及的 `skillIds` + 插件提供的 skill；
2. 把选中的 `SKILL.md` 正文拼进 system prompt；**不**自动内联 `references/*.md`，而是在 skill 根前言里告诉 agent「文件在哪、旁边有哪些 side file」，让它按需读；
3. 把每个 skill 目录**递归复制**到 `<项目cwd>/.od-skills/<basename>-<源路径hash>/`（跨文件系统失败时退回流式复制）；
4. prompt 里同时给 cwd 相对路径和绝对源路径兜底；能收 `--add-dir` 的 def 再把 skill / design-system 根作为额外目录传入。

为什么复制：staged 目录是一个**写屏障** —— agent 改文件改不到仓库里的源 skill。这也是 `RuntimeAgentDef` 里没有 `nativeSkillLoading` / `skillInjectionStrategy` 字段的原因。

### 6.6 缓存纪律（三条硬规则）

1. nonce / 时间戳 / 每轮清单 **只能**进每轮段。
2. 稳定段的内容顺序不能随手改（顺序即字节，字节即 hash）。
3. 跳过稳定段的唯一依据是 hash 相等；「上次好像发过了」不是依据。

### 6.7 OD Next 分支（默认开启）

`composeSystemPrompt` 顶部有一个早返回（`apps/daemon/src/prompts/system.ts:905`）：

```ts
if (odNextStrategyRecipe) {
  return composeOdNextStrategyRequestPromptV2(odNextStrategyRecipe, {...});
}
// ↓ 下面整条 legacy 栈在这条路径上被跳过
```

命中时 prompt 来自插件 `plugins/_official/scenarios/od-next-strategy/`（manifest 版本 3.3.8）：

| 资产 | 作用 |
|---|---|
| `assets/core-system-prompt.md` | 核心 |
| `assets/general-orchestration.md` | 编排 |
| `assets/task-profiles/<taskType>.md` | 按任务类型选一个（prototype / ppt / …） |
| `open-design.json` 里的 `resources[*]` | 非 prompt 文件（设备壳、`layout.css` 等），落成项目里的 `.od-frames/` |

资产白名单是显式的（`plugins/strategy-package.ts:158` 构建 roster）：`open-design.json`、`SKILL.md`、core、orchestration、选中的 task profile、mapping、该 profile 的 resources —— **只有这些文件被读、被哈希进包身份**。文件夹里的 `AGENTS.md` 零运行时影响。

策略内部还有一个 `pipeline.stages`：`discovery`（question-form）→ `plan`（direction-picker + todo-write）→ `generate`（file-write / live-artifact）。

rollout 判定是「策略 + 本次 run 事实」的 AND（`apps/daemon/src/strategies/od-next/rollout.ts:151`），所以两侧 prompt 的分叉表现为**间歇性** bug 而不是可复现 bug：用户显式选过 scenario、`sourceKind` 不是 `bundled`、`provenance` 不是 `automatic_default`，都会退回 legacy 路径。

### 6.8 双份 prompt 的漂移纪律

daemon 侧 `apps/daemon/src/prompts/*.ts` 与 API/BYOK 侧 `packages/contracts/src/prompts/*.ts` 是**手工维护的镜像**。`docs/prompt-composition.md` 承认已有 5 对发生漂移：

| 文件 | daemon | contracts |
|---|---|---|
| `system.ts` | 2048 | 1141 |
| `discovery.ts` | 317 | 286 |
| `directions.ts` | 321 | 284 |
| `media-contract.ts` | 594 | 154 |
| `official-system.ts` | 202 | 163 |
| `core-slim.ts` | 429 | **不存在** |

唯一做对的例子是 deck 契约：单一来源 `packages/contracts/src/prompts/deck-framework.ts:573`，三条 prompt 路径都消费它，daemon 侧只剩 10 行 re-export。

**编辑规则**：改影响生成物的规则前，先列出「会拼 prompt 的每一条路径」，逐条说明改动是否到达；测试绿不等于到达（快照矩阵里所有 scenario 都走 legacy 分支，看不见 OD Next 回归）。

---

## 7. 会话与续跑

### 7.1 两种模式

| | 有原生 session 的适配器 | 没有的适配器 |
|---|---|---|
| 做法 | 存 CLI 的 session id，下一轮用 `--resume` / `session/load` / profile-stdio 冷续 | 每轮新起进程，把历史 transcript 重新拼进 user message |
| 发送量 | 只发最新一轮；稳定段按 hash 决定是否重发 | 全量重发 |
| 现状 | 少数显式声明：`resumesSessionViaCli`（antigravity、claude、codebuddy、codex、opencode）、`resumesSessionViaProfileStdio`（deepseek-harness）、`resumesSessionViaAcpLoad`（amr）；另有 pi 在 `pi-rpc` 会话层用 `parentSession`/`switch_session` 续，不走 def 字段声明 | 其余绝大多数 |

代码注释的措辞：*"not just the 6 with native resume: the 21 that start a fresh process each turn are exactly the ones with no other way to know"* —— 也就是说**多轮记忆的默认实现是「重放历史」**，而不是「模型端会话」。

### 7.2 策略对象与状态

```ts
// apps/daemon/src/agent-session-resume.ts
interface AgentResumePromptPolicy {
  mode: 'resume-session' | 'full-transcript';
  resumeSessionId: string | null;   // 要续的上游句柄
  skipTranscript: boolean;          // 只在确实续上时为 true
  requiresFullTranscript: boolean;
  invalidationReason: ResumeInvalidationReason | null;
}
```

持久化在 SQLite `agent_sessions`：session id、上次的 assistant message id、稳定段 hash、上次 input tokens、分节 hash。`createPhysicalAgentSessionUsageTracker` 保证**物理 attempt 之间不串 usage**：逻辑 run 重试保留事件历史，但新 session 从零开始，只有「精确续同一个 session」才继承。

### 7.3 失效判定

续跑前要过一组守卫（模型变了吗、cwd 变了吗、cursor 变了吗、上游句柄还在吗）。被拒绝时记录 `invalidationReason`，并且**仍然上报** `storedLastMessageId` —— 它是「这个 session 上次在处理哪个请求」的锚点，续跑被拒的一轮要靠它重述原始请求。

### 7.4 降级路径

`AgentResumeFailurePolicy`：

```ts
{ resumeFailed, clearStaleSession, autoReseedFullTranscript, reason: 'resume_failed' }
```

即：识别出「续跑目标不存在」→ 清掉陈旧句柄 → **这一轮立即以全量 transcript 重跑**。各家 CLI 的失败签名是手工核对过的（`agent-session-resume.ts`）：

| CLI | 签名 |
|---|---|
| Claude | stderr 里的 resume 失败文案，或 stream-json `result` 事件（不扫普通 stdout，避免把模型正文里的 "session not found" 误判） |
| Codex | `no rollout found for thread id` / `thread/resume failed` |
| OpenCode | `Session not found` / `NotFoundError` |

### 7.5 AMR compaction continuation（ACP 扩展 v1）

契约在 `packages/contracts/src/api/amr-continuation.ts`。`initialize` 必须同时广告 `loadSession` 和 `_meta["com.open-design.nativeSessionContinue"].version = 1`；结构化错误 `OPENCODE_COMPACTION_CONTINUATION_INCOMPLETE` 可以携带**持久 session id + 精确的 user/assistant 游标**（前提是所有观察到的工具结果都是终态）。

daemon 的动作：等上一个进程树静默 → 新进程里 `session/load` 同一 session → 只带游标发 `_session/continue`。Vela 转调 OpenCode 的 `POST /session/:sessionID/continue`，OpenCode 在串行 runner 下复查历史与已提交工具，**不插入新的用户 prompt** 继续模型循环。

限制：**每个物理 Run 最多一次**。取消、历史缺失/变化、有未完成/未知工具、版本不支持、恢复次数用尽 —— 一律失败收口。旧的 compaction 失败文案只分类，不授权重放。

### 7.6 未完成清单 recall

上一轮最后一个 `TodoWrite` 的输入被读出来，以「事实」形式交给模型（每轮段），由模型自己决定还有没有未完成项。**所有 runtime 都给**，不只是能续跑的 —— 每轮新起进程的那批恰恰最需要它。读取失败降级为「没有未完成」。

---

## 8. 传输层

### 8.1 SSE 帧类型

```ts
// packages/contracts/src/sse/chat.ts:511
type ChatSseEvent =
  | 'start'                 // run 句柄、agent、bin、model、cwd、strategyTask 投影
  | 'run_retry_attempted'   // 自动重试开始（含 failure_category，rate_limit 有专门文案）
  | 'agent'                 // 归一化后的 agent 事件（见 8.2）
  | 'stdout'                // 纯文本 CLI 的分块
  | 'stderr'                // 只在非零退出时附到错误上
  | 'diagnostic'            // 带外诊断，按 type 区分，客户端忽略不认识的
  | 'error'                 // 结构化错误码 + 失败分类 + stderr 尾巴
  | 'end';                  // 终态：status / artifact / resumable / endedWithUnfinishedWork
```

### 8.2 `agent` 事件的子类型

| 类别 | 事件 |
|---|---|
| 文本/思考 | `text_delta`、`thinking_start`、`thinking_delta`、`thinking_tokens` |
| 生命周期 | `status`、`done_key`、`usage`、`request_usage` |
| 工具 | `tool_use`、`tool_input_delta`、`tool_input_target`、`tool_input_progress`、`tool_in_flight`、`tool_result`、`tool_loop` |
| 宿主协议回执 | `next_steps`、`artifact_focus`、`conversation_title` |
| 其它 | `fabricated_role_marker`（模型伪造角色标记的告警）、`raw`（未识别的行，已按预算截断）、`strategy_task_continuation` |

设计意图（注释原话）：**流式下位置不能回溯挪动**。所以 `tool_input_target`（路径一旦闭合就发）、`tool_input_progress`（已写行数）都是「只增不改」的早期形态，最终由 `tool_use` 收敛同一行（`dropSupersededInFlightToolUses`），避免「一行变两行」「秒数跳回 0」。

### 8.3 三种流通道

| 通道 | 来源 | 前端处理 |
|---|---|---|
| `agent` | 结构化 CLI 的 parser | 逐事件映射成 `AgentEvent` |
| `stdout` | 纯文本 CLI | 包成一条滚动的 `text` |
| `stderr` | 意外输出 | 非零退出时才把尾巴附到错误消息 |

### 8.4 心跳、空闲超时、重连

- daemon 对每条 SSE 挂无条件心跳：**25 秒**一个注释帧，与 agent 是否在吐东西无关。
- 客户端读超时 **75 秒**（3 个心跳）才判定这条连接死了。为什么不用「多久没输出」：AMR `session/new` 中位数 26.7 秒、Claude 思考静默过 36 秒、Codex 有过 274.9 秒零输出 —— 按输出计超时会把正常慢判成断线。
- 刷新页面不丢进度：`reattachDaemonRun` 重新订阅 `/api/runs/:id/events`，重放持久化事件。
- 浏览器与 daemon 之间永远隔着一层代理（dev rewrite / 打包版 sidecar），上游中途死掉时代理可能既不 EOF 也不报错 —— 这就是心跳判据必须存在的原因。

### 8.5 持久化边界

- 持久化（`PersistedAgentEvent`）：`status`、`text`（由 `text_delta` 累积）、`thinking`、`tool_use` / `tool_result`、`usage`、`done_key`、`next_steps`、`artifact_focus`、错误事件等。
- **不**持久化：`tool_input_target`、`tool_input_progress`、`tool_in_flight` 这类「进行中形态」—— 结束后由 `tool_use` 承载同样事实，重载必须只显示一行。
- 事件 payload 有存储预算（`runtimes/run-event-payload-budget.ts`），超了会截断并在事件上带 `truncated`，客户端据此知道 payload 不完整。
- 可选 per-run JSONL 镜像（`ChatRunStatusResponse.eventsLogPath`）。

---

## 9. 宿主协议：用文本补 CLI 的能力缺口

### 9.1 动机

第三方 CLI 里加不进工具，也改不了 system 通道。于是需要 host 配合的行为全部做成**模型输出里的标记**，由前端解析。代价是「软的」：靠模型自觉、会被伪造、需要容忍别名与围栏。

### 9.2 `<question-form>`：让 agent 会追问

- 它是**助手正文**，不是 tool call（prompt 里明确写："The `<question-form>` block is assistant text that the OpenDesign host parses for the Questions UI, not a tool call"）。
- body 是 JSON：

```html
<question-form id="discovery" title="Quick brief — 30 seconds">
{ "questions": [
  { "id": "platform", "label": "Platform", "type": "radio",
    "options": ["Mobile (iOS/Android)", "Desktop web", "Responsive"], "required": true },
  { "id": "audience", "label": "Primary audience", "type": "text", "placeholder": "e.g. SaaS buyers" }
] }
</question-form>
```

- 解析器：`apps/web/src/artifacts/question-form.ts`；支持 `radio/checkbox/select/text/textarea/number/range/date/time/datetime-local/color/url/email/tel/file/switch/direction-cards`。
- `<ask-question>` 是别名（issue #1194：模型漂移到口语化标签时也不要把原始标记漏进正文）。
- prompt 侧纪律：需要提问时**先发完整表单再停手**，不要写代码、不要开工、不要叙述「我在等你」；表单也算收口，之后的 done marker / next-steps 都应省略。
- 用户填完，答案作为**下一条 user 消息**发回（OD Next 还带 `strategyTaskExecutionId` 续上同一逻辑任务）。

### 9.3 `<od-done key="…"/>`：切「过程叙述 / 结论」

- 每轮一个**随机 key**：daemon 注入 prompt，同时用 `done_key` 事件把 key 发给前端；客户端只认这一轮的 key。
- 语义：marker 之前的正文是过程叙述（收进折叠的「执行记录」），之后是结论（留在正文区）。
- 为什么必须带 key：裸 `<done/>` 从未被产品提示词教过，而该字样在仓库里到处都有，任何 agent 都可能「蒙对」—— 于是换成 per-turn key，并且**代码块里的 marker 一律忽略**（防围栏伪造）。
- 位置铁律：先发标记再写结论；标记最多一次，且只在活干完时发。

### 9.4 三条 follow-up 建议：`<od-next key value/>`

```html
<od-next key="a7f3c91ed2b40561" value="再加一页订单列表"/>
<od-next key="a7f3c91ed2b40561" value="把商品卡换成两列布局"/>
<od-next key="a7f3c91ed2b40561" value="补一套深色模式"/>
```

- `key` 与 done marker 共用同一个 nonce（省一次造 key、省一条事件，且模型本轮已经抄过这个字符串）。
- 规则：正好三条、一条一个 `value`、无项目符号、无编号、无句末标点、不配对。
- 为什么 keyed：点一下就是把那句话**原样**作为用户下一轮输入发出去 —— 无 key 的话，agent 读过的任何文档都能往用户的输入框里种一句话。
- 语言跟随 run 的 UI locale（该规则必须在每轮段复述，因为稳定段在续跑轮会被丢掉）。

### 9.5 artifact focus 与标题

```html
<od-focus key="a7f3c91ed2b40561" open="index.html"/>
<od-focus key="a7f3c91ed2b40561" show="index.html, report.md"/>
```

- `artifact_focus`：keyed 标记，`open=` 指定主预览文件、`show=` 指定多文件列表；宿主读取并渲染到预览区。keyed 的理由同 9.4：防止 agent 只是「读过」的文档劫持预览。
- `<od-title>`：内部标题任务，只在非续跑轮请求（`titleGeneration && !isResuming`），输出 2–6 词标题，前端解析后从正文剥离。

### 9.6 `<artifact>` 物化（无工具运行时）

`streamFormat: 'plain'` 的适配器没有结构化 file-write。模型输出 Anthropic 风格的源码块，daemon 在 run 结束时扫描并落盘：

```html
<artifact identifier="landing-page" type="text/html" title="Landing page">
<!doctype html> …
</artifact>
```

| artifact type | 落成文件 |
|---|---|
| `text/html` / `html` | `<identifier>.html` |
| `text/css` / `css` | `<identifier>.css` |
| `image/svg+xml` / `svg` | `<identifier>.svg` |
| `text/markdown` / `markdown` / `md` | `<identifier>.md` |

identifier 会 slug 化，撞名加 `-2`、`-3`；没有可识别块则原样不动。放在 daemon 侧做，是为了 headless 与 web 走同一套交付：**没有浏览器在场时项目文件也存在**。

### 9.7 协议健壮性原则

1. 需要 host 理解的一切都必须能在**纯文本**里表达（不能依赖工具调用）。
2. 会被「用户可见地」利用的标记必须 keyed（done / next-steps / artifact-focus）。
3. 标记必须可剥可容忍：别名、代码围栏、半截流、旧格式持久化数据都要能读。
4. 标记的说明、示例、正则要放在同一个文件里（例：`packages/contracts/src/api/*-marker.ts`），否则指令与解析器会漂。

---

## 10. 权限与安全边界

### 10.1 非交互姿态（硬编码在 def 里）

daemon 跑 CLI 时**没有 TTY**，任何交互式审批都会把 run 挂死。所以每个 def 都选非交互模式：

| CLI | 参数 |
|---|---|
| Claude | `--permission-mode bypassPermissions` |
| Cursor Agent | `--force`（+ 能力门控 `--trust`） |
| Devin | `--permission-mode dangerous --respect-workspace-trust false` |
| Qoder / Trae / Qwen | `--yolo` |
| Copilot | `--allow-all-tools` |
| Amp | `--dangerously-allow-all` |
| DeepSeek | `--auto` |
| OpenCode | 仅当 `run --help` 广告了 `--dangerously-skip-permissions` 才加 |
| Codex | 默认 `workspace-write` + 网络；Windows/WSL 或 `OD_CODEX_SANDBOX=danger-full-access` 才降级 |

### 10.2 「执行根」不是沙箱

文档原话：*"The effective project cwd is an execution root, not a uniform OpenDesign sandbox"*。项目目录只是 cwd；真正的边界是 CLI 自己的 sandbox 和 provider/org 策略。传了外部目录（`--add-dir`）就是把 CLI 的可达范围又放大一圈。

### 10.3 平台侧边界

- 文件路由对项目根做 canonicalize + safe path；上传路径穿越单独守。
- artifact / plugin 预览在 sandbox iframe 内；srcDoc vs URL 的决策在 `apps/web/src/components/file-viewer-render-mode.ts`。
- 外部 fetch / proxy 走 SSRF 策略；`reasoning` 出口有额外授权闸（`reasoning-egress.ts`）。
- 文件夹导入用 desktop 主进程签发的**短时、单次 HMAC token**。
- BYOK 密钥只在本 run 闭包里存在，**不持久化**；落库的 run body 不含原始 secret。

---

## 11. BYOK 与「没有 CLI」的路径

### 11.1 浏览器直连（文本态）

`apps/web/src/providers/anthropic.ts` 等直接用 SDK 在浏览器里打 provider（`dangerouslyAllowBrowser: true`，key 不出本机）。这条路径没有文件系统工具 → 交付靠 §9.6 的 `<artifact>` 块，属于 text-artifact 执行档。

### 11.2 `byok-opencode`（带工具的 BYOK）

把 API provider 凭据翻译成 OpenCode 配置（`OPENCODE_CONFIG_CONTENT` + 子进程 env），仍由已安装的 `opencode` 进程拥有模型/工具循环。调用形如 `opencode run --format json`，prompt 走 stdin，续跑用 `-s <sessionID>`。**不存在 daemon 自研的 fallback 循环**，也不是本地 agent 失败后的自动恢复目标。

### 11.3 媒体工具闭环（daemon 唯一自己拥有的循环）

生成图/语音/视频这类工具 daemon 能自己执行（`byok-tools.ts` + `routes/chat.ts` 的 `registerByokToolChatProxy`）：

```ts
for (let loop = 0; loop < MAX_BYOK_TOOL_LOOPS; loop++) {   // MAX_BYOK_TOOL_LOOPS = 3
  const turn = await runTurn(sse, workingMessages);
  if (turn.kind === 'text_end') { sse.send('end', {}); return sse.end(); }
  workingMessages.push(turn.assistantMessage);
  for (const call of turn.toolCalls) {
    // 结果以 role:'tool' 消息回灌；同时落一条 daemon 日志，方便用户 grep
    workingMessages.push({ role: 'tool', tool_call_id: call.id, content: buildToolResultContent(result) });
  }
}
```

上限 3 轮，第 4 轮直接优雅收尾（避免无限付费的图像/视频循环）。已注册的代理：`/api/proxy/senseaudio/stream`、`/api/proxy/aihubmix/stream`（按模型名分流到 Anthropic/Gemini/OpenAI 三种线）。

---

## 12. 接入一个新 CLI 的装配步骤

> 目标：不改引擎代码。改引擎只在「新线格式」时才允许。

1. **判断线格式**：能复用 `claude-stream-json` / `json-event-stream` / `acp-json-rpc` / `plain` 之一吗？能就省掉全部解析工作。
2. **写 `runtimes/defs/<cli>.ts`**：一个 `RuntimeAgentDef` 字面量。
   - `bin` + `fallbackBins` + `versionArgs`；
   - `streamFormat`（+ 必要时 `eventParser`）；
   - `buildArgs`：只做 argv 拼装，读 `capabilities` 判断 flag 是否可用；
   - 投递方式：优先 `promptViaStdin`；argv-only 必须声明 `maxPromptArgBytes` 并让预算守卫生效；
   - 非交互权限参数；
   - 若支持原生会话：声明 `resumesSessionViaCli` / `resumesSessionViaProfileStdio` / `resumesSessionViaAcpLoad` 之一，并确认 `buildArgs` 能接 `resumeSessionId` / `newSessionId`。
3. **注册**：加进 `registry.ts` 的 `SHIPPED_AGENT_DEFS`。启动时 id 冲突会直接抛。
4. **续跑失败签名**：如果能续跑，在 `agent-session-resume.ts` 加入该 CLI 的「session 不存在」签名，否则陈旧句柄永远不会被清理。
5. **MCP**：确认注入方式（`claude-mcp-json` / `acp-merge` / `opencode-env-content`），不要假设所有 CLI 支持 `--mcp-config`。
6. **预算与超时**：给 `firstOutputTimeoutMs` / `inactivityTimeoutMs` 合理值；agent 静默 ≠ 挂死（见 §8.4 的实测数字）。
7. **检测语义**：只声明你真能探测的东西。登录态归 CLI 管就别假装知道；有 `authProbe` 才给 auth 状态。
8. **验证**：
   - `/api/agents?stream=1` 能看到它、版本、模型；
   - 一轮普通对话能出文本与工具行；
   - 第二轮能续上（或明确走全量重放）；
   - 取消能杀掉整棵进程树（`ps` 确认没有孤儿）；
   - 没项目 cwd 的 run 也能跑（退回 `PROJECT_ROOT`）。

**反例（会踩的坑）**：

- 给旧版本塞新 flag → 用 `capabilities` 门控，不要硬编码。
- 在 argv 里传大 prompt → Windows `CreateProcess` 32,767 字符上限，报 `spawn ENAMETOOLONG`/`E2BIG`；要么走 stdin，要么声明预算并让 `AGENT_PROMPT_TOO_LARGE` 提前失败。
- 用 `--json` 但该 CLI 只在结束时吐一个汇总对象 → UI 会整轮冻结；纯文本流反而更好。
- 假设有 TTY → 审批提示挂死；必须显式非交互参数。
- 假设有 `system` 通道 → design system / skill 会被丢掉。

---

## 13. 能力矩阵（装配视角）

| 适配器 | 线格式 | prompt 投递 | 原生续跑 | 非交互权限 |
|---|---|---|---|---|
| claude | `claude-stream-json` | stdin JSONL `user` 帧 | `--resume` / `--session-id` | `bypassPermissions` |
| codex | `json-event-stream`（app-server） | stdio JSON-RPC `turn/start` | `thread/resume` | `workspace-write`（Win/WSL：`danger-full-access`） |
| opencode | `json-event-stream` | stdin | `-s <sessionID>` | 能力门控的 skip-permissions |
| byok-opencode | `json-event-stream` | stdin | 同 opencode | 同上 |
| cursor-agent | `json-event-stream` | stdin | — | `--force`（+`--trust`） |
| devin | `acp-json-rpc` | JSON-RPC | —（ACP `session/load` 仅 `amr` 声明） | `--permission-mode dangerous` |
| copilot | `copilot-stream-json` | stdin | — | `--allow-all-tools` |
| qoder | `qoder-stream-json` | stdin | — | `--yolo` |
| pi | `pi-rpc` | JSON-RPC `prompt` | `parentSession`（`switch_session` 续） | 无 CLI flag（由 pi-rpc 会话层处理） |
| deepseek | `plain` | argv（30KB 预算） | — | `--auto` |
| deepseek-harness | `dsh-profile-jsonl` | profile-stdio | profile session 冷续 | 由 profile 决定 |
| aider / qwen / atomcode / grok-build | `plain` | 各自 | — | qwen `--yolo` |

> 「—」= 该 def 未声明原生续跑，按 §7.1 走全量重放。矩阵会随上游 def 变化，以 `runtimes/defs/*.ts` 为准。

---

## 14. 风险与开放问题

| 风险 | 表现 | 现有缓解 |
|---|---|---|
| 能力碎片化 | 换个 CLI 就少一半体验（无续跑、无图片、无中途引导） | 文本协议补 UI 能力；`AgentInfo` 如实呈现；picker 禁用不可用项 |
| prompt 双份漂移 | 同一规则在 daemon 与 contracts 两侧不一致，表现为间歇性 bug | 单源化（deck 契约）+ 编辑规则 + 快照矩阵（但矩阵只覆盖 legacy 分支） |
| prompt cache 破坏 | 每轮 nonce 进稳定段 → 每轮 miss 且污染下游历史 | nonce 强制进每轮段；`promptCache` 诊断字段 |
| 无跨 agent 兜底 | A 挂了就是挂了 | 明确的产品选择；只有同 agent 的 session 清理 + 重放 |
| 文本协议被伪造 | 文档里出现 `<od-done>` / next-step 标记，劫持 UI 或用户输入 | per-turn key；代码围栏内忽略；`fabricated_role_marker` 告警 |
| 权限过宽 | 默认 yolo 类参数 | 文档明示「执行根不是沙箱」；Codex 保留 workspace-write |
| 嵌套 agent 不可见 | Claude `Task` 子 agent 的内容能被解析，但 UI 没有独立运行树 | 已知开放问题（`docs/agent-adapters.md` §12） |
| usage/成本不全 | 部分 CLI 不报 | 不编造；有多少记多少 |
| Windows 语义差异 | argv 长度、`.cmd` shim 转义、PATH | 双守卫 + `windowsVerbatimArguments` |
| 容器内 agent | 需求存在，未实现 | 规划中的 remote/SSH 模式 |

---

## 15. 代码索引

| 主题 | 位置 |
|---|---|
| 装配契约 | `apps/daemon/src/runtimes/types.ts` |
| 单个 CLI 定义 | `apps/daemon/src/runtimes/defs/*.ts`（27 个 + `shared.ts`） |
| 注册表 / 本地 profile | `apps/daemon/src/runtimes/registry.ts`、`runtimes/local-profiles.ts` |
| 检测 | `runtimes/detection.ts`、`capabilities.ts`、`executables.ts`、`resolution.ts`、`launch.ts` |
| 参数拼装 / 预算 | `runtimes/invocation.ts`、`prompt-budget.ts` |
| 进程启动 / 孤儿回收 | `runtimes/agent-process.ts:276` |
| 流解析 | `runtimes/claude-stream.ts`、`json-event-stream.ts`、`qoder-stream.ts`、`plain-stream.ts`、`copilot-stream.ts` |
| JSON-RPC 传输 | `agent-protocol/{acp,pi-rpc,core}/` |
| 一轮 run | `apps/daemon/src/server.ts:11582`（`startChatRun`） |
| 创建入口 | `apps/daemon/src/routes/runs.ts:1412`（`handleRunCreate`）、`:952`、`:3500` |
| 会话/续跑 | `apps/daemon/src/agent-session-resume.ts` |
| 消息钉住 | `apps/daemon/src/runtimes/chat-run-messages.ts:762` |
| 稳定段 hash | `apps/daemon/src/prompts/stable-sections.ts` |
| prompt 组成 | `apps/daemon/src/prompts/`、`packages/contracts/src/prompts/` |
| SSE 契约 | `packages/contracts/src/sse/chat.ts` |
| 宿主协议 | `packages/contracts/src/prompts/chat-turn-host-protocol.ts`、`packages/contracts/src/api/*-marker.ts` |
| question-form 解析 | `apps/web/src/artifacts/question-form.ts` |
| 事件 → 块 | `apps/web/src/runtime/chat/build-turn-blocks.ts` |
| SSE 客户端 / 重连 | `apps/web/src/providers/daemon.ts` |
| BYOK 媒体循环 | `apps/daemon/src/routes/chat.ts`（`MAX_BYOK_TOOL_LOOPS`）、`apps/daemon/src/byok-tools.ts` |
| OD Next 策略包 | `plugins/_official/scenarios/od-next-strategy/` |
| 架构与接入文档 | `docs/architecture.md`、`docs/agent-adapters.md`、`docs/prompt-composition.md`、`docs/skills-protocol.md` |

---

## 附录 A：术语

| 术语 | 含义 |
|---|---|
| run / physical run | 一次 CLI 子进程调用；有 `runId`、状态、事件日志 |
| logical turn | 用户看到的一轮回答；可能由多个 run 组成（OD Next 的 request → production） |
| 稳定段 | 跨轮逐字节不变的 prompt 前缀，受 hash 控制是否重发 |
| 每轮段 | 带 nonce 的 prompt 尾段，每轮必发 |
| 执行根 | 项目 cwd；不是安全边界 |
| text-artifact | 模型输出 `<artifact>` 块、host 物化成文件的无工具执行档 |
| 宿主协议 | 用模型正文里的标记表达的 UI 契约（question-form / done / next-steps / artifact-focus / title） |
