# storyDB → StoryMaker 整合调研

| 项 | 值 |
| --- | --- |
| 日期 | 2026-11-24（v2，按独立校核修订） |
| 范围 | 把 `../storyDB`（Python 库，v0.3.0）的能力整合进本仓库 StoryMaker（Electron + React + TS） |
| 状态 | 调研完成；十项决策已定（§2）；本稿的事实层已按 [storydb-integration-review.md](storydb-integration-review.md) 修正 |
| 引用约定 | 本仓库路径相对仓库根；storyDB 路径写作 `../storyDB/...`。所有结论指到源码 `file:line`。storyDB 工作区 HEAD `18686bd` + 未提交改动，行号按工作区核对 |
| 方法 | 读两份源码 + 三路只读校核 + 实跑 PoC。PoC 脚本都在 `/tmp`，两仓既有文件零改动 |

> **v2 修订说明**：v1 有 27 处事实/断言错误（清单见 review 文件 §2）、7 项机制被 PoC 证伪或需加固（§3），其中三处会直接影响设计。最重的一条是 v1 把 `docs/11:427` 读反了——原文是「长任务由**上层**处理超时」，v1 却用它论证「作业语义该由库提供」。这条推翻了第 4 问的前提，已重裁（§2 决策 4、§3.6）。

---

## 0. 一页结论

1. **形态是「双入口、一套任务、一个守护进程」**（决策 1=C）。新增内置插件 `story`，监管一个常驻 Python 守护进程；故事窗口走 HTTP/SSE，agent 走同一个进程的 `/mcp`。两条入口看到同一张作业表、同一个库文件。
2. **服务层放进 storyDB 的 `src/storydb/serve/`，但这明确是一次契约扩张**（决策 4=A，重裁）。`docs/11:427` 原文把超时判给上层、`:11` 自称纯 Python 库、`:23` 把 CLI 列进「不做」、`:1428` 至今把 progress/cancel 列为未决。所以要同时新增 storyDB 侧 ADR、修订 `docs/11`，把「serve 是协议适配层、不是领域逻辑」写进契约。
3. **长任务一律作业化**：`POST /api/jobs` 立刻返回 `job_id`，进度走 SSE；取消 = 停子进程。MCP 侧写工具默认返回 `job_id`，另带可选 `wait_seconds`（默认 0、上限 45s——因为 dsh 的工具调用硬上限是 60s）。
4. **运行时随应用内置、约 500MB**（决策 2=C、6=A）：python-build-standalone + 文本链（57MB）+ 视频链（250MB）+ ffmpeg/ffprobe。StoryMaker 目前**没有打包管线**，且 v1 把打包排在 M6。
5. **M6 要交签名与 notarize 的包**（决策 8=B）。这与 SPEC §1.2、README「不做的事」里「v1 不签名」直接冲突，三处文档要一起改。
6. **进度事件靠模块级 sink**（决策 2=A）：`contextvars` 不跨 `ThreadPoolExecutor`，实测池线程读到默认值；改用 `observe.set_sink()`，worker 单作业不会串。总线只传聚合快照，不传逐条事件。
7. **M0–M2 不需要任何密钥**：7 个示例库在 `../storyDB/example/`，其中 `ai短剧-示例/...1.db` 是 schema v23，可直接做「浏览 + 任务面板」。

> 剩下三个真正未知：dsh 在 `session/resume` 时能否接受 `mcpServers`（未验证）、dsh 工具 60s 硬上限下 `wait_seconds` 的手感（要实测）、storyDB 定版方式（当前是脏树）。

---

## 1. 两个系统的形状

### 1.1 storyDB：九个函数、一条流水线、没有「作业」概念

公共函数都在 `../storyDB/src/storydb/api.py`，全是阻塞的 `def`：无 `async`、无回调、无取消参数（全仓 `async def`/`await` 为 0）。

| 函数 | 位置 | 关键入参 | 返回 |
| --- | --- | --- | --- |
| `build_text_story` | `api.py:118` | `source, db_path, *, llm, prompts, options: BuildOptions` | `BuildResult`（counts/draft_ids/warnings/usage/elapsed_sec/cache_hits） |
| `build_text_prototype` | `api.py:129` | 同上 | `BuildResult` |
| `build_prototype` / `build_story` | `api.py:140` / `:153` | 同名旧接口，**每次调用抛 DeprecationWarning** | `BuildResult` |
| `arrange` | `api.py:166` | `db_path, prompt, *, options: ArrangeOptions` | `ArrangeResult` |
| `render` | `api.py:183` | `db_path, draft_ids, prompt, out_dir` | `RenderResult` |
| `abstract_template` | `api.py:204` | `db_path, out_db` | `TemplateResult` |
| `instantiate_template` | `api.py:221` | `template_db, out_db, prompt` | `InstantiateResult` |
| `build_video_story` | `api.py:45` | `source, db_path=None, *, vlm` | `VideoBuildResult` |
| `build_video_prototype` | `api.py:94` | 同上 | `VideoBuildResult` |
| `video_add_episode` | `api.py:69` | `source, db_path, draft_id` | `MergeResult` |

`__all__` 是 11 项（9 现行 + 2 废弃别名，`api.py:369-379`）；包级 `__init__.py:7-17` 只导出 9 个，且**不含** `build_text_story`——`storydb.build_text_story` 会 AttributeError，必须走 `storydb.api`（附录 B-3）。

**四条必须记住的边界**（v1 在这里错了三条）：

- **没有进度、没有取消，且明确判给上层**：`docs/11:427`「v1 同步执行，不做 progress/cancel；**长任务由上层处理超时**」；`docs/11:1428` 仍把它列为未决。这不是「库该提供作业语义」的依据，而是反过来的。
- **查询不是公共 API，但读路径不止一个**：`docs/11:49`「不把查询做成公共工具」。实际直接 `sqlite3.connect` 的有 `audit.py:25`、`merge/service.py:250,251,294,468`、`db/persist.py:610`；`needs_migration` 走 `_connect(readonly=True)`（`migrate.py:283-292`）。`open_db(path, readonly=True)`（`db/database.py:54-175`）是主读取器，不是唯一。
- **没有 console script，但有模块 CLI**：`pyproject.toml` 无 `[project.scripts]`；`audit.py:5,170-189`（argparse，stdout 报告）、`corpus.py:13,267-343`、`mcp/server.py:250-265` 都能 `python -m` 跑。
- **`mcp/server.py` 的 9 个工具 ≠ 九个函数**（`mcp/server.py:65-249`）：里面含**废弃**的 `build_prototype`/`build_story`，**缺** `build_text_story`/`build_text_prototype`。做 MCP 面时不要照抄这个集合。

**规模决定它必然是长任务。** 一次 `build_text_story` 的 LLM 调用量（v2 补了 v1 漏掉的三项）：

```
extract.parse        = ceil(段落数)              （约 98,461 字符/段）
extract.beat_merge   = 逐章相邻分区数            （pipeline_v2.py:696）
judge.{relation_alias, plotlines, timeline, foreshadow} = 4   整书固定（:1048-1051）
judge.chapters       = 1（仅分卷时，:1590-1608）
judge.causality      = ceil(beats / 150)         （:1284-1327）
judge.facts          = ceil(beats / 120)         （:1329+）
judge.cast           = ceil(beats / 20)          （:1061-1067）
judge.scenes         = ceil(beats / 25)          （:1654-1662，**串行**）
merge.entities       = ceil(段落数 / 10) + 1     （:739-745，多一次整书合并）
```

209 拍的库光 `judge.scenes` 就是 9 次串行调用——v1 的公式少算了它，超时与分片估算都偏低。

**失败语义是「全或无」。** 构建期间不落行，最后写到 `.<name>.<uuid>.tmp`，跑 `foreign_key_check` + `integrity_check`，再 `os.replace`（`db/persist.py:46-92`）。中途被杀只留缓存，不留半成品库（`docs/11:752`）。代价是**每次被 SIGKILL 都会残留一个 `.tmp`**（`finally` 不跑）。

