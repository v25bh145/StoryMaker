# storyDB 整合设计：独立校核与矛盾清单

> 校核对象：`docs/research/storydb-integration.md`（576 行，调研稿）与 `docs/specs/storydb-integration.md`（spec 草稿）。
> 方法：三路只读校核（storyDB 侧引用、storyMaker 侧引用与契约、设计自身技术可行性）＋ 自己跑的 PoC。三路均在 `/tmp` 里写测试脚本，两个仓库的既有文件零改动。
> 证据约定：`file:line` 一律相对各自仓库根。行号经校核修正过，与原稿不同处以本文件为准。

## 0. 一句话结论

调研稿的**事实层**在 storyMaker 侧大体可靠，在 storyDB 侧错得更多；**契约层**没有硬冲突，但有一处**引文方向读反了**，它正好是第 4 问的前提。问题集中在三处：①二十七处引用/断言与源码不符（A 类，可直接改）；②七个机制经 PoC 判定为不可行或会静默出错，其中三个会让调研稿自己写的验收指标失效（B 类）；③C 类十个岔路口要你拍板，其中 C1 定架构、C9 决定第 4 问要不要推翻、C10 决定审阅编辑是不是空功能。

## 1. 结论分布

| 类别 | 数量 | 性质 | 处理 |
|---|---|---|---|
| A 事实错误 / 断言过度 | 27 | 文档写错了，不涉及取舍 | 直接改，见 §2 |
| B 机制被证伪 / 必须加固 | 7 | 方案本身不成立或会静默坏 | 改法基本唯一，见 §3 |
| C 待裁决 | 10 | 有真实取舍 | 逐条裁决，见 §4 |

裁决顺序建议：**C1 → C9 → C10 → C2–C8**。前三条决定架构与范围，后六条是机制选择——若前三条里换了路，后面几条的问题描述要跟着重写。

## 2. A 类：文档事实错误（不需要裁决）

