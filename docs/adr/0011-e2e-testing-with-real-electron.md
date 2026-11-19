# ADR-0011：用真实 Electron 的 e2e 取代冒烟脚本

- 状态：已接受
- 日期：2026-11-19

## 背景

在这之前，自动化只有两层：`vitest` 单测（总线、几何、文本文件、工作区、注册表、`when`）和一个 `scripts/smoke.mjs`。smoke 脚本 spawn 一个 Electron，让 shell 自己跑 `#runSmoke()`，等 stdout 里出现 `SMOKE_OK windows=… folder=… editor=… entries=… bytes=…`，超时 120s。

它验证不了这个项目最关键的东西：`plugin://` 协议下沙箱 iframe 的真实加载、插件 UI 与主进程插件之间的总线往返、窗口拖拽/缩放的指针交互、主菜单命令、重启后的会话恢复。它也只会告诉你一行字符串和「超时」，失败时没有截图、没有 trace、没有可断言的结构化结果。而 `package.json` 里的 `test:e2e` 是一条从未接通的死脚本。

窗口系统是「一堆会互相影响的运行时状态」（z 序、焦点、几何、就绪、插件会话），这些状态之间的耦合只在真实进程里成立。

## 决策

1. **e2e 起真实 Electron。** Playwright 的 `_electron.launch()` 启动 `apps/shell`，覆盖真实 `plugin://` 协议、`sandbox` iframe、主进程 `require` 插件与 IPC。测试放在根目录 `e2e/`：`support/` 放驱动与 fixture，`specs/` 按组一个文件。
2. **测试模式暴露运行时。** `STORYMAKER_TEST=1` 时主窗口以 `?test=1` 加载，`ShellRuntime.start()` 首行把实例挂到 `window.__sm`。不设这个变量时 `__sm` 不存在，产品行为不变。只暴露已公开的方法与 getter，`#` 私有字段仍然不可达。
3. **每个用例一份测试用户目录。** host 在任何 `path`／cookie 读取之前执行 `app.setPath('userData', …)`，目录来自 `STORYMAKER_USER_DATA`（用例里用 `mkdtemp`）。`workspace.json`、插件安装目录都落在临时目录里，用例之间互不污染，也不写真实用户的 profile。需要特定布局的用例直接预写一份 `workspace.json`。
4. **驱动一律走总线。** `e2e/support/driver.ts` 的 `StoryMakerApp` 用 `hub.request('test', …)` 发窗口创建/关闭/聚焦/命令，读数直接读 `window.query`、`layout.snapshot`、`store`、`workspace.json`。只有交互本身是被测对象时（拖标题栏、缩放、在插件 iframe 里输入）才驱动真实指针与键盘，帧内操作走 `page.frameLocator`。
5. **断言分层。** 主断言读结构化结果（几何、z 序、焦点、`displayState`、`dedupeKey`、错误码）；每个用例顺带一条 DOM 冒烟（窗口外壳与 iframe 标题确实在）；只有会话恢复这类用例读 `workspace.json`。
6. **e2e 取代 smoke。** 删除 `scripts/smoke.mjs`、`SMOKE` 环境变量分支、`reportSmoke` IPC 与 `#runSmoke()`。`pnpm verify` 改为 `typecheck → vitest → build → test:e2e`；e2e 跑的是构建产物（`apps/shell/package.json` 的 `main` 指向 `dist/main/index.cjs`），所以必须先 build。
7. **原生对话框在测试模式下可被替换。** Playwright 驱动不了系统的目录选择器。测试模式且 `STORYMAKER_TEST_FOLDERS` 非空时，`dialog.openFolder` 不再弹窗，而是按 `path.delimiter` 拆出的列表**循环取用**、每次调用返回下一个；`dialog.confirm` 仍弹真实窗口。这样「反复添加根目录」的用例能真实往返 `plugin:folder → main → 插件 UI`，产品逻辑一行没改。

顺带修掉一个真实竞态：iframe 的 `load` 事件可能晚于 SDK 的 `sm:ready` 到达，把刚置上的就绪状态复位且不再恢复。现在 SDK 只在收到 shell 的 `init`（`load` 之后才发）后宣布就绪，`load` 与就绪的先后变成确定的。

## 后果

正面：

- 测的是真实链路：`plugin://` 加载、跨进程 iframe 的消息往返、主进程插件、IPC、`workspace.json` 落盘。
- 失败有 Playwright 的截图、trace 与结构化断言信息，不再是一行 `SMOKE_OK`。
- 驱动与 fixture 复用，单条用例 0.4–1.4s，全套 15 条约 12s；补用例是加 spec，不是改框架。
- 只有一套门禁：`pnpm verify` 绿就是真的绿。

负面：

- e2e 比单测慢一个量级，且必须先 build。
- 只在 macOS 本地跑，仓库还没有 CI 配置；驱动保留了参数化启动入口，将来上 CI 不需要重写 fixture。
- `window.__sm` 是生产代码里的测试接缝。它只在 `?test=1` 下存在，但确实是一处「为测试而开的口子」。
- Playwright 对画布内拖拽没有现成 API，`dragWindow` 这类辅助函数要自己维护。

## 备选

- **保留 smoke 并继续扩展。** 只能在 shell 内部自测，无法从外部驱动 UI，也无法断言中间状态，扩展成本随用例数线性上升。
- **只做 headless 的总线契约测试（抽 WindowManager 出来注入 BusHub）。** 快，但绕开了 `plugin://`、沙箱 iframe、真实 IPC 与插件加载——而这几处正是最容易坏的地方。
- **WebdriverIO / Spectron。** Spectron 已停止维护；WebdriverIO 的 Electron 支持不如 Playwright 的 `_electron` 直接，且团队已有 Playwright 依赖。