**可恢复性是逐调用记忆化，不是检查点。** `CallJournal` 按 `task + prompt hash + messages + 模型 + max_repair_attempts` 做指纹，命中直接读 `parsed.json`（`extract/journal.py:53-73`、`runner.py:120-130`）。只有 build 类带 journal；`arrange`/`render`/`template` 的 options 不继承 `PassOptions`（`types.py:130,147,162`），跑完就没缓存。

**密钥不是「只看环境变量」**（v1 写反了）：

| 链路 | 解析顺序 | 缺 key 的行为 |
| --- | --- | --- |
| 文本 LLM | 配置发现链（包内默认 → `~/.config/storydb/config.json` → `./storydb.config.json` → `STORYDB_CONFIG`）+ `DEEPSEEK_API_KEY` | `logger.warning("没有 DEEPSEEK_API_KEY，跳过文本 LLM…")` + 启发式，**不是静默，也不进 warnings**（`video/pipeline.py:1296-1298`） |
| 视频 VLM | `GLM_API_KEY` → `tmp/GLM4.6V-flash.txt`（**相对当前工作目录**）→ `~/.config/storydb/glm.key`（`video/vlm.py:46-62`） | `VLMError` **硬失败**（`pipeline.py:246`），除非 `skip_vlm`（`:244`） |

全库 `Warning` 只有两个 code：`scene_count_mismatch`（`:1238`）、`unmapped_scenes`（`:1271`）。所以「把 warnings 里的降级提示翻译成横幅」这条路不存在——文本链路的降级要自己去读日志或自己判 key。

### 1.2 StoryMaker：插件是唯一扩展单位

- **插件三件套**：`manifest.json` + `main.js`（跑 Electron 主进程、完整 Node、**崩溃即应用崩溃**，`apps/shell/src/main/plugins.ts:139-143`）+ 构建后的 UI（沙箱 iframe）。manifest 类型 `packages/manifest/src/types.ts:236-250`；窗口类型 `:176-197`；命令 `:204-210`。
- **主模块能干什么**：`ctx.bus`（request/emit/onRequest）、`ctx.windows`（list/focused/open/close/focus/setTitle/send/onCreated/onClosed）、`ctx.storage`、`ctx.log`、`ctx.onDispose`（`packages/plugin-sdk/src/index.ts:77-115`）。Node 能力是环境给的——agent 插件直接 `spawn`（`plugins/agent/lib/acp-client.js:50`）。
- **`ctx.windows.open` 可跨插件**：它转发 `main/window.create`（`plugins.ts:411-418`）。但 `list`/`focused` 只列自家（`:397-409`），`close`/`focus` **不校验归属**（决策 7=A：约定，不改引擎）。
- **`files` 不等于「能开窗」**：`files:["filePath"]` 只声明哪个 param 是文件路径（`types.ts:186-195`、`docs/CONTEXT.md:148-149`），供拖标题栏投放；能不能开窗只看 manifest 里有没有这个 windowType（`shell.ts:845-846`）。开窗**默认不复用**：`title` 取 `type.title`、`dedupeKey` 只有调用方给（`shell.ts:843-844`），markdown 窗口也没有 `singleton`。
- **UI 不能 fetch，但不是「没有网络」**：CSP 只封 `connect-src 'none'`（`apps/shell/src/main/index.ts:129,200-204`），没有 `form-action`/`navigate-to`，iframe sandbox 还带 `allow-forms`（`renderer/WindowFrame.tsx:48`）。准确说法：**UI 不能 fetch/WS/SSE**，一切 HTTP 由插件主模块代收再经总线转给窗口。
- **总线**：地址 `main | win:<id> | plugin:<id> | type:<id> | *`（`types.ts:18`）；默认请求超时 **5s**、就绪 TTL **10s**、每目标队列 **1000**（常量在 `types.ts:5-8`，`bus.ts:67-71` 读它），超时文案在 `bus.ts:155`。就绪缓冲是内存级、不持久化（`adr/0006:16`）——**没有重放，只有 TTL**。
- **会话状态上限 256KiB**（`types.ts:5`），超了 `E_STATE_TOO_LARGE`。项目列表不能塞进 sessionState。
- **`dialog.openFile` 的能力边界**：`properties:['openFile','multiSelections']`、**无 `filters`**、取消返回 `[]`（`apps/shell/src/main/index.ts:383-388`）——不能限定 `.db`、不能单选，UI 侧要自己过滤。壳侧 handler 只转发、不传 timeout（`shell.ts:481-492`），而 `types.ts:14` 要求调用方传：**复用 `dialog.openFile` 必须自带 `{timeoutMs: 5*60_000}`**，否则 5s 就断。
- **`fs.*` 只有三个**：`fs.saveImage` / `fs.trash` / `fs.reveal`（`shell.ts:501-518`），没有 read/write——读写走 `node:fs`。
- **插件装/卸 = 放目录 + 重启**（`plugins.ts:163-199`）；ADR-0005：安装即信任、无沙箱、崩溃即应用崩溃。

### 1.3 agent 侧：MCP 注入口已经存在，只是传了空数组

三处 `mcpServers` 都在 agent 插件里，但用途不同：

```js
// plugins/agent/main.js:425-430  会话恢复
await pool.client.request('session/resume', { sessionId, cwd, mcpServers: [] })
// plugins/agent/main.js:443      新会话（唯一的主路径）
const created = await pool.client.request('session/new', { cwd, mcpServers: [] })
// plugins/agent/main.js:489-492  探模型列表的临时会话
const created = await pool.client.request('session/new', { cwd, mcpServers: [] })
```

探针会话（`:494-498`）建完立刻 `session/close` 并删除，**注入无收益**；`failOnStartupError` 还会提高探针失败率，所以只在新会话 `:443` 注入（resume 路径等 PoC 验证后再定）。

`AcpClient.request` 把 params 原样序列化（`acp-client.js:105-137`），无白名单。dsh 侧（`@deepseek-ai/dsh-acp`，从 app.asar 提取）的校验：

- stdio：`{ name, command, args, env }`，**`command` 必须是绝对路径**（`acp-index.js:228`），`failOnStartupError: true`（`:235,252`）；
- http：`{ type:"http", name, url, headers }` → `streamable-http`，`headers` 必须是 `{name,value}` **数组**（`:245` 的 `entriesToRecord` 用 `for…of` + `entry.name/value`；传对象会 TypeError）；
- 其他 transport 直接报 `transport ... is not supported`（`:257`）。

两条对实现有直接后果的事实：

1. **工具名是 `mcp__<serverName>__<raw>`**（`dsh-mcp-client/lib/index.js:96` `publicToolName`，64 字符上限在 `:68`）。所以 server 名用 `story`、裸名用 `build_text`，最终是 `mcp__story__build_text`——不要 `story_` 前缀，那样会变成 `mcp__story__story_build_text`。
2. **工具调用硬上限 60s**（`DEFAULT_TOOL_CALL_TIMEOUT_MS = 6e4`，`dsh-mcp-client/lib/index.js:766`；ACP 不传该字段，`acp-index.js:247-253`）。所以 `wait_seconds` 最多 45s。

**结论：注入 MCP 是配置问题，不是改造问题。** 但 `failOnStartupError: true` 意味着服务没起来时 `session/new` 会整体失败——这决定了 §3.2 的注入门控。

---

## 2. 已定决策（十项）

