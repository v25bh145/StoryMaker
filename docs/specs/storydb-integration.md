# storyDB 整合：故事窗口 + agent 双入口

> 状态：待实现 · 2026-11-24（v2，按十项裁决与三路校核修订）
> 源自：调研 [`docs/research/storydb-integration.md`](../research/storydb-integration.md)（v2）＋ 六轮逐题确认 ＋ 十项裁决 ＋ 三路独立校核（[`storydb-integration-review.md`](../research/storydb-integration-review.md)）
> 新增约定：插件 `story`；storyDB 仓新增服务层 `src/storydb/serve/`（**契约扩张，需同步 ADR 与 `docs/11` 修订**）；ADR-0016；`resources/python` 运行时；本仓首次入站监听
> 不改的约定：九个公共函数签名不变；`CONTEXT.md` 的六条不变量；agent 侧仍由 dsh 跑 agent 循环（ADR-0014）
> 取代关系：旧「故事窗口」部分由 [`story-graph-and-detail.md`](story-graph-and-detail.md) 取代；serve v2 见 ADR-0017，任务窗口见 ADR-0018。

## Problem Statement

StoryMaker 现在能编辑书稿、能对话，但书稿的**中间层没有落点**：人物是谁、谁和谁什么关系、每一拍在讲什么、情节线怎么走、伏笔埋了又收没收、草稿拆成了几集几场——这些要么在作者脑子里，要么散在对话记录里。

storyDB 正好能把这些做出来：一本书 → 可查询、可编排、可复用的结构化库。但它是一个**纯 Python 库**，对桌面应用有四个硬缺口：

1. **没有界面**。要看一本已构建好的库，得自己开 SQLite 客户端敲 SQL；库内有 `audit.py`/`corpus.py` 这类模块 CLI，但没有给人用的界面。
2. **没有进度、没有取消，并且明确把这件事判给上层**：`docs/11:427`「v1 同步执行，不做 progress/cancel；长任务由上层处理超时」，`docs/11:1428` 至今把它列为未决。全仓 `async`/`await` 为 0，九个函数都是阻塞 `def`。
3. **同步工具会堵死事件循环**。现有 MCP 面（`mcp/server.py:65-249`）的同步工具在事件循环上内联执行（`mcp 1.30.0`，`func_metadata.py:110-113`），一个长构建能把整个服务堵死。
4. **失败语义是硬失败**。缺 `GLM_API_KEY` 时视频链路直接抛 `VLMError`（`video/pipeline.py:246`），而不是降级；文本链路缺 key 才是 `logger.warning` + 启发式（`:1296-1298`），且不进 `warnings`。

所以问题不是"怎么调 storyDB"，而是：**怎么让桌面里的一个人和一个 agent，同时用上同一本书的结构化中间层，并且看得见进度、停得下来、不互相踩。**

## Solution

新增一个内置插件 `plugins/story`，它监管一个常驻的 Python 服务 `storydb serve`，这个服务同时开两个协议面（**决策 1=A：单一守护进程**）：

- **`/api` + SSE** 给故事窗口：项目、概览、人物、关系、情节线、拍、草稿、审阅队列、作业与事件流。
- **`/mcp`** 给对话里的 agent：11 个工具，写作 `build_text` / `arrange` / `job_status` …（agent 侧呈现为 `mcp__story__build_text`）。

两条入口共用**同一张作业表、同一把库写锁、同一个事件流**——在故事窗口里点"编排"，和让 agent 调 `arrange`，落到的是同一个 job；窗口底部的任务条会同时亮起来。这是本方案的核心：不是两个功能，是一个功能的两个视图。

作业一律跑在**可杀的子进程**里：进度由服务层在 pass 边界经模块级 sink 发出去（不改九个公共函数的签名），取消是真 `SIGKILL`，库文件因为 storyDB 本身的原子落库（临时库 + 完整性检查 + `os.replace`）不会留半成品。

