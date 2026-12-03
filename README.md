# StoryMaker

一个用 Electron 写的前端框架：窗口、顶部菜单、右键菜单都是**注册式**的，扩展以**插件包**的形式在运行时安装；窗口在桌面画布上自由摆放，布局与每个窗口的会话状态自动保存、下次原样恢复；窗口之间只通过一条**内存总线**通信，控制面的地址是 `main`。

> **状态：v1 已实现。** 单元测试、类型检查、构建与 Electron 冒烟测试均可通过。设计与决策记录仍然在 `docs/specs/SPEC.md` 与 `docs/adr/` 里，代码是照着它们写的。

## 快速开始

需要 Node ≥ 20、pnpm，以及能运行 Electron 的桌面环境。macOS 上没有的话：

```bash
brew install node && npm install -g pnpm
```

然后：

```bash
pnpm install          # 安装依赖（Electron 二进制由 postinstall 下载）
pnpm run build        # 构建 main/preload、渲染层、插件 UI
pnpm start            # 启动应用
```

首次启动会自动打开一个文件夹窗口。在文件夹窗口里点「添加文件夹」把目录加进树，点文本文件就会在编辑窗口里打开它。树按需展开，一次只读一层；单层超过 500 条时先显示第一页，点「加载更多…」继续取下一页。

### 故事插件开发

StoryDB 源码在 [`plugins/story/storydb`](plugins/story/storydb/README.md)。用 Python 3.11 或更新版本创建虚拟环境并安装依赖。以下命令从仓库根目录运行：

```bash
python3 -m venv plugins/story/storydb/.venv
plugins/story/storydb/.venv/bin/python -m pip install -e './plugins/story/storydb[serve,video,dev]'
export STORYMAKER_STORY_PYTHON="$PWD/plugins/story/storydb/.venv/bin/python"
pnpm start
```

Windows PowerShell 中使用 `python` 创建虚拟环境，解释器路径为 `plugins/story/storydb/.venv/Scripts/python.exe`，用 `$env:STORYMAKER_STORY_PYTHON` 设置对应的绝对路径。

在 `plugins/story/storydb` 下用虚拟环境的 Python 运行 `python -m pytest`。`pnpm test` 和 `pnpm run test:e2e` 会自动使用同一虚拟环境运行 StoryDB 集成测试，也可通过 `STORYMAKER_TEST_STORY_PYTHON` 指定解释器。图谱、旧库迁移和镜头分页测试使用临时生成的数据库，无需下载样例或填写模型密钥。视频限流用例另需 `ffmpeg`。

## 命令

| 命令 | 作用 |
| --- | --- |
| `pnpm start` | 启动应用（需先 build） |
| `pnpm run build` | 依次构建 main/preload、shell 渲染层、插件 UI |
| `pnpm run dist` | 将已构建的应用和 Python 运行时打包为 macOS arm64 的 DMG |
| `pnpm run dist:win` | 构建 Windows x64 的 NSIS 安装包，内置 Python 和 StoryDB |
| `pnpm test` | Vitest 单元测试和 StoryDB 集成测试（首次运行前先构建插件） |
| `pnpm run typecheck` | `tsc --noEmit` |
| `pnpm run test:e2e` | Playwright 端到端测试：每个用例拉起真实 Electron（需先 `pnpm run build`） |
| `pnpm run verify` | typecheck → build → test → verify:python → e2e |

> e2e 默认在后台跑：测试模式下主窗口不显示（macOS 上激活策略为 `accessory`），不会抢前台、切 Space 或占 Dock。需要盯着窗口看时用 `STORYMAKER_TEST_SHOW=1 pnpm run test:e2e`。
>
> 没有 HMR：改完源码要 `pnpm run build`，再把应用**完全退出**（⌘Q）重新 `pnpm start`。只关窗口不会重载主进程和渲染层。
>
> 文件夹窗口关掉后，可以从菜单「窗口 → 文件夹窗口」（⌘⇧F）重新打开，不必重启应用。

## 安装包

在 Apple Silicon Mac 上，先运行 `pnpm run build` 和 `pnpm run prepare:python --download`，再运行 `pnpm run dist`。DMG 位于 `dist/StoryMaker-<版本>-arm64.dmg`。