| # | 问题 | 决策 | 直接后果 |
| --- | --- | --- | --- |
| 1 | 整合形态 | **C. 双入口**：窗口浏览与发起 + agent 可调 MCP，共用同一套后台任务 | 必须有一个两条入口都能连的常驻进程 |
| 2 | Python 运行时 | **C. 随应用打包内置** | python-build-standalone + 依赖 + ffmpeg 的构建校验链；`resources/python` 成为运行时契约 |
| 3 | 首期范围 | **B. 文本 + 视频全部内置** | 运行时约 500MB；ffmpeg 与 GLM 密钥进首期；视频链路的硬失败必须由服务层 preflight 抹平 |
| 4 | 适配层位置 | **A. storyDB 仓库 `src/storydb/serve/`，并修订 docs/11**（重裁） | storyDB 获得 serve 模块与作业语义，同时新增 ADR、更新模块树与「不做 CLI」「progress/cancel 未决」三处表述；依赖加 `[serve]` extra |
| 5 | 故事窗口首期 | **C. 浏览 + 任务面板 + 编排/渲染发起 + 审阅队列编辑** | 需要读路径、写路径与重跑语义三件套；写路径是新增风险面 |
| 6 | 密钥归属 | **A. storyMaker 设置页自己存，spawn 时注入 env** | 密钥在 `plugin-data/story.json`；服务进程启动时注入；日志脱敏 |
| 7 | 架构形态 | **A. 单一守护进程**（HTTP+SSE+MCP，一份作业表） | 本仓首次入站监听；host 角色需 ADR-0016 明文扩张 |
| 8 | 签名与内置范围 | **B. M6 交签名 + notarize 的包** | SPEC §1.2 / README「不做签名」必须改；逐二进制签名的成本进 M6 |
| 9 | 跨插件窗口 | **A. 约定 + 文档**：open 可跨插件，close/focus 只限自家 | 不改引擎，写进 ADR |
| 10 | 审阅编辑范围 | **A. 换成真实存在的三类**（open_relation / unpaid_foreshadow / suspicious_kind） | 首期才有数据可编；仍走「整次重建」语义 |

决策 6 的事实依据：dsh 自己的凭据在 `~/.dsh/.credentials.yaml`（`version/records/refs` 结构，非明文 env），不适合被别的进程借用；本机 `~/.config/storydb/config.json` 不存在，`DEEPSEEK_API_KEY`/`GLM_API_KEY` 都没设（附录 B-6）。

---

## 3. 目标架构

### 3.1 部件

```
┌───────────────────────── Electron 主进程 ─────────────────────────┐
│  plugins/story/main.js                                            │
│   · 定位 python（resources/python → STORYMAKER_STORY_PYTHON）      │
│   · 拉起/守护 storydb serve（随机端口 + bearer token）             │
│   · SSE 客户端 → 聚合成进度快照 → 总线 → 各 story 窗口              │
│   · 设置（密钥、并发、python 覆盖）                                │
│            │ bus: win:<id> / plugin:story                         │
│            ▼                                                      │
│  plugins/story/ui/  （沙箱 iframe，不能 fetch）                    │
│   左：项目   中：概览/人物/情节/拍/草稿/审阅/任务   右：详情         │
└───────────────┬───────────────────────────────────────────────────┘
                │ HTTP + SSE  (127.0.0.1, Bearer)
                ▼
┌────────────── storydb serve（常驻，单个） ─────────────────────────┐
│  /api/*        作业、项目、只读查询、审阅写入                      │
│  /api/events   SSE 事件流（按 job 订阅）                           │
│  /mcp          Streamable HTTP MCP（agent 用，挂在 / 上的子 app）   │
│  JobManager：队列、每库写锁、事件聚合、usage 汇总                   │
└───────────────┬───────────────────────────────────────────────────┘
                │ spawn（每作业一个）
                ▼
┌──────────── storydb serve worker（可杀） ──────────────────────────┐
│  加载 options → 调 api 的九个函数之一 → 经 observe.set_sink 发 JSONL │
│  stdout: {"type":"phase"|"call"|"log"|"result"|"error", ...}       │
└───────────────┬───────────────────────────────────────────────────┘
                ▼
        story.db（原子替换） + work_dir 缓存 + out_dir 稿件
```

### 3.2 生命周期与注入门控

1. **懒启动**：插件 `activate` 不拉 Python；首次打开故事窗口或首次 agent 会话需要它时启动，随后常驻到应用退出。
2. 启动成功后写 `<userData>/story/serve.json`：`{pid, port, token, version, startedAt}`。端口取 0 让内核分配。
3. 健康检查 `GET /api/health` → `{ok, storydb, schema, python, ffmpeg, ffprobe, keyState}`；插件主进程缓存，`keyState` 里必须有 `glm: 'missing'` 这种明确取值——视频链缺 GLM 是**硬失败**，不能在作业跑完才炸。
4. **agent 注入门控**：构造 `mcpServers` 时先读健康状态。
   - 健康 → `[{ type:'http', name:'story', url:'http://127.0.0.1:<port>/mcp', headers:[{name:'Authorization', value:'Bearer <token>'}] }]`
   - 不健康 → 传 `[]`，并在对话里注入一条可见提示（“故事服务未就绪，storyDB 工具本轮不可用”）。
   这样才不踩 `failOnStartupError: true`（`acp-index.js:235,252`）：服务挂掉不该连带 `session/new` 失败。
5. **退出**：宿主是 `dispose()` 返回后立刻 `app.exit(0)`，窗口 flush 预算 1.5s（`index.ts:536-544,549-566`、`types.ts:9`、`plugins.ts:288-312`）——没有 `before-quit` 的两段式时序可用。做法：挂 `ctx.onDispose`（`plugins.ts:450-452`），先 `POST /api/shutdown`，总体压到 ~1.2s，剩下的交给守护进程的**自杀**：
   - 守护进程 daemon 线程阻塞读 `sys.stdin.buffer.readline()`，读到 `b""` 就 `os._exit(0)`（macOS 没有 `PR_SET_PDEATHSIG`，实测父被 SIGKILL 后 1s 内走这条路；同时 stdout 会 BrokenPipeError，也当信号）；
   - worker 同理，随守护进程退。
6. **崩溃/孤儿**：主模块崩溃 = 应用崩溃（`plugins.ts:139-143`），守护进程会成孤儿——它自己的 stdin 随父进程消失而 EOF，所以无需额外看门狗；下次启动读 `serve.json` 探活，死了就忽略并覆盖。

### 3.3 作业模型

```ts
type JobKind = 'build_text' | 'build_text_prototype' | 'build_video' | 'build_video_prototype'
             | 'video_add_episode' | 'arrange' | 'render'
             | 'abstract_template' | 'instantiate_template' | 'review_save'

type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

interface Job {
  id: string                  // j-<ulid>
  kind: JobKind
  dbPath: string              // 写锁键（realpath）
  state: JobState
  phase: string               // 'prepare' | 'parse' | 'merge' | 'judge' | 'persist' | 'done'
  progress: { stage: string; done: number; total: number | null; note?: string }
  usage: { calls: number; promptTokens: number; completionTokens: number; cacheHits: number }
  warnings: { code: string; message: string }[]
  result?: unknown            // 成功时是 to_dict() 的裁剪版（§4.3）
  error?: { code: string; message: string; details?: unknown }
  requestedAt: string; startedAt?: string; endedAt?: string
  cancelRequested: boolean
}
```

- **写锁**：以 `dbPath` realpath 为键，同库同时最多一个写作业（build/arrange/render/review_save 都算写）。不同库可并发，受 `maxWorkers`（默认 4）约束。
- **取消**：`POST /api/jobs/{id}/cancel` → 置 `cancelRequested` → worker 在 pass 边界与每次 LLM 调用前检查（sink 抛 `CancelledError`）→ 1.5s 未退 `SIGTERM` → 再 1.5s `SIGKILL`。作业在独立进程里，**取消是真的取消**。
- **事件**：worker 往 stdout 写 JSONL，守护进程逐行转 SSE。`{jobId, seq, ts, type, ...}`，`type ∈ phase|call|log|warning|result|error|cancelled`。
- **stdout 协议要防污染**：日志已全走 stderr（`logging_config.py:44`、`pipeline_v2.py:48`），ffmpeg 均 `capture_output=True`（`video/dialogue.py:87`、`video/probe.py:53`），api/video/mcp/llm 无 `print()`，rapidocr 的 `print` 受 `print_verbose` 门控（默认 false）。加固三行：worker 启动 `_P = os.fdopen(os.dup(1), "w")`，再 `os.dup2(2, 1)`——杂散 print 进 stderr，协议走原 fd1。
- **取消会残留 `.tmp`**：`persist.py:46,79` 写 `.name.uuid.tmp`，`:92` 的 `finally` 在 SIGKILL 下不跑（实测每次中断留 1 个）。worker 启动时扫 `calls/**` 与项目目录的 `.*.tmp` 并清理；`_atomic_write` 补 `fsync`。
- **连接失效**：`os.replace` 之后，旧的 `mode=ro` 连接**静默继续读旧 inode**（实测无异常、无日志），表现为「刷新一下又好了」。连接缓存键改成 `(realpath, st_ino)`；换库/作业结束 bump epoch 并关连接；**禁止 WAL**（残留 `-wal` 会套到新库上）；读写争用靠 `busy_timeout=5000`（`db/database.py:23-32`）。
- **崩溃恢复**：守护进程重启把 `running` 一律标 `failed(interrupted)`；库文件因原子替换不会坏，重跑靠 journal 命中（§5.4）。