运行时**随应用内置**（决策 2=C、3=B、6=A）：`resources/python/`（python-build-standalone + 预装依赖 + ffmpeg），开发态用 `STORYMAKER_STORY_PYTHON` 指回本机 venv。实测 **407MB**（python 3.13.3 + `[serve,video]` 依赖 + ffmpeg 9.0）；ffprobe 不在 imageio-ffmpeg 里，缺省时视频探测走 OpenCV。

服务层放在 storyDB 仓的 `src/storydb/serve/`（决策 4=A），但这是一次**契约扩张**：`docs/11` 说库不做 CLI、不做 progress/cancel、长任务由上层处理超时；现在把"上层"做进了库里。所以 storyDB 仓要同步新增 ADR，并修订 `docs/11` 的模块树、`不做 CLI`、`progress/cancel 未决` 三处表述。

## User Stories

### 看见（浏览）

1. 作为作者，我想在一个窗口里看到这本书的**概览**：多少实体、多少人物、多少拍、多少集、多少条没收的伏笔，让我一眼知道这库健不健康。
2. 作为作者，我想按类型看**人物/地点/势力**列表，点开一个人能看到他的档案、别名、和谁有什么关系、在第几拍出场。
3. 作为作者，我想看**关系图**的边：谁和谁、什么关系、从第几拍到第几拍、读者知不知道。
4. 作为作者，我想看**情节线**：一条线串了哪些拍，有没有断。
5. 作为作者，我想按顺序翻**拍**：这一拍的标题、功能、价值转变、情绪、张力、地点、视角、登场人数。
6. 作为作者，我想看**草稿树**：哪几集、每集几场、每场由哪些拍组成。
7. 作为作者，我想看到**审阅队列**，并且知道每一类问题能不能在这里改：能改的行内编辑，不能改的给我定位。
8. 作为作者，我想打开一本旧库时，如果它的 schema 版本比当前低，看到一条提示而不是一堆空白。

### 发起（做事）

9. 作为作者，我想选一本书稿（`.md`/`.txt`），点"构建"，看着进度从分段、抽取、归并、判定一路走到写入库。
10. 作为作者，我想中途取消，而且取消之后库文件仍然是上一次的完整状态，不是半成品。
11. 作为作者，我想对着库提一句编排要求（"拆成 12 集，每集留一个钩子"），拿到草稿和一份丢弃拍的清单。
12. 作为作者，我想把某一版草稿渲染成 markdown 稿件，渲染完直接在 Markdown 窗口里打开第一集看。
13. 作为作者，我想把一段视频喂进去，得到场与镜；如果缺 GLM 密钥，**在作业开始前**就被告知去设置里填，而不是跑了十分钟才炸。
14. 作为作者，我想在审阅队列里改一条关系端点/伏笔状态/实体类型并保存，然后让系统**整次重建**（缓存命中的部分不重算），再看这一行消失。

### 对话（agent）

15. 作为使用者，我想在对话里说"把这本库改成 12 集"，agent 能直接调到同一个服务、起同一个作业，而不是另起一套。
16. 作为使用者，我想在 agent 起作业后，故事窗口的任务条上看到同一个 job 在跑——而不是两个地方各说各话。
17. 作为使用者，我想在故事服务没起来时，对话仍然能正常开，只是这轮没有 storyDB 工具（不能让 `session/new` 整个失败）。

### 设置与运维

18. 作为使用者，我想在一个设置面板里填 DeepSeek 与 GLM 的密钥，不需要去改 `~/.config/storydb/config.json` 或 dotfiles。
19. 作为使用者，我想知道当前用的是哪个 Python 运行时、什么版本、ffmpeg/ffprobe 有没有、两个密钥配没配。
20. 作为开发者，我想在不填密钥的情况下也能跑 e2e：假作业 + 仓库外的示例库副本。

## Implementation Decisions

### 所有权边界