| # | 原稿位置 | 错在哪 | 证据 | 改成 |
|---|---|---|---|---|
| A1 | `:73` | 总线默认值引 `bus.ts:20-32` | 常量在 `packages/manifest/src/types.ts:5-8`；`bus.ts:67-71` 才读它，`:20-32` 只是 `BusOptions` 接口 | 引 `types.ts:5-8`（5s / 10s / 1000 数值本身正确） |
| A2 | `:69` | manifest 行号各差 1 | `types.ts:236-250`、`:176-197`、`:204-210` | 补 1 行 |
| A3 | `:83-95` | 注入点写成 `:489-491` | `plugins/agent/main.js:491` 起 `session/new`、`:492` 收尾；该处是**探模型临时会话**，`:494-498` 立刻 `session/close` 后删除 | 写 `:489-492`，并从注入点清单里删除——注入无收益，`failOnStartupError` 只会提高探针失败率 |
| A4 | `:84-90` | 三处 `mcpServers: []` 未区分分支 | `main.js:425-430`（resume）、`:443`（new）、`:489-492`（探针） | 注明只有 `:443` 是新会话主路径；`:428` 属 resume，注入语义未经 dsh 验证 |
| A5 | `:293`、`:543` | 把 `files:["filePath"]` 说成「提升成标签页 / 决定能否开窗」 | `types.ts:186-195`、`docs/CONTEXT.md:148-149`：`files` 只声明哪些 params 是文件路径（供拖标题栏投放）；建窗只认 `shell.ts:845-846` | 「`files` 只声明窗口携带的文件；能否开窗取决于 manifest 里有没有这个 windowType」 |
| A6 | `:293` | 隐含「开窗即复用 / 单例」 | `shell.ts:843-844`（title 默认取 `type.title`、`dedupeKey` 仅调用方给）；`plugins/markdown/manifest.json:14-16` 并无 `singleton` | 每次新标签、标题固定；要复用须自带 `dedupeKey: 'md:'+realpath`（`CONTEXT.md:102`） |
| A7 | `:292` | 「壳里已经处理了 5 分钟超时的交互语义」 | 壳侧 handler 只转发不传 timeout（`shell.ts:481-492`）；`types.ts:14` 要求调用方传，SDK 只给 `saveFile` 自动加（`packages/plugin-sdk/src/index.ts:571-575`） | 「复用 `dialog.openFile` 必须自带 `{timeoutMs: 5*60_000}`，否则 5s 就打断」 |
| A8 | `:292-293` | 用 `dialog.openFile` 选库文件 | `apps/shell/src/main/index.ts:383-388`：`properties:['openFile','multiSelections']`、无 `filters`、取消返回 `[]` | 「不能限定 `.db`、不能单选，要在 UI 侧再过滤」 |
| A9 | `:73`、`:295` | `fs.*` 泛称 | 只有 `fs.saveImage` / `fs.trash` / `fs.reveal`（`shell.ts:501-518`），无 read/write | 点名三个；读写走 `node:fs` |
| A10 | `:72`、`:208` | 「UI 没有网络」绝对化 | CSP 只封 `connect-src`（`index.ts:129,200-204`），无 `form-action` / `navigate-to`；iframe sandbox 带 `allow-forms`（`apps/shell/src/renderer/WindowFrame.tsx:48`） | 「UI 不能 fetch / WS / SSE；表单 POST 仍可出网」 |
| A11 | `:19`、`:545`、`:562` | 「仓库里有 7 个现成 `.db`」 | 本仓无 `example/`（`git ls-files`、`find` 均空），7 个库在 `../storyDB/example/` | 加 `../storyDB/` 前缀 |
| A12 | `:470` | M1 用 v23 库验收「entities=100 级别」 | `../storyDB/example/ai短剧-示例/重生归来…1.db` 实测 entities=52 / beats=20 / episodes=8；100 来自 v20 的秒速五厘米 | 换 v20 库，或把期望改成 50 级 |
| A13 | `:404-408` | 「SPEC 只把 electron-builder 列进技术栈」 | `SPEC.md:763` 的 M6 已含「打包」；未实现属实（`package.json` 无 builder/forge） | 「SPEC 把打包排进 M6 但没实现」 |
| A14 | `:284-286` | §4.4 方向列写「UI → main」，端点却是 `plugin:story` | `plugins/agent/ui/api.ts:4,8`；`shell.ts:400,580` 证实 `plugin:<id>` 是端点 | 方向列改「UI → 插件主模块」 |
| A15 | `:16`、`:489` | 体积账 410MB | `.venv` 403M；cv2 129 + onnx 85 + imageio_ffmpeg 50 + numpy 34 + rapidocr 13 + PIL 13 = 324M；文本链（mcp+starlette+uvicorn+pydantic+cryptography+jsonschema）**57M** 而非 40M；漏 shapely 6.9 / cryptography 11 / pygments 9.4 / pip 12 | 实际约 **500M**（403−25 + python 65 + ffmpeg 60）；ffmpeg 被算了两遍（imageio-ffmpeg 50M 与静态 ffmpeg 60M 并存） |
| A16 | `:238-262` | MCP 工具名写成 `story_*` | dsh 的命名是 `mcp__<serverName>__<raw>`（`dsh-mcp-client/lib/index.js:96` `publicToolName`，64 字符上限 `:68`） | server 名用 `story`、裸名 `build_text` → `mcp__story__build_text`，删掉 `story_` 前缀 |
| A17 | `:534`（Q1） | 「未找到工具调用超时常量」 | `DEFAULT_TOOL_CALL_TIMEOUT_MS = 6e4`（`dsh-mcp-client/lib/index.js:766`）；ACP 不传该字段（`acp-index.js:247-253`） | agent 侧硬上限 **60s**，`wait_seconds` 上限只能给 45s |
| A18 | `:16` | 用 `docs/11:427` 论证「作业语义该由库提供」 | 原文是「v1 同步、不做 progress/cancel；**长任务由上层处理超时**」；`docs/11:11`「纯 Python 库」、`:23`「不做：CLI」、`:1390`「协议不进入领域代码」、`:1428` 仍把 progress/cancel 列为未决 | **引文方向反了**：docs/11 恰恰把超时/作业判给调用方。由此第 4 问的前提不成立 → 见 C9 |
| A19 | `:16`、`:9` | 声称 storyDB 已有 `mcp/serve` 面 | `src/storydb/` 下无 `serve`（`docs/11:1219-1232` 模块树也没有）——它正是本设计要新增的层 | 改成「新增」，不再当作既有事实 |
| A20 | `:486` | 视频密钥「只看环境变量」，缺 key「静默降级到启发式、提示进 warnings」 | GLM 链 `video/vlm.py:46-62`：env → `tmp/GLM4.6V-flash.txt`（**相对 cwd**）→ `~/.config/storydb/glm.key`；缺 key 在 `pipeline.py:246` 抛 `VLMError` **硬失败**（除非 `skip_vlm` `:244`）；文本侧 `:1296-1298` 是 `logger.warning` + 启发式（非静默、进不了 warnings）；全库 Warning 只有 `scene_count_mismatch`(`:1238`)、`unmapped_scenes`(`:1271`) | 按三级回落写；**视频作业前必须 preflight 验 key**，否则跑完才炸 |
| A21 | `:382-387` | 首期开放「缺描述 / 【待定】」两类可编辑 | 7 个示例库的 `v_review_queue` 里 missing_field、placeholder **0 行**；实际 100% 是 open_relation / unpaid_foreshadow / suspicious_kind（秒速五厘米 36/2/18；短剧 v23 8/3/25；雷雨 55/0/3） | 见 C10 |
| A22 | `:386` | 缺描述会落到 `T1_5_location_profile` | `v_review_queue`（`schema.sql:926-950`）的 target_table 只有 `T1_2_entity`、`T2_1_beat`、`T2_4_foreshadow`、`T1_7_relation`；地点不在来源里 | 删掉该表 |
| A23 | `:47`、`:48` | 「唯一读取器是 `open_db(readonly=True)`」「没有 CLI」 | 直接 `sqlite3.connect`：`audit.py:25`、`merge/service.py:250,251,294,468`、`db/persist.py:610`；模块级 CLI：`audit.py:5,170-189`、`corpus.py:13,267-343`、`mcp/server.py:250-265`（只是没有 console script） | 改「不是唯一」「没有 console script，但有模块 CLI」 |
| A24 | `:53-58` | 调用量公式漏项 | 漏 `judge.scenes = ceil(beats/25)`（`:1654-1662`，**串行**）、`extract.beat_merge`（`:696`）、`judge.chapters`（`:1590-1608`）、`merge.entities = ceil(P/10)+1`（`:739-745`）；209 拍至少少算 9 次 | 补进公式，超时与分片结论跟着调 |
| A25 | `:142`、`:525` | 「9 个工具 = 九个函数」 | `mcp/server.py:65-249` 的 9 个里含**废弃**的 build_prototype/build_story，**缺** build_text_story/build_text_prototype | 写「工具集与公共函数集不一致」 |
| A26 | 多处 | 行号偏差 | `pipeline_v2.py:1042-1047`→`:1048-1051`；`:1062-1068`→`:1061-1067`；`db/database.py:162-171`→`:160`；`:164-168`→`:164-167`；`func_metadata.py:112-115`→`:110-113`；`api.py:368-380`→`:369-379` | 统一修正 |
| A27 | `:123,131,152,155` | 把「Bearer token 保护 `/mcp`」当成现有能力 | `mcp/server.py:54-62` 的 `create_server` 只传 host/port，全文件无 Authorization/header 校验 | 写清「校验中间件由我们的 serve 提供」，不是 storyDB 已有的 |