### 3.4 为什么作业必须跑在子进程（而不是线程）

| 理由 | 证据 |
| --- | --- |
| storyDB 是同步阻塞调用，没有取消钩子 | `docs/11:427`；全仓 `async`/`cancel` 为 0 |
| FastMCP 的同步工具在事件循环上内联执行，会堵死整个 MCP 服务 | `mcp 1.30.0`：`func_metadata.py:110-113`（`else: return fn(...)`，无 `to_thread`） |
| Python 线程杀不掉，取消只能协作；子进程可以 `SIGKILL` | 语言事实 + 上一条 |
| 视频链的 `_load_dotenv()` 会改 `os.environ`，长驻进程里是污染源 | `video/pipeline.py:68,1304-1324` |
| 一个 OOM/segfault 不该带走整个服务 | 子进程隔离 |

**进度怎么传出来**：不能靠 `contextvars`——`extract/pipeline_v2.py:265` 用 `ThreadPoolExecutor`、`:267` 直接 `pool.submit(self._timed_call, …)`，池线程读到的是默认值（实测 `submit(fn)` → `<DEFAULT>`，`submit(ctx.run, fn)` 才读到父值；全仓 `copy_context` 零命中；另有 `extract/pipeline.py:249`、`video/pipeline.py:272` 同构）。用 `observe.py` 的模块级 `_SINK` + `set_sink()`：worker 是单作业进程，不存在串台；也不想为此改三个 pipeline 的内部签名链。

### 3.5 与既有不变量的关系

| 不变量（`docs/CONTEXT.md:187-194`） | 本方案怎么满足 |
| --- | --- |
| 窗口不互持引用，只走总线 | 故事窗口只经 `plugin:story` 拿数据；开 Markdown 窗口走 `main/window.create` |
| shell 不 import 插件代码 | 新增代码全在 `plugins/story/`；**唯一要动的既有插件是 agent**（`mcpServers` 注入），shell 零改动 |
| 插件 UI 只经 SDK | UI 不 fetch；HTTP/SSE 全在 plugin main |
| 注册只发生在启动 | 窗口类型/命令/菜单写在 `manifest.json` |
| 布局两层 | 单个 `story` 窗口，内部自绘分栏 |
| 窗口创建销毁只有 main 决定 | `ctx.windows.open` / `main/window.create` |

### 3.6 与 host 角色的关系（要新增 ADR-0016）

先排除两个**不算**冲突的：起外部进程是 `adr/0005:29` 点名的能力，发起网络请求是 `SPEC.md:703` 的既有表述，`README.md:85-87`「不做的事」也没写「插件不做网络服务」。

真正的洞有三个，都要 ADR-0016 明文写：

1. **入站监听零先例**：`apps/shell/src` 与 `plugins/*/main.js` 里 `createServer|listen(` 零命中，host 至今不持任何端口。本方案让 host 内的插件监听 loopback——这是 host 角色的**扩张**，不是既有能力的自然延伸。
2. **host 角色是枚举式表述**：`docs/CONTEXT.md:17-18`、`SPEC.md:83`、`adr/0002:18` 都把 host 写成「装载/协议/落盘/菜单」。要补一句边界：host **不获取**路由、重试、领域语义——这些在插件与 serve 里；host 只承载进程与端口。
3. **退出/崩溃路径对常驻子进程没兜底**：见 §3.2 第 5、6 条，ADR 里要写死「stdin EOF 自杀 + 1.2s 预算」。

---

## 4. 接口草案

### 4.1 HTTP（给故事窗口，端口由守护进程分配）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 版本、schema、python、ffmpeg/ffprobe、密钥状态 |
| GET/POST | `/api/projects` | 最近项目列表 / 登记一个 `.db` |
| POST | `/api/projects/{id}/migrate` | 手动迁移（`migrate_db`，破坏性，需二次确认） |
| GET | `/api/projects/{id}/overview` | `v_overview` 一行 + 未收伏笔 + 审阅条数 |
| GET | `/api/projects/{id}/entities?kind=&q=&cursor=` | `T1_2` + 档案表，键集分页 |
| GET | `/api/projects/{id}/entities/{eid}` | 档案、别名、关系、出场拍 |
| GET | `/api/projects/{id}/plotlines` | `T1_9` + `T2_11` |
| GET | `/api/projects/{id}/beats?cursor=` | `v_beat_flow` 分页 |
| GET | `/api/projects/{id}/drafts` | `T3_5 → T3_1 → T3_2` 树 |
| GET | `/api/projects/{id}/review` | `v_review_queue` 分页 |
| PATCH | `/api/projects/{id}/review` | 审阅编辑（白名单，事务提交，落三张目标表） |
| POST | `/api/jobs` | 建作业，立刻返回 job |
| GET | `/api/jobs?project=&state=` | 作业列表 |
| GET | `/api/jobs/{id}` | 单作业 |
| POST | `/api/jobs/{id}/cancel` | 取消 |
| GET | `/api/events?job=` | SSE（无 `job` 则全局流） |
| POST | `/api/shutdown` | 优雅退出 |

统一 `{ok:true,data}` / `{ok:false,error:{code,message,details}}`；错误码沿用 `StoryDBError` 家族加前缀（`E_LLM_REQUEST`、`E_SCHEMA_MISMATCH`、`E_JOB_BUSY`、`E_CANCELLED`、`E_VLM_KEY`…）。

**鉴权**：纯 ASGI 中间件罩住整个 app，`hmac.compare_digest` 比 `Authorization: Bearer <token>`，失败回 **403**。不用 `FastMCP(token_verifier=…)`：它强制 `issuer_url`（等于编一个假 OAuth AS）、401 的 `resource_metadata` 指向 404 的 PRM、且只护 `/mcp`（`fastmcp/server.py:999,1031` 还标了 `# pragma: no cover`）。403 而非 401，是为了避免 TS 客户端触发 OAuth 发现流程。

**MCP 与 `/api` 同端口**：`Mount("/", app=mcp.streamable_http_app())` 放在 `/api` 之后，父 lifespan 里 `async with mcp.session_manager.run()`。三个实测结论：默认内路径会 `/mcp` 307 + `/mcp/` 404；Starlette **不**进 Mount 子 app 的 lifespan，不跑 `session_manager.run()` 就全 500 且日志无线索；`Mount("/")` + 父 lifespan 下 `/mcp` 200、`/api/health` 200、`tools/call` 往返成功。建议 `stateless_http=True`。

### 4.2 SSE 事件

```
event: job
id: 12
data: {"jobId":"j-01H...","seq":12,"ts":"...","type":"call","task":"extract.parse","scope":"part-3/12","usage":{"calls":7}}
```

`type`：`phase`（带 `done/total`）、`call`、`log`（worker 的 warning+，已脱敏）、`warning`、`result`、`error`、`cancelled`。

**但事件不逐条进总线**：一次 209 拍 build 的 `call` 事件是四位数，而总线每目标就绪队列只有 1000、TTL 10s，且不持久化（`types.ts:5-8`、`adr/0006:16`）——窗口晚开几秒就丢，且没有重放。做法：插件主模块把事件聚合成**进度快照**（每秒最多几条，只留最新态），窗口就绪后主动要一次全量快照；SSE 的 `Last-Event-ID` 只用在 main↔daemon 这一段。

### 4.3 MCP（给 agent，`/mcp`）