- **storyDB 仓**新增 `src/storydb/serve/`：`__main__.py`（参数解析）、`daemon.py`（app 装配、lifespan、生命周期）、`jobs.py`（作业表、写锁、取消）、`worker.py`（子进程入口、stdout 协议）、`observe.py`（进度 sink）、`read.py`（只读查询）、`http.py`（路由）、`sse.py`（事件流）、`mcp_app.py`（MCP 工具）。九个公共函数**签名不变**，服务层只调用它们。
- **storyDB 仓还要改文档**：新增 ADR（`serve` 的定位 = 协议适配层，不是领域逻辑）；修订 `docs/11` 三处——模块树加 `serve/`（现树见 `:1219-1232`）、`不做 CLI`（`:23,426`）、progress/cancel 未决（`:1428`）；`pyproject.toml` 加 `[serve]` extra（mcp/starlette/uvicorn）。
- **本仓**新增 `plugins/story/`：`manifest.json`、`main.js`（装配）、`lib/{python,service,events,api,settings,projects}.js`、`ui/`（三栏界面）、`dist/`；新增 `docs/adr/0016-storydb-service-and-dual-entry.md`。
- **agent 插件只改一处**：`plugins/agent/main.js:443`（新会话）的 `mcpServers: []` 换成 `storyMcpServers()`。`:425-430`（`session/resume`）**暂不注入**——dsh 是否接受 resume 携带 MCP 未经 PoC（调研 §10-Q7），`failOnStartupError` 会把不确定变成会话失败。`:489-492`（探模型）保持 `[]`，且它建完就 `session/close`（`:494-498`），注入无收益。
- 注入按 CLI 分支，不做硬编码：`plugins/agent/lib/acp-client.js` 增加 `externalMcpInjection` 能力位（ADR-0014 的 per-CLI 能力思路），只有 dsh 这类支持 `session/new.mcpServers` 的 CLI 才拼这个字段。
- shell 不改。跨插件开窗的约定（决策 7=A）：`windows.open` 允许跨插件，`windows.close`/`focus` 只操作自家窗口——写进 ADR-0016，引擎不改。

### 服务层（`storydb serve`）

- 启动：`python -m storydb.serve --port 0 --state-dir <dir>`；端口由内核分配，成功后写 `<state-dir>/serve.json`（`0600`）：`{pid, port, token, version, schema, startedAt}`。
- 单实例：`<state-dir>/serve.lock` 存 `{pid, port}`；后启动的进程先探 `GET /api/health`，健康就复用并退出，否则接管。
- 鉴权：启动时生成 32 字节随机 token；`/api/*` 与 `/mcp` 都要求 `Authorization: Bearer <token>`。实现是**纯 ASGI 中间件**（约 15 行，`hmac.compare_digest`）罩住整个 app，失败回 **403**——不用 `FastMCP(token_verifier=…)`：它强制 `issuer_url`（等于编一个假 OAuth AS）、401 的 `resource_metadata` 指向 404 的 PRM、只管 `/mcp`（`fastmcp/server.py:999,1031`）。403 而非 401，是为了避免 TypeScript 客户端触发 OAuth 发现流程。
- `GET /api/health`：`{ok, storydb, schema, python, ffmpeg, ffprobe, keys:{deepseek,glm}, apiVersion, serviceVersion, schemaVersion, features}`；health 也要求鉴权（只暴露最少信息，避免被本机其他程序枚举）。v2 的 `features` 至少含 `schema/rows/records/graph/search/probe/deletePlan/jobLogs/stats`，插件缺项时提示升级 storyDB。
- **MCP 与 `/api` 同端口**：`Mount("/", app=mcp.streamable_http_app())` 放在 `/api` 之后，父 lifespan 里 `async with mcp.session_manager.run()`（Starlette **不**进 Mount 子 app 的 lifespan，不做就是全 500 且日志无线索）；建议 `stateless_http=True`。不要用默认内路径：实测会 `/mcp` 307 + `/mcp/` 404。
- 只读查询的连接：按 `(realpath, st_ino)` 缓存 `open_db(path, readonly=True)`，`os.replace` 后 inode 变了自然换连接；作业结束/换库时 bump epoch 并关掉旧连接。**禁止 WAL**（残留 `-wal` 会套到新库上）；并发靠 `busy_timeout=5000`（`db/database.py:23-32`）。
- 写作业结束路径统一：先刷事件、再标终态、再落 `jobs/<id>.jsonl` 末尾。
- 退出：`POST /api/shutdown` → 停接新作业 → 取消运行中作业（SIGTERM→SIGKILL）→ 关连接 → 退出。另外守护进程 daemon 线程阻塞读 `sys.stdin.buffer.readline()`，读到 `b""` 就 `os._exit(0)`（macOS 没有 `PR_SET_PDEATHSIG`，靠父进程 stdin 消失兜底）。