## 3. B 类：机制被证伪或必须加固（改法基本唯一）

### B1 contextvar 进度 sink 不成立（会让 M0 验收指标失效）

- 现方案：`observe.py` 用 contextvar 做 sink。
- 证伪：`src/storydb/extract/pipeline_v2.py:265` 用 `ThreadPoolExecutor`，`:267` 直接 `pool.submit(self._timed_call, …)`；全仓 `copy_context` 零命中。Py3.13.3 实测：`submit(fn)` 读到 `<DEFAULT>`，`submit(ctx.run, fn)` 才读到父值。另有 `extract/pipeline.py:249`、`video/pipeline.py:272` 两处同构。
- 后果：抽取阶段事件全丢、单线程判定阶段正常 → 半好半坏，且**不报错**。M0 写的「SSE ≥3 条 phase」只有主线程一条。
- 改法：模块级 `_SINK` + `set_sink()`（每个 worker 只跑一个作业，无并发歧义），或把回调显式传进 TaskRunner。**不要用 `copy_context`。**

### B2 `/mcp` 挂载方式会让所有请求 500

- 现方案：`Mount("/mcp", app=mcp.streamable_http_app())`。
- 证伪（mcp 1.30.0 / starlette 1.10.0 / uvicorn 0.54.0，五个变体）：A 默认内路径 → `/mcp` 307、`/mcp/` 404；B 内路径改 `/` → 只有 `/mcp/` 200；C/E `Mount("/")` + 父 lifespan → `/mcp` 200、`/api/health` 200、`tools/call` 往返成功；D 同 C 但不跑 `session_manager.run()` → **全 500，日志无线索**。
- 根因：Starlette 不进入 Mount 子 app 的 lifespan。
- 改法：`Mount("/", app=mcp.streamable_http_app())` 放在 `/api` 路由之后；父 lifespan 里 `async with mcp.session_manager.run()`；建议 `stateless_http=True`。