server 名 `story`，裸工具名短，最终在 agent 侧呈现为 `mcp__story__<name>`。

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `build_text` | `source, db_path, kind?='story', wait_seconds?=0` | `{jobId, state, summary?}` |
| `build_video` | `source, db_path?, wait_seconds?=0` | 同上 |
| `video_add_episode` | `source, db_path, draft_id, wait_seconds?=0` | 同上 |
| `arrange` | `db_path, prompt, wait_seconds?=0` | 同上 |
| `render` | `db_path, draft_ids, prompt, out_dir, wait_seconds?=0` | 同上 |
| `template` | `action:'abstract'\|'instantiate', …` | 同上 |
| `job_status` | `job_id` | 单作业（phase/progress/usage/error） |
| `job_cancel` | `job_id` | `{state}` |
| `jobs` | `db_path?` | 最近 20 条 |
| `overview` | `db_path` | `v_overview` 一行 |
| `review_queue` | `db_path, limit?=50` | 审阅条目 |

`wait_seconds`：`0` = 立即返回 `jobId`（默认）；`>0` = 最多等这么久，超时仍返回 `jobId`；**上限 45s**（dsh 硬上限 60s）。

返回必须裁剪：`counts`、`draft_ids`、`warnings` 前 5 条、`usage`、`elapsed_sec`。`to_dict()` 原样返回会把 `prompt_versions`、`artifacts`、逐集明细塞进上下文——几 KB 到几十 KB 的浪费。

### 4.4 插件总线话题（`plugin:story` 端点）

| 话题 | 方向 | 说明 |
| --- | --- | --- |
| `story.projects.list` / `.add` / `.remove` | UI → 插件主模块 | 项目列表 |
| `story.overview` / `.entities` / `.entity` / `.plotlines` / `.beats` / `.drafts` / `.review` | UI → 插件主模块 | 读路径，main 转发 HTTP |
| `story.review.save` | UI → 插件主模块 | 审阅编辑 |
| `story.jobs.start` / `.list` / `.cancel` | UI → 插件主模块 | 作业 |
| `story.settings.get` / `.set` | UI → 插件主模块 | 密钥、并发、python 覆盖 |
| `story.service.status` | UI → 插件主模块 | 健康、端口、版本 |
| `story.progress` | 插件主模块 → `win:<id>` | **聚合快照**，不是逐条事件 |
| `story.service.changed` | 插件主模块 → `type:story` | 起停广播 |

**超时要显式标**：总线默认 5s（`types.ts:8`、`bus.ts:148`），而 Python 冷启动 + 首次开库可能超过 5s。规则：`story.*` 里凡是可能触发冷启动的（`projects.add`、第一次读）自带 `timeoutMs: 15000`；长操作一律走作业，不在请求里等。

UI 侧统一在 `plugins/story/ui/api.ts` 包一层 `sdk.request('plugin:story', 'story.x', …)`，与 `plugins/agent/ui/api.ts:3-8` 一致。

### 4.5 与 shell 既有话题的分工

- 选文件/目录：`dialog.openFile` / `dialog.openFolder`（`shell.ts:406-565`），但**必须自带 `{timeoutMs: 5*60_000}`**（`types.ts:14`；壳只转发，`shell.ts:481-492`）。`openFile` 不能限定 `.db`、不能单选（`index.ts:383-388`），UI 侧过滤。
- 打开渲染产物：`ctx.windows.open('markdown', { state: { filePath } })`。注意它**每次新开**、标题固定；要复用就自己带 `dedupeKey: 'md:' + realpath`（`CONTEXT.md:102`）。
- 拖入文件：复用 `window.drop.external-enter` 语义（`shell.ts` 话题表 + `plugins/folder/main.js` 的 `copyIn`）。

---

## 5. 数据与文件

### 5.1 `<userData>/story/`

```
story/
  serve.json          {pid, port, token, version, startedAt}
  projects.json       [{id, dbPath, title, lastOpenedAt, schemaVersion}]
  jobs/               <jobId>.jsonl（事件日志，重启后可回看）
  logs/               serve-YYYYMMDD.log（滚动）
  locks/              <hash(dbPath)>.lock
```

密钥不在这里：按决策 6，在 `<userData>/plugin-data/story.json`，只在启动/重启守护进程时读一次，以 env 注入，不进任何日志。

### 5.2 项目目录约定

```
<某本书>/
  书.md 或 书.txt            ← 源
  书.db                      ← build 产物（原子替换）
  .storydb-work/             ← work_dir（journal 缓存，可删）
  output/draft-0001/ep-01.md ← render 产物
```

`work_dir` 跟书走，换机器可直接复用；`.storydb-work` 加进 `.gitignore`。`render` 的 `out_dir` 用 `output/`。

**注意 cwd**：GLM 密钥会回落到 `tmp/GLM4.6V-flash.txt`（相对 cwd，`video/vlm.py:46-62`）。worker 的 cwd 必须固定成项目目录或空目录，否则可能读到上一个项目留下的明文 key 文件。

### 5.3 库的版本兼容（实测）

| 事实 | 证据 |
| --- | --- |
| schema 实际版本 23，头注释仍写 v22 | `db/schema.sql:1` vs `:1107`；`db/database.py:12` |
| 7 个示例库中 6 个是 **v20**，只有 `ai短剧-示例` 是 v23 | 附录 B-5 |
| 只读打开**不校验版本**，v20 库能直接读 | `db/database.py:156-159` 读版本、`:160` 才按 `if not readonly and verify_version` 比较 |
| v20 与 v23 的 **8 个视图全部同名同列** | 附录 B-7（列数 14/7/15 等） |
| `migrate_db()` 能把 v20 升到 v23（重建 + 原子替换；v19/v20 有 note→description 改名） | `db/migrate.py:223`，实跑 B-8 |
| `open_db` 的自动迁移只覆盖 v13–v17，其余抛 `SchemaError("schema 版本不匹配")` | `db/database.py:164-167`，异常在 `:168-172` |

对 UI 的含义：**按 v23 的列渲染，但打开时先读 `PRAGMA user_version`**；低于 23 显示「可升级」提示条（动作 = `POST /api/projects/{id}/migrate`），不自动迁——那是对用户文件的破坏性操作。

### 5.4 缓存与失效

- 缓存键含 `max_repair_attempts` 与模型配置（`journal.py:53-73`）。服务层不要在作业间传不同的 `max_repair_attempts`，否则一次改动全库失效。
- 改 prompt 或换模型同样全失效；设置页改模型给一句警告。
- `arrange`/`render`/`template` 无缓存（`types.py:130,147,162`），「重跑渲染」是真的重花钱。按钮文案写「重新渲染（会重新调用模型）」。

---

## 6. 故事窗口

### 6.1 布局

```
┌ 项目 ─────┬ 概览 / 人物 / 情节 / 拍 / 草稿 / 审阅 / 任务 ────────┬ 详情 ──┐
│ ▸ 秒速五厘米 │ 100 实体 · 24 人物 · 209 拍 · 15 集 · 18 未收伏笔    │ 选中项的│
│ ▸ 流浪地球  │ ┌───────────────────────────────────────────────┐ │ 档案/关系│
│ ▸ 雷雨      │ │  表格 / 列表（键集分页，一次 100 行）           │ │ /出场拍 │
│ + 打开…     │ └───────────────────────────────────────────────┘ │        │
├────────────┴───────────────────────────────────────────────────┴────────┤
│ 任务：● build_text 进行中 42%  parse 3/12  调用 7 次  1.2k tok/s  [取消] │
└─────────────────────────────────────────────────────────────────────────┘
```

一个窗口、三栏、底部任务条：浏览与跑任务同屏。

### 6.2 面板 → 数据源（列名已实测）