### 作业模型

- 状态：`queued → running → succeeded|failed|cancelled`；`cancelRequested` 是标志位，不是状态。
- 写锁按 `dbPath` 的 realpath；同一库同时最多一个写作业（build/arrange/render/review-save 都算写）。冲突立即失败 `E_JOB_BUSY`（附正在跑的 jobId），不排队——排队会让 agent 卡在一个它没请求的等待上。
- 每个作业一个 `spawn` 子进程；worker 用 **stdout 写 JSONL**（`logging` 已全走 stderr：`logging_config.py:44`、`pipeline_v2.py:48`；ffmpeg 均 `capture_output=True`；api/video/mcp/llm 无 `print()`）。加固三行：worker 启动 `_P = os.fdopen(os.dup(1), "w")`，再 `os.dup2(2, 1)`——杂散 `print` 进 stderr，协议走原 fd1。
- 进度来源：`observe.set_sink(fn)` 的模块级 `_SINK`，由 pipeline 在 pass 边界调用；**不用 contextvar**——`ThreadPoolExecutor` 的池线程读不到调用方 context（实测 `submit(fn)` → `<DEFAULT>`；`extract/pipeline_v2.py:265,267`、`extract/pipeline.py:249`、`video/pipeline.py:272`）。worker 是单作业进程，不存在 sink 串台。
- 事件：`{jobId, seq, ts, type, ...}`，`type ∈ phase|call|log|warning|result|error|cancelled`；SSE 的 `id` 用 `seq`，`Last-Event-ID` 只在 main↔daemon 这段用。
- 取消：置 `cancelRequested` → worker 在下一个 pass 边界与每次 LLM 调用前抛 `Cancelled` → 1.5s 未退 `SIGTERM` → 再 1.5s `SIGKILL`。终态事件先写再杀。
- 残留清理：worker 启动时清 `work_dir/calls/**` 下的残片与项目目录的 `.*.tmp`（`persist.py:46,79` 的 `finally`(`:92`) 在 SIGKILL 下不跑，实测每次中断留 1 个）；`_atomic_write` 补 `fsync`。
- 崩溃恢复：守护进程启动时把残留的 `running` 一律标 `failed(interrupted)`，事件日志残缺的作业从 `jobs/<id>.jsonl` 回放末尾。
- 任务列表：`GET /api/jobs?offset&limit&q&state` 返回 `{ok, jobs, total}`；`q` 匹配 id/kind/dbPath/error，`state` 过滤，`limit` 默认 50、上限 200；每项带 `provider`。
- 任务详情：`GET /api/jobs/{id}` 带 `provider:"story"`、`logAvailable`；`GET /api/jobs/{id}/logs?tail=200` 返回 `{text,truncated,bytes,lines}`，`tail` 夹到 1..2000，最多读 1MB，UTF-8 `errors="replace"`，日志缺失 404。

### MCP 面