### B3 `FastMCP(token_verifier=…)` 只护住一半且自带副作用

- 实测可用（无/错 token 401、对 token 200、工具可调），但：强制 `issuer_url`（等于编一个假 OAuth AS）；源码标 `# pragma: no cover`（`fastmcp/server.py:999,1031`）；401 的 `resource_metadata` 指向 404 的 PRM；**只管 `/mcp`**，`/api` 裸奔。
- 改法：约 15 行纯 ASGI 中间件罩住整个 app，`hmac.compare_digest` 比 Bearer，失败回 **403**（401 会触发 TS 客户端的 OAuth 发现流程）。

### B4 `os.replace` 之后旧连接静默读旧库（M1 必撞的幽灵 bug）

- 实测：作业落库（`os.replace`）后，旧的 `mode=ro` 连接继续读**旧 inode**，新连接读新库，**无异常、无日志**——表现为「界面刷新一下又好了」。
- 相关：`db/database.py:23-31`（mode=ro、无 WAL、`busy_timeout=5000`）；`render/service.py:461` 的读写连接在 `:173-180` 改 `word_count`。
- 改法：连接缓存键改成 `(realpath, st_ino)`；换库/作业结束时 bump epoch 并关闭连接；**禁止 WAL**（残留的 `-wal` 会被套到新库上）；读写争用靠 5s `busy_timeout`。

### B5 dsh 的 `headers` 结构（原稿写对了，但注入体要改一处）

- `headers` 必须是 `{name, value}` **数组**（`acp-index.js:245` → `entriesToRecord` 用 `for…of` + `entry.name/value`）；传对象直接 TypeError。原稿正确，保留。
- 需要改的是 server 名与工具名（见 A16）。

### B6 取消会残留 `.tmp`（每次一个）

- `extract/journal.py:351-355` tmp + `os.replace`；`db/persist.py:46,79` 写 `.name.uuid.tmp`，`:92` 在 `finally` 清；被 SIGTERM/SIGKILL 打断时 `finally` 不跑。
- 实测：target 保持完整（200003B），每次中断残留 1 个 `.tmp`。
- 改法：worker 启动时扫 `calls/**` 与项目目录的 `.*.tmp` 并清理；`_atomic_write` 补 `fsync`。

### B7 父进程死亡检测在 macOS 上不能靠 `PR_SET_PDEATHSIG`

- 实测 `hasattr(signal, "PR_SET_PDEATHSIG")` = False；父被 SIGKILL 后子进程 1s 内因 stdin 读到 `b""` 自行退出，同时 stdout 抛 BrokenPipeError。
- 改法：daemon 线程阻塞读 `sys.stdin.buffer.readline()`，`== b""` 就 `os._exit(0)`；stdout 写失败也当信号。比轮询父 PID 少一个定时器、零延迟。

## 4. C 类：待裁决（C1–C8）

每条给「矛盾是什么 / 证据 / 选项与推荐 / 影响哪一节」。推荐项标 ★。

### C1 架构主岔路：单一守护进程，还是无端口的双进程