| 面板 | 数据源 | 关键列 |
| --- | --- | --- |
| 概览 | `v_overview` | `title, entities, characters, beats, edges, relations, aliases, foreshadows, open_foreshadows, facts, knowledge_rows, drafts, episodes, scenes` |
| 人物/地点/势力 | `T1_2_entity` + `T1_4`/`T1_5`/`T1_6` | 按 `kind` 分栏；档案字段进详情页 |
| 关系 | `v_relation_edges` | `from_name, to_name, kind, label, strength, publicity, since_beat_id, until_beat_id` |
| 伏笔 | `v_open_foreshadow` | `subject, kind, importance, setup_ordinal, span, description` |
| 知识差 | `v_knowledge_gap` | `statement, entity_name, state, since_ordinal, reader_reveal_ordinal` |
| 情节线 | `T1_9_plotline` + `T2_11_beat_plotline` | 线名 + 拍序列 |
| 拍 | `v_beat_flow` | `ordinal, title, function_tag, value_from, value_to, emotion, tension, plotline, story_time_text, location, pov, cast_size` |
| 草稿/集/场 | `T3_5_draft → T3_1_episode → T3_2_scene → T3_3_scene_beat` | 树 + `v_scene_cast` |
| 审阅 | `v_review_queue` | `source, ref_id, target_table, target_id, issue, severity, detail` |
| 任务 | 守护进程作业表 + 聚合快照 | §3.3 |

分页一律键集（`ordinal`/`id` 游标），不要 offset。

### 6.3 审阅队列：可编辑面与重跑语义（按 C10 重写）

`v_review_queue` 是 `UNION ALL` 的只读视图（`schema.sql:926-950`），`target_table` 只可能是 `T1_2_entity`、`T2_1_beat`、`T2_4_foreshadow`、`T1_7_relation`——**`T1_5_location_profile` 不在来源里**，地点缺描述不会入队。

v1 选的「缺描述 / 【待定】」两类在 7 个示例库里 **0 行**（B-11）。真实占满队列的是三类，首期就编它们：

| issue 类 | 首期动作 | 落表 |
| --- | --- | --- |
| `open_relation` | 指定关系端点或删除该行 | `T1_7_relation` |
| `unpaid_foreshadow` | 标为已回收 / 改重要度 | `T2_4_foreshadow`（触发器会维护终态） |
| `suspicious_kind` | 改实体 `kind` | `T1_2_entity` |
| 其余（缺描述、未映射拍、`【待定】`） | 只读展示 + 定位跳转 | — |

**重跑语义要诚实**：storyDB 没有「重算某个实体」的增量接口，`build_story` 也不能拆成两段公共调用（`docs/11:760-776`，因为 `T2_1_beat` 没有章节外键，映射依赖内存里的 `BeatSourceSpan`）。所以编辑后只有两个动作：

1. 「保存」——只写库，立即生效（浏览视图会变）；
2. 「整次重建」——重跑 `build_text_story`，`work_dir` 复用，未变调用全部命中缓存（`runner.py:120-130`），实际只重算受影响的段落。

UI 要写明第 2 条的代价，别让用户以为有增量。

### 6.4 设置页

- DeepSeek 密钥（遮罩，不落日志）、GLM 密钥（视频 VLM）——两者都要在**作业前**验：缺 GLM 是硬失败
- 并发（`max_workers`，默认 4）、日志级别
- Python 运行时：显示解析到的路径与版本，高级项可覆盖
- 服务：端口（自动/固定）、是否随应用启动
- 危险区：清空 journal 缓存（提示「下次重建会全额重算」）

---

## 7. 运行时打包

### 7.1 现状：没有打包管线

`package.json` 只有 `build:main` / `build:renderer` / `build:plugins`，依赖里没有 electron-builder / forge / packager。`docs/specs/SPEC.md:763` 把「打包」排在 M6，但**未实现**。所以「随应用内置 Python」等于同时要建一条打包链路——这条要写进里程碑（M6）。

### 7.2 目标布局

```
resources/
  python/
    bin/python3                     ← python-build-standalone（macOS arm64，3.12）
    lib/python3.12/site-packages/   ← storydb + jsonschema + mcp + 视频依赖
    bin/ffmpeg                      ← 静态 ffmpeg（对话/音轨抽取）
    bin/ffprobe                     ← 静态 ffprobe（P0 探测）
    RELEASE.json                    ← {python, storydb, deps, ffmpeg, builtAt, sha256}
```

解析顺序：`STORYMAKER_STORY_PYTHON` → `resources/python/bin/python3` → `E_STORY_PYTHON_NOT_FOUND`（附「运行 `pnpm run prepare:python`」）。开发态把 `STORYMAKER_STORY_PYTHON` 指到 `../storyDB/.venv/bin/python`。

### 7.3 体积账（v1 把 ffmpeg 算了两遍）

| 组成 | 体积 | 说明 |
| --- | --- | --- |
| python-build-standalone 3.12 | ~65MB | 含 stdlib |
| 文本链（storydb + jsonschema + mcp + starlette + uvicorn + pydantic + cryptography） | 57MB | 实测 |
| `opencv-python` | 129MB | 切镜/关键帧 |
| `onnxruntime` | 85MB | RapidOCR |
| `numpy` | 34MB | 视频 |
| `rapidocr-onnxruntime` + `pillow` | 13 + 13MB | 字幕 OCR |
| `shapely` / `pygments` / 其余 | ~30MB | |
| ffmpeg + ffprobe 静态二进制 | ~60MB | 与 imageio-ffmpeg 的 50MB **不重复计**（决定：只装静态二进制，不靠 imageio-ffmpeg 兜底） |
| **合计** | **~500MB** | `.venv` 实测 403MB（含一份 imageio-ffmpeg，打包时可去掉 −25MB） |

**文本链路 ~120MB，视频链路再加 ~380MB。** 决策 3 选了全内置，就接受安装包 500MB 与更长的首次启动。

### 7.4 构建与校验

`scripts/prepare-python.mjs`（新增）：

1. 按平台下载 python-build-standalone 到 `resources/python`（sha256 校验）；
2. 直接往 standalone 的 site-packages 装（不建 venv，省 30MB）；
3. `pip install --no-cache-dir` storyDB（用 `pip install ./path` 或 wheel，不用 `-e`）+ `mcp` + 视频依赖 + `storydb[serve]`；
4. 下载静态 ffmpeg 与 ffprobe；
5. 自检：`python -c "import storydb, mcp; print(storydb.__version__)"`、`ffmpeg -version`、`ffprobe -version`、`python -m storydb.serve --selftest`；
6. 写 `RELEASE.json`。

CI/本地都跑 `pnpm run verify:python`。

### 7.5 签名与首次启动（按 C8=B 改写）

- 嵌套的 `python3`、`ffmpeg`、`ffprobe` 以及 `site-packages` 里的 dylib 都是 Mach-O，签名时**必须逐个签**（`--deep` 不可靠），否则 Gatekeeper 报 damaged。
- 这一项现在是 **M6 的交付物**（决策 8），不是「v1 非目标」——`SPEC.md:26`、`README.md:87`、`adr/0005:23` 三处「v1 不做签名」的表述要一起改，并在 ADR-0016 里记录这次范围变更。
- 前置未知：Apple 开发者证书与 notarytool 凭据是否具备（§10-Q5）。没有证书就签不出可分发的包，这一项会直接卡住 M6。
- 首次运行 Python 冷启动 ~0.13s（`import storydb` 实测），可忽略；大头是资源解压/校验。

---

## 8. 分期

| 里程碑 | 交付 | 验收（可观察） | 依赖 |
| --- | --- | --- | --- |
| **M0** 服务层骨架（storyDB 仓） | `src/storydb/serve/`：`__main__`、`daemon`、`jobs`、`worker`、`observe`、`read`；`observe.set_sink` 在 pass 边界发事件；storyDB ADR + docs/11 修订 | 假作业（sleep 分段）：SSE 收到 `phase` 与 `call` 各 ≥1 条（**不要用「≥3 条 phase」当指标**：sink 只在主线程装对时才有 phase，装错时也不报错）；`cancel` 后 2s 内状态 `cancelled` 且子进程消失 | 无密钥 |
| **M1** 插件外壳（本仓） | `plugins/story/`：manifest、主模块（定位 python、拉起/守护、SSE 聚合、设置）、UI 三栏 + 任务条 | 不填密钥打开 `../storyDB/example/ai短剧-示例/*.db`：概览显示 **entities=52** 级别数字（该库实测 52/20/8）；翻页；关窗重开恢复选中项目 | M0 |
| **M2** 文本链路 | 导入 → build 作业 → 进度 → 完成刷新；编排表单；渲染 → 开 Markdown 窗口 | 用真实密钥跑通一本短篇；无密钥时错误码 `E_LLM_REQUEST` + 「去设置填密钥」 | M1 + 密钥 |
| **M3** agent 侧打通 | agent 插件在 `:443` 按健康注入 `mcpServers`；`mcp__story__*` 工具 | 对话里说「把这个库改成 12 集」→ agent 调 `arrange`；**故事窗口任务条同时出现同一个 job** | M2 |
| **M4** 视频链路 | ffmpeg/ffprobe 捆绑、GLM 密钥 preflight、硬失败透出 | 一段 2 分钟视频 → 库里有 `scenes/shots`；缺 GLM 时作业**在建作业前**就被拒（`E_VLM_KEY`），不是跑一半才炸 | M2 |
| **M5** 审阅编辑 | `PATCH /review`、行内编辑、整次重建 | 改一条 `open_relation` 端点 → 保存 → 重建（缓存命中）→ 该行从 `v_review_queue` 消失 | M4 |
| **M6** 打包与签名 | `resources/python`、`prepare:python`、electron-builder、逐二进制签名 + notarize | 干净用户目录安装后启动，无密钥可浏览示例库，填密钥可跑；Gatekeeper 不拦 | 全部 |