- 工具 11 个，全部 `async def`，内部只做「校验参数 → 建作业／读作业 → 立即返回」，**绝不在工具里等作业跑完**：`build_text`、`build_video`、`video_add_episode`、`arrange`、`render`、`template`、`job_status`、`job_cancel`、`jobs`、`overview`、`review_queue`。
- 命名：server 名 `story`，裸名不带前缀。dsh 侧呈现为 `mcp__story__build_text`（`dsh-mcp-client/lib/index.js:96` 的 `publicToolName`，64 字符上限在 `:68`）。**不要** `story_build_text`，那会变成 `mcp__story__story_build_text`。
- `wait_seconds` 默认 `0`；`>0` 时用 `await asyncio.sleep` 轮询，超时仍返回 `jobId`；**上限 45s**——dsh 的工具调用硬上限是 60s（`DEFAULT_TOOL_CALL_TIMEOUT_MS = 6e4`，`dsh-mcp-client/lib/index.js:766`；ACP 不传该字段，`acp-index.js:247-253`）。
- 返回裁剪：`counts`、`draft_ids`、`warnings` 前 5 条、`usage`、`elapsed_sec`；不带 `prompt_versions`、逐集明细、`artifacts`。
- 服务启动失败或未就绪时，`/mcp` 不成为 `session/new` 的失败原因：`failOnStartupError: true`（`acp-index.js:235,252`）会把"服务没起来"放大成"新会话建不起来"。插件侧先探 health，不健康就传 `[]` 并给一条可见提示。

### 插件 `story`（主进程）

- manifest：`id: "story"`；窗口类型 `story`（`1200×820`，min `900×560`，`singleton`，`launchable`）与 `story-settings`（`560×680`，min `480×520`，`singleton`，不 `launchable`）；命令 `story.open`（`⌘⇧S`）、`story.newProject`、`story.settings`；菜单挂「窗口 → 故事」。
- 模块职责：
  - `lib/python.js` 解析运行时：`STORYMAKER_STORY_PYTHON` → 内置 `resources/python/bin/python3` → 抛 `E_STORY_PYTHON_NOT_FOUND`（附"运行 pnpm run prepare:python"）。内置根按序试 `STORYMAKER_STORY_RESOURCES`、`process.resourcesPath`（打包）、`<plugins/story>/../../resources`（开发态仓库根）——后者让 `pnpm start` 直接吃仓库里刚生成的运行时（注意不能用 `app.getAppPath()`：`electron apps/shell` 的 appPath 是 `apps/shell`）。`STORYMAKER_STORY_NO_BUNDLED=1` 可显式拒绝内置运行时（排查与测试用）。
  - `lib/service.js` 负责 spawn/健康轮询/重启（最多 3 次，间隔 1s/3s/9s）/优雅退出；所有异步入口包 try/catch，**不允许未捕获 rejection**（插件主模块崩溃 = 应用崩溃，`plugins.ts:139-143`）；退出挂 `ctx.onDispose`（`plugins.ts:450-452`），预算 ~1.2s（宿主 dispose 返回即 `app.exit(0)`，窗口 flush 只给 1.5s：`index.ts:536-544,549-566`、`types.ts:9`）。
  - `lib/events.js` 用 `node:http` 读 SSE，**聚合成进度快照**后 `ctx.bus.emit`——不逐条转发：总线每目标就绪队列只有 1000、TTL 10s、不持久化（`types.ts:5-8`、`adr/0006:16`），一次 build 的 `call` 事件是四位数，窗口晚开几秒就丢且无重放。窗口就绪后主动拉一次全量快照。
  - `lib/api.js` 统一 `fetch`，带 token，超时分类（连不上 → `E_STORY_SERVE_DOWN`，5xx → 原样透出 `error.code`）；冷启动路径自带 `{timeoutMs: 15000}`（总线默认 5s，`types.ts:8`）。
  - `lib/settings.js` 读写 `ctx.storage`：`{deepseekKey, glmKey, pythonPath?, port?, maxWorkers?}`；密钥只在启动/重启守护进程时以 env 注入，日志只输出 `已配置/未配置`；不落进任何 `console.log` 与作业事件。
- 懒启动：`activate` 只注册，不 spawn；第一次开故事窗口、或第一次需要 MCP 的 agent 会话时才起。
- 总线话题见调研 §4.4；UI 侧集中在 `ui/api.ts` 的 `sdk.request('plugin:story', …)`（与 `plugins/agent/ui/api.ts:3-8` 一致）。选文件走 `dialog.openFile`，**必须自带 `{timeoutMs: 5*60_000}`**（壳只转发不传超时，`shell.ts:481-492`、`types.ts:14`），且它无 `filters`、多选（`index.ts:383-388`），`.db` 过滤在 UI 侧做。