Windows x64 打包需要 Node、pnpm 和 [uv](https://docs.astral.sh/uv/getting-started/installation/)。运行 `pnpm install` 和 `pnpm run dist:win` 后，安装包位于 `dist/StoryMaker-Setup-<版本>-x64.exe`。构建会下载并校验 Windows Python，再将 StoryDB、FFmpeg 和 Windows 依赖一起打包。安装后可以直接使用内置运行时。

macOS 和 Windows 打包默认使用仓库内的 StoryDB 源码。需要测试其他源码目录时，可用 `STORYMAKER_STORYDB_SOURCE` 覆盖。

## 结构

```text
apps/shell/                 # 主窗口：Electron main/preload + React 渲染层（桌面、窗口管理器、总线中枢、右键菜单）
packages/framework/         # 窗口模型、总线、when、几何、注册表、workspace（无 React）
packages/plugin-sdk/        # 插件 UI 侧客户端（握手、bus、state、menu、onBeforeClose）
packages/manifest/          # manifest 类型、校验、semver、常量
plugins/folder/             # 内置：文件夹窗口（main.js + ui/）
plugins/editor/             # 内置：编辑窗口（CodeMirror 6）
plugins/markdown/           # 内置：Markdown 富文本窗口（TipTap）
plugins/story/              # 内置：故事插件 Electron 集成、UI 和 StoryDB Python 包
scripts/                    # build-main.mjs、build-plugins.mjs
e2e/                        # Playwright 端到端测试（support/ 放驱动与 fixture，specs/ 按组一个文件）
docs/adr/                   # 架构决策记录
```

插件在运行时从应用内置的 `plugins/` 和 `<userData>/plugins/<id>/` 加载。开发模式使用仓库里的 `plugins/`。也可用 `--plugin-dir=<path>` 或 `STORYMAKER_PLUGIN_DIR` 指定额外目录。每个插件包包含 `manifest.json`、`main.js`（主进程侧，可用完整 Node）和构建后的 UI 入口。

## 与 SPEC 的一处偏离

SPEC §5 里插件的 UI 入口写在包根目录（`index.html`），本实现把它放在 `dist/index.html`，manifest 的 `entry` 写成 `dist/index.html`。原因是 UI 源码在 `ui/`、构建产物在 `dist/`，如果产物直接写到包根目录，会覆盖源码的 `index.html`。协议与沙箱行为不变。

## 文档

| 文件 | 内容 |
| --- | --- |
| [docs/specs/SPEC.md](docs/specs/SPEC.md) | 完整设计：架构、总线协议、manifest、窗口模型、持久化、菜单、内置插件、安全、测试、里程碑、风险 |
| [docs/CONTEXT.md](docs/CONTEXT.md) | 术语表与六条不变量。**先读这个**，它定义了后面所有文档里每个词的意思 |

## 决策记录

| ADR | 决策 |
| --- | --- |
| [0001](docs/adr/0001-in-app-window-system.md) | 窗口是应用内对象，不是原生多窗口 |
| [0002](docs/adr/0002-desktop-is-the-main-window.md) | 主窗口就是桌面，控制面住在 shell |
| [0003](docs/adr/0003-floating-layout-with-snapping.md) | 自由浮动 + 8px 吸附，布局只存几何 |
| [0004](docs/adr/0004-minimal-window-chrome.md) | 只有关闭与最大化，没有最小化与任务栏 |
| [0005](docs/adr/0005-runtime-plugins-trust-on-install.md) | 插件运行时安装，主进程模块拿完整 Node，安装即信任 |
| [0006](docs/adr/0006-in-memory-bus-with-readiness-buffer.md) | 总线在内存里：事件 + RPC + 就绪缓冲，不持久化 |
| [0007](docs/adr/0007-auto-session-restore-opaque-state.md) | 自动会话恢复，插件状态不透明，不存草稿 |
| [0008](docs/adr/0008-native-top-menu-dom-context-menu.md) | 顶部菜单原生，右键菜单自绘 |
| [0009](docs/adr/0009-builtin-plugin-scope.md) | 内置插件做到「顺手可用」，不做 IDE |
| [0010](docs/adr/0010-tech-stack.md) | 技术栈与包结构 |

## 不做的事

原生多窗口、停靠布局、命名工作区、草稿持久化、插件沙箱、多标签编辑器、全局搜索、终端、云同步。每一条在 `SPEC.md` §1.2 与对应 ADR 里都给了理由。代码签名与 notarize 原先是 v1 的非目标，自 ADR-0016 起改为 **M6 交付**（`pnpm run prepare:python` 产出运行时，`scripts/sign-macos.mjs` 逐二进制签名）。

## 许可证

StoryMaker 和随仓库提供的 StoryDB 源码采用 [GNU AGPL v3.0](LICENSE)（`AGPL-3.0-only`）。第三方依赖适用各自的许可证。