**为什么 M3 在 M4 之前**：MCP 注入是「十几行 + 一个健康检查」，却能最早验证「双入口共享任务」这个核心假设。视频链路依赖最重、调试最贵，放后面。

---

## 9. 风险与对策

| # | 风险 | 证据 | 对策 |
| --- | --- | --- | --- |
| R1 | 500MB 运行时 + 不存在的打包管线 | `package.json` 无 builder；`SPEC.md:763` 未实现 | 打包单列 M6；M1–M5 用 `STORYMAKER_STORY_PYTHON` 指本机 venv |
| R2 | 视频链缺 GLM 是**硬失败**，且 key 会从 cwd 的 `tmp/GLM4.6V-flash.txt` 回落 | `video/vlm.py:46-62`、`pipeline.py:246` | 建作业前 preflight；worker cwd 固定；错误码 `E_VLM_KEY` |
| R3 | FastMCP 同步工具阻塞事件循环 | `func_metadata.py:110-113` | 工具全改成 `async def` + 作业表；worker 在子进程 |
| R4 | `failOnStartupError: true` 连坐 `session/new` | `acp-index.js:235,252` | 注入前健康检查；不健康传 `[]` |
| R5 | 插件 UI 不能 fetch | `index.ts:129,200-204` | HTTP/SSE 全在 plugin main；UI 只用总线 |
| R6 | 插件主模块崩溃 = 应用崩溃 | `plugins.ts:139-143`；ADR-0005 | 守护进程管理集中在 `service.js`，所有 spawn/fetch 包 try/catch，禁未捕获 rejection |
| R7 | 同库并发写会互相覆盖（原子替换 + 无 WAL） | `db/persist.py:46-92` | 按 realpath 写锁，同库串行 |
| R8 | schema 漂移（头注释 v22 / 实际 23），旧库 v20 | `schema.sql:1` vs `:1107` | 打开时读 `user_version`；低于 23 提示 + 手动迁移 |
| R9 | `render` 不是只读（写 `word_count`） | `render/service.py:173-180,461` | 浏览用只读连接；render 走作业 + 写锁 |
| R10 | 工具结果进 agent 上下文过大 | `to_dict()` 含 `prompt_versions`/逐集明细 | 服务层裁剪（§4.3） |
| R11 | 会话状态 256KiB 上限 | `types.ts:5` | sessionState 只存 `{projectId, tab, selectedId}` |
| R12 | storyDB 当前 HEAD `18686bd` 有未提交改动 | 审计记录 | 打包前定版（tag 或 pinned commit），否则 `RELEASE.json` 不可复现（§10-Q4） |
| **R13** | `os.replace` 后旧连接**静默读旧 inode** | 实测：旧 `mode=ro` 连接读到旧数据，无异常无日志 | 连接缓存键 `(realpath, st_ino)` + epoch；禁 WAL |
| **R14** | 取消/崩溃残留 `.tmp`（每次一个） | `persist.py:46,79,92`；实测 | worker 启动清理 `calls/**` 与 `.*.tmp`；`_atomic_write` 补 fsync |
| **R15** | 事件量 > 总线就绪队列（1000/目标、TTL 10s、不持久化） | `types.ts:5-8`、`adr/0006:16` | 只发聚合快照 + 就绪后拉全量（§4.2） |
| **R16** | 退出/崩溃对常驻子进程没兜底 | `index.ts:536-544`、`SPEC.md:355-356` | `ctx.onDispose` + stdin EOF 自杀 + 1.2s 预算（§3.2） |
| **R17** | 总线默认 5s，冷启动会破 | `types.ts:8`、`bus.ts:148` | 冷启动路径自带 `timeoutMs: 15000`；长操作走作业 |

---

## 10. 未决问题

- **Q1（已有答案，待实测手感）**：dsh 工具调用硬上限 **60s**（`dsh-mcp-client/lib/index.js:766`）。已据此把 `wait_seconds` 上限定为 45s；仍需实测「45s 等待 + 作业继续」在对话里的观感。
- **Q2（已有答案）**：同端口挂载可行——`Mount("/")` + 父 lifespan 跑 `session_manager.run()`，`/mcp` 与 `/api` 共存（§4.1）。
- **Q3（已裁）**：审阅编辑后只做「保存」与「整次重建」两条路，见 §6.3。
- **Q4（需拍板）**：storyDB 的定版方式。当前 `18686bd` + 未提交改动，不 tag 的话 `RELEASE.json` 里的版本号没有意义。
- **Q5（需确认）**：Apple 开发者证书与 notarytool 凭据是否具备。决策 8 已把签名放进 M6，没有证书会直接卡住。
- **Q6（需拍板）**：agent 会话的 `cwd` 是对话选的工作区文件夹（`plugins/agent/main.js:443`）。故事项目是否必须位于该文件夹内？不强制的话 MCP 工具要接受任意绝对路径，而 agent 的文件工具仍受 cwd 限制。
- **Q7（需 PoC）**：`session/resume` 时传 `mcpServers` 是否被 dsh 接受（`main.js:425-430`）。决定 resume 路径要不要也注入。

---

## 附录 A：事实清单（file:line）

**storyDB（`../storyDB/`）**

- 公共 API：`src/storydb/api.py:45,69,94,118,129,140,153,166,183,204,221`
- `__all__` 11 项：`api.py:369-379`；包级只导出 9 个且不含 `build_text_story`：`src/storydb/__init__.py:7-17`
- 结果类型：`types.py:25-27`（`to_dict`）、`:40-70`、`:174-185`、`:255-267`、`:289-305`
- 选项：`types.py:87-109`；`:130,147,162`（Arrange/Render/Template 不继承 `PassOptions`）
- 契约：`docs/11:11`（纯 Python 库）、`:23`（不做 CLI）、`:49`（查询不做公共 API）、`:426`（无 console script）、`:427`（同步、不做 progress/cancel，长任务由上层处理超时）、`:752`（不写半成品）、`:760-776`（build 不能拆两段）、`:1219-1232`（模块树，无 serve）、`:1390`（协议不进领域代码）、`:1428`（progress/cancel 未决）
- 原子落库：`db/persist.py:46-92`（tmp 在 `:46,79`，清理在 `:92`）
- journal：`extract/journal.py:53-73`、`:351-355`（tmp）；`runner.py:120-130`
- 调用量：`extract/pipeline_v2.py:265`（ThreadPoolExecutor）、`:267`（submit）、`:696`（beat_merge）、`:1048-1051`（四判定）、`:1061-1067`（cast）、`:1284-1327`（causality）、`:1329+`（facts）、`:1590-1608`（chapters）、`:1654-1669`（scenes，串行）；分段上限 `api.py:300-314`
- 密钥：`video/vlm.py:46-62`（GLM 三级回落）、`:64-67`（VLMError）；`video/pipeline.py:244`（skip_vlm）、`:246`（硬失败）、`:1296-1298`（文本侧 warning+启发式）、`:68,1304-1324`（`.env` 写 `os.environ`）
- MCP：`mcp/server.py:54-62`、`:65-249`（9 工具，含 2 废弃、缺 2 现行）、`:250-265`（无鉴权）
- schema：`db/schema.sql:1`（头注释 v22）、`:1107`（user_version=23）、`:797-960`（8 视图；`v_overview:907`、`v_review_queue:926`，UNION 目标表在 `:926-950`）
- 连接与版本闸门：`db/database.py:12`（SCHEMA_VERSION=23）、`:23-32`（`mode=ro`、`busy_timeout=5000`）、`:156-159`（读 version）、`:160`（仅非只读校验）、`:164-167`（自动迁移只覆盖 v13–v17）、`:168-172`（异常）
- 迁移：`db/migrate.py:223`、`:283`

