# ADR-0001：serve 层是协议适配层，不是领域逻辑

- 状态：已接受
- 日期：2026-11-24

## 背景

storyDB 的公共面是九个同步函数：调用方给源文件，函数返回结果对象。这个形状对"一次性构建"足够，对"宿主里长期驻留、可监管、可取消、能被 agent 从对话里调用"不够：

- 一次 `build_text_story` 动辄几分钟，宿主需要进度与取消，而不是一个阻塞调用；
- 宿主（StoryMaker）要给 agent 一个 MCP 入口，而 MCP 的 stdio 传输与宿主的进程模型不匹配；
- 进程要能被宿主拉起、探活、复用、在宿主退出时自己消失。

这些都不是故事领域的能力。它们需要一个壳：协议转换、进程生命周期、作业账本。问题在于这层壳放在哪个仓库。

## 决策

1. **放在 storyDB 仓库**，即 `src/storydb/serve/`。理由：它要直接读 `SCHEMA_VERSION`、要复用 `storydb/mcp` 的工具定义、要按 `realpath` 管理 DB 连接与写锁；放在宿主侧会导致这些知识重复两份、并让宿主依赖 storyDB 的内部模块。
2. **它是协议适配层，不是领域逻辑**：不写 SQL、不拼 prompt、不加表/列，领域校验仍由 `api.py` 与各领域模块负责。`serve` 只做四件事：HTTP/SSE/MCP 协议、进程生命周期、作业账本（排队/取消/写锁）、状态自检。
3. **唯一允许的反向依赖是 `extract → serve.observe`**：runner 与 pipeline 在 pass 边界调用 `emit_phase/emit_call/emit_warning`。这样九个公共函数的签名与语义都不变，代价是领域代码知道"观测点存在"，但不知道谁在听。
4. **不变的是库的同步形状**：`build_text_story` 等九个函数仍是同步阻塞函数；作业语义只存在于 `serve`（一个可杀 worker 子进程 + stdout JSONL 协议），取消通过 sink 返回 `False` 在下一个 pass 边界抛 `Cancelled`。
5. **鉴权与端口**：单实例、内核分配端口、`serve.json`（0600）承载 pid/port/token；纯 ASGI Bearer 中间件罩住整个 app，失败回 403。MCP 与 `/api` 同端口：`Mount("/", app=streamable_http_app())` 放在 `/api` 路由之后，父 lifespan 里跑 `session_manager.run()`。
6. **进程寿命跟随宿主**：stdin EOF 即退出（读 fd 而不是 `sys.stdin.buffer`，避免解释器退出时死在 buffered lock 上）；退出前删掉 `serve.json`/`serve.lock`。
7. **依赖进 extra**：`[serve]` = mcp + starlette + uvicorn；核心库仍然只依赖 jsonschema，`storydb/serve/__init__.py` 只导出 `observe`，不 import starlette。

## 后果

正面：

- 宿主只面对一个进程、一个端口、一份 token；库的两个消费者（宿主 UI、对话里的 agent）共用同一份作业账本与写锁。
- 进度/取消的能力沉淀在库侧，任何宿主接进来都是一样的语义；不需要每个宿主重新实现一遍"轮询 + 杀进程"。
- 同步函数不变，既有 168 个测试与所有脚本调用不受影响。

负面：

- storyDB 多了一类"非库"的代码与一套运维语义（端口、锁、状态文件、看门狗），测试面变大（起真子进程）。
- `extract` 对 `serve.observe` 的 import 是反向依赖，虽然不是循环依赖，但需要在模块树里显式记一笔（见 `docs/11` §11 依赖方向）。
- `serve` 的接口一旦被宿主与 agent 同时依赖，改动成本高于内部模块；版本兼容要按协议对待。

## 备选

- **宿主侧自建桥**（StoryMaker 里写 Python 子进程 + HTTP）：宿主需要复刻 schema 版本、MCP 工具定义、DB 连接与写锁知识，且 storyDB 的 `work_dir`/journal 语义要在两处维护。否决。
- **只给九个函数加回调/取消参数**：签名与同步语义被破坏，所有调用方都要改；且回调跨不了 `ThreadPoolExecutor`（contextvars 在池线程读不到，见 `docs/research/storydb-integration.md` R2）。否决。
- **拆成独立的 `storydb-serve` 包**：多一个发布物与版本矩阵，而它只服务 storyDB 自己的 DB 与工具定义。暂不采用，若将来要支持非 Python 宿主再拆。
- **用 FastMCP 自带的 token_verifier 做鉴权**：会强制一个假的 OAuth 授权服务器，401 还指向不存在的 PRM，且只罩 `/mcp`。否决，改用纯 ASGI 中间件。