- 矛盾：调研稿让 `plugins/story` 起一个常驻 `storydb serve`，监听 loopback 端口，同时提供 `/api` 与 `/mcp`。但本仓**从未有过入站监听**（`apps/shell/src`、`plugins/*/main.js` 里 `createServer|listen(` 零命中），host 的角色被写成枚举式「只做底座」（`docs/CONTEXT.md:17-18`、`SPEC.md:83`、`adr/0002:18`）。
- 先排除两个不算冲突的：起外部进程是 `adr/0005:29` 点名的能力，发起网络请求是 `SPEC.md:703` 的既有表述，`README.md:85-87`「不做的事」也没写「插件不做网络服务」。真正的洞只有三个：**入站监听零先例**、**host 角色是枚举式表述**、**退出/崩溃路径对常驻子进程没兜底**。
- 另一条路是压根不开端口：agent 侧由 dsh 用 stdio 拉起 `python -m storydb.mcp`（dsh 支持 stdio server，要求 `command` 是绝对路径），UI 侧由插件主模块用 stdio 拉起 worker。这条路不需要端口、token、Mount、lifespan。
- 代价：两条入口各起各的进程，**agent 发起的作业在故事窗口里看不见**，反之亦然。而第 1 问选 C（双入口）时，选项写的是「两条入口共用同一套后台任务与 Python 桥」。
- 选项：★A 保留单一守护进程（HTTP+SSE+MCP），新增 ADR-0016 明文扩张 host 角色；B 无端口双进程，放弃「共用作业队列」；C 守护进程只做 MCP，UI 走自己的 worker。
- 影响：§3 整章、§4 全部接口、§8 的 M0–M2。

### C2 进度事件怎么跨线程池传出来

- 选项：★A 模块级 `_SINK` + `set_sink()`（改动最小，worker 单作业不会串）；B 显式传参给 TaskRunner 与三个 pipeline 调用点（无全局状态、可测，但要改 storyDB 内部签名链）。
- 影响：§3.3、M0 验收。

### C3 MCP 长作业的语义（60s 硬上限之下）

- 选项：★A 写操作一律返回 `job_id`，读操作同步（契约统一，agent 少歧义）；B 写操作内联最多等 40s，超时返回 `job_id` 继续跑（小库一次拿结果，少一次往返）；C 全部同步阻塞并接受 60s 截断（等于大库必失败）。
- 影响：§4.3 工具表、§4.2 SSE。

### C4 作业事件量与总线就绪缓冲

- 矛盾：总线每目标就绪队列上限 1000、TTL 10s（`types.ts:5-8`、`bus.ts:348-372`），而一次 build 的 `call`/`phase` 事件远超 1000；窗口没就绪就丢，`Last-Event-ID` 只设计在 daemon↔main 这一段（`:187`）。
- 选项：★A 主模块把事件聚合成「每秒最多 N 条的进度快照」，窗口就绪后主动拉一次全量；B 逐事件转发 + `seq` 断线补齐；C 提高队列上限，不改架构。
- 影响：§4.2、§6.2 任务面板。

### C5 退出与孤儿

- 矛盾：宿主退出是 `dispose()` 返回后立刻 `app.exit(0)`，窗口 flush 预算 1.5s（`index.ts:536-544,549-566`、`types.ts:9`、`plugins.ts:288-312`）；而调研稿写的是 `app.before-quit` + 2s + 2s，那个时序根本跑不到。主模块崩溃即应用崩溃（`SPEC.md:355-356`、`plugins.ts:139-143`），守护进程会成孤儿。
- 选项：★A 应用退出即杀守护进程与 worker（挂 `ctx.onDispose`，守护进程靠 stdin EOF 自杀），下次冷启；B 守护进程常驻跨重启复用（`serve.json` 探活），只杀 worker——省 1–2 秒冷启，但 token 落盘、版本漂移要处理。
- 影响：§3.2 生命周期、§7 打包。

### C6 运行时体积 500MB 怎么摊

- 选项：★A 全内置（约 500MB），离线可用、无首启下载；B 全内置但复用 `imageio-ffmpeg` 自带的 ffmpeg（省 ~50MB），`ffprobe` 另议；C 视频依赖（cv2/onnxruntime/rapidocr，约 250MB）首次视频作业时下载。
- 影响：§7、M4。

### C7 跨插件窗口的归属校验

- 矛盾：`windows.open` 可跨插件开窗（`plugins.ts:411-418`），但 `list`/`focused` 只列自家（`:397-409`）；`close`/`focus` **不校验归属**——story 能关掉别人的窗口。
- 选项：A 引擎加校验（`close`/`focus` 只作用于自己创建的窗口，改 `plugins.ts` + 测试）；★B 约定 + 文档（ADR-0005 已定「安装即信任」，本地插件模型下引擎校验收益有限）。
- 影响：§3.5、附录 C。