**StoryMaker（本仓库）**

- manifest：`packages/manifest/src/types.ts:176-197`（窗口）、`:204-210`（命令）、`:236-250`（插件）
- 插件主模块契约：`packages/plugin-sdk/src/index.ts:77-115`；实现 `apps/shell/src/main/plugins.ts:368-455`
- 崩溃即应用崩溃：`plugins.ts:139-143`；`docs/adr/0005-runtime-plugins-trust-on-install.md`
- 跨插件 open / 不校验归属：`plugins.ts:411-418`、`:397-409`
- `onDispose`：`plugins.ts:450-452`；退出与 flush 预算：`apps/shell/src/main/index.ts:536-544,549-566`、`types.ts:9`、`plugins.ts:288-312`
- 存储：`plugins.ts:69-128,371`
- 总线常量：`types.ts:5-8`（5s/10s/1000/256KiB）；读取处 `packages/framework/src/bus.ts:67-71`；超时文案 `:155`；就绪缓冲 `:348-372`；不持久化 `docs/adr/0006:16`
- `main` 话题表：`apps/shell/src/renderer/shell.ts:406-565`；`dialog.*` 转发 `:481-492`；`fs.*` 三个 `:501-518`；建窗 `:843-850`
- `dialog.openFile` 限制：`apps/shell/src/main/index.ts:383-388`
- CSP：`index.ts:129,200-204`；`plugin://` 处理 `:180-209`；iframe sandbox `renderer/WindowFrame.tsx:48`
- agent 的三处 `mcpServers`：`plugins/agent/main.js:425-430`（resume）、`:443`（new）、`:489-492`（探针，`:494-498` 关闭）
- ACP 原样转发：`plugins/agent/lib/acp-client.js:105-137`
- markdown 窗口与 `files`：`plugins/markdown/manifest.json`；`files` 语义 `docs/CONTEXT.md:148-149`；`dedupeKey` 约定 `:102`
- 不变量：`docs/CONTEXT.md:187-194`；host 角色 `:17-18`、`SPEC.md:83`、`adr/0002:18`
- 打包未实现：`package.json`；`SPEC.md:763`（M6 计划）；`SPEC.md:26` / `README.md:87` / `adr/0005:23`（v1 不签名）
- 示例库：`../storyDB/example/*/*.db`（6×v20 + 1×v23）

**dsh（从 app.asar 提取，副本 `/tmp/dsh-acp-x/`）**

- MCP 校验：`acp-index.js:200-300`；stdio 绝对路径 `:228`；`failOnStartupError` `:235,252`；http `:242-253`（headers 数组在 `:245`）；不支持 transport `:257`
- 挂载与透传：`:702,721`、`:1219,1265`；ACP 不传超时字段 `:247-253`
- 工具命名与超时：`dsh-mcp-client/lib/index.js:96`（`publicToolName`）、`:68`（64 字符上限）、`:766`（60s）

---

## 附录 B：本次实跑验证

| # | 命令 / 动作 | 结果 |
| --- | --- | --- |
| B-1 | `.venv/bin/python -c "import storydb"` 计时 | 0.132s（Python 3.13.3） |
| B-2 | `du -sh ../storyDB/.venv` | 403MB；cv2 129 / onnxruntime 85 / imageio_ffmpeg 50 / numpy 34 / rapidocr 13 / PIL 13 |
| B-3 | `python -c "import storydb; storydb.build_text_story"` | `AttributeError`（真实入口在 `storydb.api`） |
| B-4 | 视频依赖导入 | `cv2 / numpy / scenedetect / pysubs2 / rapidocr_onnxruntime / PIL` 全部 ok |
| B-5 | 遍历 `example/*/*.db` 读 `PRAGMA user_version` | 6 个 = 20（村上春树 3 本、流浪地球、秒速五厘米、雷雨），1 个 = 23（ai短剧-示例）；另有 `template.db` = 18 |
| B-6 | 环境变量检查 | `DEEPSEEK_API_KEY` / `GLM_API_KEY` / `STORYDB_CONFIG` 均未设置；`~/.config/storydb/` 不存在；`ffmpeg` 不在 PATH |
| B-7 | 读 v20 副本的 8 个视图列 | 与 v23 **全部一致**（`v_overview` 14 列、`v_review_queue` 7 列、`v_beat_flow` 15 列） |
| B-8 | 对 v20 副本调 `migrate_db()` | 升至 `user_version=23`，8 视图齐全；`v_overview` 一行 = `('秒速五厘米',100,24,209,194,41,128,20,18,87,60,1,15,209)` |
| B-9 | 从 app.asar 提取 `dsh-acp/lib/index.js` | 57,526 字节；`mcpServers` 契约见附录 A |
| B-10 | 全仓 grep `storydb|storyDB|story_db`（改动前） | 0 命中 |
| **B-11** | 7 个示例库的 `v_review_queue` 按 `issue` 分组 | missing_field、placeholder **0 行**；实际是 open_relation / unpaid_foreshadow / suspicious_kind（秒速五厘米 36/2/18；短剧 v23 8/3/25；雷雨 55/0/3） |
| **B-12** | contextvar 跨线程池 | `['w0:DEFAULT', 'w1:DEFAULT']`；`submit(ctx.run, fn)` 才读到父值 |
| **B-13** | 五个 Mount 变体（mcp 1.30 / starlette 1.10 / uvicorn 0.54） | 默认内路径 → `/mcp` 307 + `/mcp/` 404；`Mount("/")` + 父 lifespan → 全 200；缺 `session_manager.run()` → 全 500 |
| **B-14** | `os.replace` 后旧只读连接 | 仍读旧 inode，**无异常无日志**；新连接读新库 |
| **B-15** | SIGTERM/SIGKILL 中断 build | 目标库完整（200003B），残留 1 个 `.tmp` |
| **B-16** | 父进程 SIGKILL 后子进程 | 1s 内因 stdin `b""` 退出；stdout BrokenPipeError |
| **B-17** | `FastMCP(token_verifier=…)` | 可用，但强制 `issuer_url`、401 的 PRM 指向 404、只护 `/mcp` |

---

## 附录 C：与既有文档的关系

- 遵守 `docs/CONTEXT.md` 六条不变量（§3.5），不改 shell 控制面；唯一要动的既有插件是 agent。
- **新增 `docs/adr/0016-storydb-service-and-dual-entry.md`**：记录十项决策、`serve` 作为 storyDB 契约扩张、host 角色扩张（入站监听）、退出与孤儿、签名进入 M6、`mcpServers` 按 CLI 分支的能力位。
- **storyDB 仓库同步新增 ADR**（`docs/adr/` 或等价物）：记录 `serve/` 的定位与 `docs/11` 的三处修订（模块树、不做 CLI、progress/cancel 状态）。这是决策 4 的另一半，不能漏。
- 与 ADR-0014（agent CLI 装配）：agent 侧仍是「宿主只做装配」，只是装配清单里多了 `mcpServers`，且按 CLI 分支（`externalMcpInjection` 能力位）；没有引入第二套 agent 循环。
- 与 ADR-0009（内置插件只有两个、周末规模）：story 会是第 5 个内置插件、带 500MB 运行时——ADR-0016 里要说明这条范围变更，不能只留在实现细节里。
- 与 ADR-0005（安装即信任）：故事插件同样不做沙箱，但它监管一个外部 Python 进程，崩溃隔离由进程边界提供——比纯 JS 插件多一层保护，值得在 ADR 里点明。
