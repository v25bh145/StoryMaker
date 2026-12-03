# ADR-0016：storyDB 以常驻服务接入，宿主只承载进程与端口

- 状态：已接受
- 日期：2026-11-24

## 背景

要把 storyDB（Python 库，九个同步阻塞函数）接进 StoryMaker，有四股力量互相拉扯。

**第一股是形态。** storyDB 只能当库用：没有 HTTP、没有服务、没有作业概念，唯一的多进程外交面是它自己的 MCP 适配器，而那是为 agent 设计的，给不了人看的界面。桌面里的「人」和「agent」要看到同一本书的同一个中间层，就不能是两份各自跑的副本。

**第二股是所有权。** host（Electron 主进程）在本仓的角色是枚举式的：装载插件、提供协议、落盘、菜单（`docs/CONTEXT.md:17-18`、`docs/specs/SPEC.md:83`、`docs/adr/0002-desktop-is-the-main-window.md:18`）。它至今不持有任何端口——`apps/shell/src` 与 `plugins/*/main.js` 里 `createServer|listen(` 零命中。而 storyDB 的正确写法是一个常驻 Python 进程，要么由 host 内的插件监管，要么把整个应用改成客户端-服务端两极。

**第三股是崩溃与退出。** 本仓的退出是硬的：`dispose()` 返回后立刻 `app.exit(0)`，窗口 flush 只给 1.5s（`apps/shell/src/main/index.ts:536-544,549-566`、`packages/manifest/src/types.ts:9`）。插件主模块崩溃等于应用崩溃（`plugins.ts:139-143`、ADR-0005）。一个常驻子进程在这两条路径上都没有既有兜底：父进程被 SIGKILL 时它是孤儿，而没有 `PR_SET_PDEATHSIG` 的 macOS 不会替你收尸。

**第四股是范围。** ADR-0009 把内置插件定在「两个、周末规模」；ADR-0005 与 SPEC §1.2 把代码签名列为 v1 非目标。可 storyDB 要 500MB 运行时（Python + OpenCV + onnxruntime + ffmpeg），还要逐二进制签名才发得出去。这不是「顺手可用」的规模。

这四条都不能靠实现细节绕开：它们分别决定架构、契约、生命周期和交付范围，所以需要一份 ADR 一次性写明。

## 决策

1. **storyDB 以「常驻守护进程」形态接入，一篇作业表喂两个协议面。** 插件 `plugins/story` 监管一个 `storydb serve`：`/api`+SSE 给故事窗口，`/mcp` 给 agent。两条入口共享同一张作业表、同一把库写锁、同一个事件流。不采用「窗口一条链路、agent 另一条链路」——那会让同一本书出现两份状态。
2. **服务层落在 storyDB 仓（`src/storydb/serve/`），并明写为一次契约扩张。** `docs/11:427` 的原话是「长任务由上层处理超时」，`:1428` 至今把 progress/cancel 列为未决。我们把「上层」做进了库里，所以要同时新增 storyDB 侧 ADR、修订 `docs/11` 的模块树（`:1219-1232`）、「不做 CLI」（`:23,426`）、progress/cancel 状态（`:1428`）三处，并在 `pyproject.toml` 加 `[serve]` extra。不做「在本仓复制一层编排」：写锁、事件边界、只读查询都要碰 `persist`/`journal`/`schema` 的内部语义，复制一份等于随上游漂移。
3. **host 的角色扩展到「承载进程与端口」，但不扩展到路由、重试与领域语义。** 监听 loopback 由插件主模块做，端口由守护进程从内核取（`--port 0`），host 不感知也不代理。这是本仓第一次有入站监听，写在这里是为了让它成为一次**显式**的扩张，而不是永远藏在某个插件的实现里。
4. **作业跑在可杀的子进程，MCP 工具不阻塞事件循环。** 每个作业一个 `spawn`；进度由 storyDB 侧 `observe.set_sink()` 的模块级 sink 在 pass 边界发出，**不用 contextvars**——`ThreadPoolExecutor` 的池线程读不到调用方 context（实测 `submit(fn)` 得到 `<DEFAULT>`，见 `extract/pipeline_v2.py:265,267`）。MCP 的同步工具在事件循环上内联执行（`func_metadata.py:110-113`），因此工具一律改成 `async def` + 建作业即返回。
5. **MCP 注入是 per-CLI 能力位，并且要过健康门控。** dsh 支持 `session/new.mcpServers`（`acp-index.js:1219,1265`），但它的 `failOnStartupError: true`（`:235,252`）会把「服务没起来」放大成「新会话建不起来」。所以：注入前先探 `/api/health`，不健康就传 `[]` 并给一条可见提示；`session/resume` 暂不注入（dsh 是否接受，未经 PoC）；探模型用的临时会话永远传 `[]`。
6. **跨插件窗口：`open` 允许跨插件，`close`/`focus` 只操作自家窗口。** 这是约定，不是引擎改动——现在 `windows.open` 转发 `main/window.create`（`plugins.ts:411-418`），而 `close`/`focus` 不校验归属（`:397-409`）。写进约定，是因为「故事窗口打开一个草稿」必须能跨插件，而「A 插件关掉 B 的窗口」不该被默默允许。
7. **退出即杀，下次冷启，不做后台常驻。** 挂 `ctx.onDispose`，先 `POST /api/shutdown`，总预算 ~1.2s；守护进程另有 stdin EOF 自杀兜底（父进程消失 → `readline()` 返回 `b""` → `os._exit(0)`），worker 随守护进程退。落盘内容只有库文件与 `jobs/*.jsonl`，没有需要跨启动保留的内存态。
8. **运行时随应用内置，签名与 notarize 进入 M6 交付。** `resources/python` 放 python-build-standalone、依赖、ffmpeg、ffprobe（约 500MB）。这**推翻** `SPEC.md:26`、`README.md:87`、`adr/0005:23` 的「v1 不签名」——三处要一起改。理由：500MB 的嵌套二进制不过 Gatekeeper，未签名的包对外不可分发，而「随应用内置」这个决策只有在可分发时才成立。
9. **内置插件范围从「两个」扩到「story 是第五个」，且 story 明显超过「周末规模」。** ADR-0009 的表述要按这次变更更新；story 带三栏 UI、500MB 运行时、一个外部进程管理器和一条打包链。
10. **审阅编辑只开放库里真实存在的三类问题，不做「看起来通用」的编辑框架。** `v_review_queue` 的来源表只有 `T1_2_entity`/`T2_1_beat`/`T2_4_foreshadow`/`T1_7_relation`（`schema.sql:926-950`），而首期候选的「空描述 / `【待定】`」在 7 个示例库里是 0 行；真实占满队列的是 open_relation、unpaid_foreshadow、suspicious_kind。只写这三类，其余只读。