### 故事窗口

- 一个窗口三栏 + 底部任务条：左项目（+打开书稿/打开库），中 `概览/人物/情节/拍/草稿/审阅/任务` 标签页，右详情。
- 列表键集分页（游标 `ordinal`/`id`），一次 100 行；不做 offset。
- 概览直接读 `v_overview`（14 列），审阅读 `v_review_queue`（7 列）；列名按 schema v23，v20 库实测 8 个视图全同列（调研附录 B-7）。
- `user_version < 23` 时顶部一条提示："这本库是 v20，可升级"；动作 = `POST /api/projects/{id}/migrate`，**不自动迁**。
- 任务条常驻，显示当前 job：kind、phase、`done/total`、调用数、耗时、取消按钮；多个作业时折叠成"N 个作业"。
- 打开渲染产物：`ctx.windows.open('markdown', { state: { filePath } })`；要复用同一个标签就自己带 `dedupeKey: 'md:' + realpath`（`CONTEXT.md:102`），否则每次新开。

### 审阅编辑

- `v_review_queue` 是 `UNION ALL` 只读视图（`schema.sql:926-950`），`target_table` 只可能是 `T1_2_entity`、`T2_1_beat`、`T2_4_foreshadow`、`T1_7_relation`——`T1_5_location_profile` **不在来源里**，地点缺描述不会入队。
- 首期只开三个真实存在、并且占满队列的类型（决策 10=A）：

| issue 类 | 可编辑动作 | 落表 |
| --- | --- | --- |
| `open_relation` | 指定关系端点或删除该行 | `T1_7_relation` |
| `unpaid_foreshadow` | 标为已回收 / 改重要度 | `T2_4_foreshadow`（触发器维护终态） |
| `suspicious_kind` | 改实体 `kind` | `T1_2_entity` |
| 其余（missing_field、placeholder、unmapped_scenes…） | 只读 + 定位跳转 | — |

- 写入走单事务；写前校验 `target_table` 在白名单内、列在白名单内、行存在；否则 `E_INVALID`。触发器负责上卷，服务层不手写派生列。
- 编辑后的重跑只有一条路：「整次重建」；UI 文案写明"未变的段落会命中缓存，不会全额重算"（`runner.py:120-130`）。**不提供增量重算**——storyDB 没有这个接口，`build_story` 也不能拆两段公共调用（`docs/11:760-776`）。

### 运行时与打包

- `resources/python/`：`bin/python3`、`lib/python3.13/site-packages/{storydb,jsonschema,mcp,starlette,uvicorn,opencv,…}`、`bin/ffmpeg`、`RELEASE.json`。实测 407MB（python 65 + 依赖 ~290 + ffmpeg 52，账见调研 §7.3）。
- ffmpeg 与 ffprobe 的角色不同：`video/dialogue.py:20-23` 的 ffmpeg 是**必需**；`video/probe.py:13-16` 的 ffprobe 是**可选**、缺失时 OpenCV 兜底。ffmpeg 直接从 `[video]` extra 的 imageio-ffmpeg wheel 里拷（`bin/ffmpeg`，9.0 / 52MB），不再单独下载；ffprobe 用 `--ffprobe <path>` 才拷，否则 `RELEASE.json` 里记 `missing`。
- `scripts/prepare-python.mjs`：下载 python-build-standalone（`PINNED.python.sha256` 取自官方 `.sha256` sidecar）→ 解包（install_only 的 `python/` 一层会被摊平；拷贝时 **dereference**，否则 `bin/python3` 是悬空绝对链接）→ 装依赖（storyDB 从本地 checkout 构建 wheel，**不用 `-e`**；带 `[serve,video]` extra）→ 从 imageio-ffmpeg 拷 ffmpeg → 自检（`import storydb, mcp`、`ffmpeg -version`、`python -m storydb.serve --selftest`，**在 staging 删除之后跑**，否则悬空链接也能通过）→ 写 `RELEASE.json`。默认 dry-run，`--download` 才动手。
- `scripts/verify-python.mjs`：只读校验 `RELEASE.json` 与自检；`pnpm run verify` 带上它。
- 打包本体（electron-builder）现在**不存在**，`SPEC.md:763` 只把它排进 M6。本 spec 把它拉进 M6 并作为交付物。
- 签名（决策 8=B）：`resources/python/bin/python3`、`bin/ffmpeg`、`bin/ffprobe`、`site-packages` 里的 dylib 逐个 `codesign`（`--deep` 不可靠），包整体 notarize。这与 `SPEC.md:26`、`README.md:87`、`adr/0005:23` 的「v1 不签名」冲突，三处要一起改，并在 ADR-0016 记录这次范围变更。证书与 notarytool 凭据是否具备仍待确认（§Further Notes）。
- M1–M5 全部用 `STORYMAKER_STORY_PYTHON` 跑，不依赖打包产物。