### C8 交付治理：签名与内置插件数量

- 矛盾一：代码签名属 v1 非目标（`SPEC.md:26`、`README.md:87`、`adr/0005:23`），但调研稿 M6 把逐二进制签名/notarize 当交付。
- 矛盾二：ADR-0009 说内置插件只有两个、「周末规模」（`adr/0009:18,25`），story 会是第 5 个，带 500MB 运行时和三栏 UI，而 `SPEC.md:757-763` 的里程碑里没有它的位置。
- 选项：★A 维持 v1 非目标：M6 只交未签名包并在文档写明；ADR-0016 里说明内置插件范围扩到三个（folder/editor/markdown/agent 之外新增 story）；B 把签名与 notarize 加进 M6；C 把 story 做成可安装插件而非内置（不扩 0009）。
- 影响：§7、§8 M6、附录 C。

### C9 服务层放 storyDB 还是 storyMaker（第 4 问的前提被推翻）

- 矛盾：第 4 问选 B 时，我给的前提是「docs/11 说作业语义该由库提供」。校核显示原文正好相反：`docs/11:427` 是「长任务由**上层**处理超时」，`:11` 定义自己是纯 Python 库，`:23` 把 CLI 列进「不做」，`:1390` 要求「协议不进入领域代码」，`:1428` 仍把 progress/cancel 列为未决。也就是说 docs/11 支持把作业/超时层放在**调用方**。交付物 1 里「放 `src/storydb/serve/` 不违反 docs/11」这句也不成立：docs/11 没有 serve 概念，`src/storydb/mcp/` 是库里唯一的协议适配器。
- 选项：★A 仍放 storyDB（`src/storydb/serve/`），但把它明写成一次**契约扩张**：storyDB 仓库新增 ADR、更新 `docs/11` 的模块树与「不做 CLI」表述、把 progress/cancel 从「未决」改为「由 serve 层提供」；B 放 storyMaker 的 `plugins/story/`（TS 写 HTTP/SSE/作业表，Python 只跑子进程）——storyDB 保持纯库、完全符合 docs/11，代价是 HTTP 与作业层要用 TS 再写一遍；C 放 storyDB 但只做 stdio（不开 HTTP），端口与作业表归宿主。
- 影响：§3 整章、§7、storyDB 仓库的文档与依赖（starlette/uvicorn 需进 `[serve]` extra，而核心依赖承诺只有 jsonschema）。

### C10 审阅队列首期做什么（现设计是空功能）

- 矛盾：首期范围选了「浏览 + 任务面板 + 编排/渲染 + 审阅队列编辑」，但设计只把「缺描述 / 【待定】」设为可编辑——这两类在 7 个示例库里 **0 行**；真正占满队列的 open_relation / unpaid_foreshadow / suspicious_kind 被设计判成只读。合起来，审阅编辑首期没有一行可编辑数据。
- 选项：★A 把可编辑面换成真实存在的三类（open_relation 补关系端点、unpaid_foreshadow 标结局、suspicious_kind 改实体 kind），仍走「整次重建」语义；B 保留原设计，接受首期空转，等真实语料再补；C 首期只做浏览 + 导出队列 CSV，编辑推迟到 M5。
- 影响：§6.3、§8 M3。

## 5. 校核方法与只读保证

- 三路校核各自读源码 + 跑 PoC，未修改 `../storyDB/` 与 `storyMaker` 的任何既有文件；新增文件只有本文件与 `docs/specs/storydb-integration.md`。
- 关键 PoC 都在 `/tmp`：`cv_probe.py`（contextvar 跨线程池）、`mount_probe*.py`（五个 Mount 变体 + tools/call 往返）、`auth_probe.py`（token_verifier）、`replace_probe.py`（旧连接读旧 inode）、`stdout_probe.py`（fd 重定向）、`parent_death_probe.py`（stdin EOF）。
- 唯一没验证的是 dsh 对 `session/resume` 时 `mcpServers` 的接受度——resume 路径（`plugins/agent/main.js:425-430`）按当前设计不注入，等 PoC 再说。