## 后果

正面：

- 人与 agent 看到的是同一个作业、同一把锁、同一个库——「双入口」不是两个功能的拼接。
- 取消是真的：作业在独立进程里，`SIGKILL` 一定生效；storyDB 的原子落库保证库文件不会留半成品。
- host 的职责边界仍然可枚举：它没有获得路由、重试、领域语义，只多了一条「插件可以监听 loopback」。
- 500MB 运行时只在打包与启动路径上付出一次成本；M1–M5 用 `STORYMAKER_STORY_PYTHON` 指本机 venv，不被打包链阻塞。
- 审阅编辑的范围小而真实，不会有「点开发现全是空功能」的界面。

负面：

- **本仓第一次有入站端口**。安全面从「只向外」变成「也向内」：token 生成、`serve.json` 的 `0600`、日志脱敏都变成必须做对的事，而不是可选项。
- **storyDB 仓被反向要求改文档与加 ADR**。决策 2 把一部分维护成本推给了上游，两边的版本要一起动，`docs/11` 的修改本身要评审。
- **退出路径变复杂**。`dispose()` 里要发 HTTP、要等进程退、还要在 1.2s 内收工；任何一步阻塞都会拖慢退出。stdin EOF 兜底是「父进程没了」的保险，不是正常路径。
- **`failOnStartupError` 的门控是每个 CLI 一份**。dsh 之外再接别的 CLI，健康检查与 `mcpServers` 形态都要重写一遍；能力位只是让这件事有地方放，不是让它消失。
- **签名进 M6 是范围变更**。证书、notarytool 凭据、逐二进制签名的验证链都要在 M6 前就位，否则里程碑直接卡死。
- StoryDB 已合入 `plugins/story/storydb`，随桌面应用一同定版。macOS 发布凭据和 agent 会话 `cwd` 仍由各自的流程配置。

## 备选

- **只做 MCP，不做故事窗口。** 放弃：人要浏览一个库就得开 SQLite 客户端；而且 agent 侧只能看到工具返回的裁剪结果，看不到全貌。
- **只做窗口，让 agent 直接读库文件。** 放弃：agent 会绕过写锁与作业表，同一本书被两个写者踩；也没有进度与取消。
- **守护进程与插件分家（两个进程各跑一份）。** 放弃：两套状态、两把锁、两个端口，正是本决策要消除的东西。
- **不起常驻服务，每次操作冷启一个 Python 进程。** 放弃：库加载与配置解析每次都要付（`import storydb` 0.13s 可忍，但解析配置、开库、健康检查不可忍），而且 MCP 侧需要长期可达的端点。
- **把 agent 循环从 dsh 收回来自己跑。** 放弃：违反 ADR-0014 的装配边界；本决策只需要给 dsh 的 `session/new` 多传一个字段。
- **把 Python 编排层写在 Node 里，用 CLI 调 storyDB。** 放弃：storyDB 没有 CLI（`docs/11:426`），只有九个函数；要在 Node 里重建作业表、取消、事件流，等于把服务层写两遍。