### 错误码

| 码 | 场景 | 归属 |
| --- | --- | --- |
| `E_STORY_PYTHON_NOT_FOUND` | 找不到运行时 / 自检失败 | 插件 |
| `E_STORY_SERVE_START` | spawn 后 8s 内 health 不通过 | 插件 |
| `E_STORY_SERVE_DOWN` | 请求时连不上（已 crash） | 插件 |
| `E_JOB_BUSY` | 同库已有写作业 | 服务层 |
| `E_CANCELLED` | 作业被取消 | 服务层 |
| `E_SCHEMA_OLD` | `user_version < 23` 且调了需要新列的接口 | 服务层 |
| `E_VLM_KEY` | 缺 `GLM_API_KEY`，视频作业在建作业前被拒 | 服务层 preflight |
| `E_LLM_REQUEST` | 密钥缺失/请求失败（透传 storyDB 的 `LLMRequestError` + `details`） | storyDB |
| `E_INVALID` | 参数/白名单校验失败 | 服务层 |

### 测试缝

- `STORYMAKER_TEST_STORY_PYTHON`：指到测试用解释器（CI 里可用系统 python + 已装依赖）。
- `STORYMAKER_TEST_STORY_FAKE=1`：服务层跑假 worker（不调模型，按脚本先发 `phase` 再发 `call` 再成功/失败/超时），e2e 因此不依赖密钥与网络。**假 worker 必须同时发 phase 与 call 两类**，只发 phase 会掩盖 sink 装错。
- `STORYMAKER_TEST_STORY_DB=<path>`：故事窗口打开时直接载入这个库。默认用 `../storyDB/example/ai短剧-示例/*.db`（v23，实测 entities=52）的临时副本；版本提示条另用 v20 库（如 `../storyDB/tests/fixtures/秒速五厘米_v20.db`）。示例库不在本仓，测试前由脚本复制。
- 审阅编辑的 e2e 用临时副本库，绝不写仓库外的示例库原件。

### 测试决策

- 单测（vitest）：
  - `lib/events.js` 的 SSE 解析与**聚合**（分帧、跨 chunk、`Last-Event-ID` 续、坏帧丢弃、快照去重）；
  - `lib/python.js` 的解析优先级（env → resources → 错误）；
  - 作业状态机（并发取消、终态不可逆、`E_JOB_BUSY` 判定）；
  - 注入门控（health 不健康 → `mcpServers: []`；健康 → 数组含 Authorization 且 `headers` 是 `{name,value}` 数组）；
  - 返回裁剪（不得出现 `prompt_versions`/`artifacts`）；
  - 密钥脱敏（日志里不出现明文）。
- 单测（pytest，storyDB 仓）：
  - 作业表 + 写锁 + 取消 + 事件序；
  - `observe.set_sink` 在**线程池路径**上也收得到（用 `ThreadPoolExecutor` 显式复现，防止退回 contextvar 方案）；
  - `Mount` 挂载冒烟：`/api/health` 200、`/mcp` 不走 307、`tools/list` 往返成功（不跑 `session_manager.run()` 时必须红）。
- e2e（Playwright，`e2e/specs/story.spec.ts`）：
  1. 打开示例库 → 概览出现数字（entities=52 级别）；切到人物 → 列表出现行；点一行 → 右栏出详情。
  2. v20 库 → 出现版本提示条。
  3. 假作业 → 任务条出现 progress；`phase` 与 `call` 都被观察到；取消 → 状态变 cancelled。
  4. 审阅队列改一条 `open_relation` → 保存 → 重新载入后该行消失（临时副本库）。
  5. 服务未起（`STORYMAKER_TEST_STORY_FAKE=down`）→ 打开 agent 对话仍能 `session/new`（一次发送成功）。
  6. 作业结束后立刻刷新概览 → 数字是新的（回归 `os.replace` 后旧连接读旧 inode 的幽灵 bug）。

## Out of Scope

- **增量重算**（按实体/按拍重跑）——storyDB 没有这个接口。
- 在库里直接编辑拍序列、伏笔状态、关系强度等会破坏触发器上卷的整块编辑。
- 情节线编辑器、世界规则编辑器、主题编辑器。
- 模板（`abstract_template`/`instantiate_template`）的界面——服务与 MCP 里保留能力，UI 首期不做。
- 多用户 / 远程服务 / 库文件同步、云备份。
- Windows / Linux 的运行时打包（先做 macOS arm64；解析层留了 env 覆盖，别的平台后续加）。
- 自动迁移旧库（只提供按钮）。
- 模型选择界面（用 storyDB 的 profile/tier 配置，不在 UI 里改）。
- `session/resume` 的 MCP 注入（待 Q7 的 PoC 结论，先只做 `session/new`）。

## Further Notes

- **为什么作业必须在子进程**：storyDB 是同步阻塞调用、没有取消钩子（`docs/11:427`）；FastMCP 的同步工具在事件循环上内联执行（`func_metadata.py:110-113`），一个长构建会把 `/mcp` 和 `/api` 一起堵死；视频链路的 `_load_dotenv()` 还会改 `os.environ`（`video/pipeline.py:68,1304-1324`），长驻进程里是污染源；线程杀不掉，子进程可以 `SIGKILL`。
- **为什么服务层放 storyDB 仓**（决策 4=A）：服务层要碰 `persist`/`journal`/`schema` 的内部语义（写锁、事件边界、只读查询），放本仓等于把这层语义复制一份并随上游漂移。代价是必须同时改 `docs/11` 与新增 ADR——这是明写的契约扩张，不是"顺便加个模块"。
- **为什么不用 contextvars 传进度**：`ThreadPoolExecutor` 不复制调用方 context，实测池线程读到默认值；症状是单线程判定阶段有进度、并发抽取阶段没有，最难查。
- **与 ADR-0005 的关系**：插件仍然"安装即信任"，但它监管一个外部进程，崩溃隔离由进程边界提供——比纯 JS 插件多一层，写进 ADR-0016。
- **与 ADR-0009 的关系**：`story` 会是第 5 个内置插件、带 500MB 运行时与三栏 UI，明显超出"只做两个、周末规模"的表述；ADR-0016 要明写这条范围变更。
- **仍待拍的三个未知**：storyDB 的定版方式（当前 `18686bd` + 未提交改动，`RELEASE.json` 不可复现）；Apple 证书与 notarytool 凭据（没有会直接卡住 M6）；agent 会话 `cwd` 与项目目录的边界（`main.js:443` 的 `cwd` 是对话选的工作区文件夹，故事项目是否必须在其中）。
- **体积**：实测 407MB（python 65 + 依赖约 290 + ffmpeg 52；`resources/python` 里 imageio-ffmpeg 自带的那份 ffmpeg 与 `bin/ffmpeg` 是两份，省 52MB 可改成硬链接）。决策 3 选了全内置，这是直接代价。
