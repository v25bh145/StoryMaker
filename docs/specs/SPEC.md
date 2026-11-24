# StoryMaker — Electron 应用内窗口框架设计

> 状态：设计定稿，尚未实现 · 版本 0.1 · 2026-11-18
> 配套阅读：`CONTEXT.md`（术语表）、`docs/adr/`（决策记录）

## 0. 一句话

一个 Electron 应用：**唯一的原生窗口**里运行一个自绘桌面，桌面上的每个窗口都是插件注册的**窗口类型**；窗口、顶部菜单、右键菜单全部由 manifest 注册；窗口之间只通过**消息总线**通信，控制面（创建／关闭／查询）住在主窗口的 `main` 端点。

---

## 1. 目标与非目标

### 1.1 目标

1. **注册式**：窗口类型、顶部菜单、右键菜单、命令、快捷键都是插件 manifest 里的数据，注册器只接受声明，不接受副作用式注册。
2. **可插件化**：插件是独立包，运行时可安装；插件 UI 与主进程逻辑都可贡献。
3. **任意布局**：窗口在桌面内自由移动、缩放、叠放，带边缘吸附；布局自动持久化。
4. **会话恢复**：退出或崩溃后重启，窗口、几何、叠放顺序、插件会话状态原样回来。
5. **消息驱动**：窗口之间的创建、查询、关闭、通知全部走总线；主窗口的控制面是一个可寻址端点 `main`。
6. **内置示例**：文件夹窗口（全局单例）与编辑器窗口（全局多实例）用同一套插件 API 写成，证明扩展面可用。

### 1.2 非目标（v1 明确不做）

- 原生多窗口／多显示器窗口管理（桌面永远是一个原生窗口里的一块画布）。
- 插件市场、远程安装、自动更新。
  > 代码签名与 notarize 原本也在这里；ADR-0016 把「随应用内置 python 运行时」定了下来，未签名的 500MB 包过不了 Gatekeeper，于是这两件改为 **M6 交付**（`scripts/sign-macos.mjs` + electron-builder `afterSign`）。
- 终端、Git、全局搜索。
- 编辑器自己的多文件标签（v1 不做；窗口的标签是另一层，已支持，见 `docs/specs/window-groups.md`）。
- 深色主题、国际化（CSS 变量留口，但只交付浅色中文界面）。
- 插件热重载（安装／启用／禁用后需重启）。
- 窗口最小化与任务栏（见 ADR-0004）。

---

## 2. 需求映射

| 原始需求 | 落点 |
| --- | --- |
| 窗口／右键菜单／顶部菜单注册式、可插件化 | §5 注册表与 manifest、§8 菜单 |
| 窗口支持随意布局 | §6.4 拖拽／缩放／吸附 |
| 窗口内容与布局可保存 | §7 持久化（几何 + 插件会话状态） |
| 文件夹窗口全局唯一 | §6.6 单例 |
| 编辑器窗口可多开 | §6.6 多实例 + dedupeKey |
| 窗口间消息队列 | §4 总线 |
| 主窗口控制窗口生成／删除 | §4.6 控制面 topic、§6.2 生命周期 |
| 窗口可发消息到控制窗口 | 所有窗口寻址 `main` |
| 点文件夹里的文本文件打开编辑器 | §9.1、§9.3 |

---

## 3. 总体架构

### 3.1 分层

```
┌────────────────────────── Electron 主进程（host）───────────────────────────┐
│  插件主模块 main.js（folder / editor / 第三方）  ·  plugin:// 自定义协议       │
│  原生菜单 Menu.setApplicationMenu()             ·  workspace 落盘（原子写）    │
│  插件装载器 / manifest 校验                       ·  dialog / shell 能力        │
└──────────────────────────────────▲──────────────────────────────────────────┘
                                   │ preload（contextBridge + IPC）
┌──────────────────────────────────┴──────── 主窗口（唯一 BrowserWindow）──────┐
│  shell（React + TS）                                                          │
│  桌面 · WindowManager · BusHub · 右键菜单 · 遮罩层 · 持久化客户端 · 菜单合成    │
│   ┌────────────────┐  ┌────────────────┐  ┌────────────────┐                │
│   │ 插件 iframe     │  │ 插件 iframe     │  │ 插件 iframe     │  每窗口一个     │
│   └────────────────┘  └────────────────┘  └────────────────┘                │
└──────────────────────────────────────────────────────────────────────────────┘
```

三个执行域，权限依次递减：

| 域 | 内容 | 权限 |
| --- | --- | --- |
| Electron 主进程 | 插件主模块、协议、落盘、原生菜单 | 完整 Node（安装即信任，见 ADR-0005） |
| shell 渲染层 | 桌面、窗口管理器、总线中枢、菜单渲染 | 无 Node，只能通过 preload 调用 host |
| 插件 iframe | 插件 UI | 无 Node，独立 `plugin://<id>` 源，只能通过 SDK 走总线 |

### 3.2 名词对应

- **主窗口** = 那个唯一的原生 `BrowserWindow`。
- **shell** = 主窗口里的渲染层，也就是「桌面」本身；窗口管理器与总线中枢都在这里。
- **host** = Electron 主进程，只做底座：装载插件、协议、落盘、应用原生菜单。
- **`main` 端点** = shell 里窗口管理器的总线地址，是「控制窗口」的控制面。

### 3.3 启动序列

1. host：单实例锁；读 `<userData>/plugins.json`（禁用名单）；扫描插件目录；校验 manifest；构建注册表快照。
2. host：逐个 `require` 插件主模块并 `activate(ctx)`；失败的插件标记为 `error`，不阻塞启动。
3. host：创建主窗口（`show: false`），加载 shell。
4. shell：`host.bootstrap()` 取回 `{ registry, workspace, plugins }`。
5. shell：启动 BusHub（`main` 端点就绪）→ 按 workspace 的 z 序创建窗口 → 装载 iframe。
6. shell：合成菜单模板交给 host；host `Menu.setApplicationMenu()`。
7. 主窗口 `show()`；恢复焦点窗口。

> 插件主模块在第 2 步就可能发消息给 `main`，此时 shell 还没起来。总线就绪缓冲（§4.4）会把这些消息留住，等 `main` 注册后再补投——这正是缓冲存在的理由。

### 3.4 数据流示例：点击文件打开编辑器

```
folder UI ──sdk.request('main','window.create',{typeId:'editor',params:{filePath},dedupeKey:'file:/x'})──▶ shell BusHub
  → WindowManager：校验类型 → 查 dedupeKey（已有则 focus 并返回 created:false）
  → 分配 id → 追加记录 → 挂载 iframe（plugin://editor/index.html?windowId=w7）
  → iframe SDK 握手 → 补投队列 → 回包 { id:'w7', created:true }
  → 广播 window.created 给 plugin:editor 与所有窗口
```

---

## 4. 消息总线

### 4.1 地址

| 地址 | 含义 | 谁在听 |
| --- | --- | --- |
| `main` | 控制窗口的控制面 | shell 的 WindowManager |
| `win:<id>` | 某个窗口实例的 UI | 该窗口的 iframe |
| `plugin:<id>` | 插件主模块 | host 里的插件模块 |
| `type:<typeId>` | 某类型的所有窗口 UI | 该类型全部 iframe（fan-out，仅事件） |
| `*` | 桌面上的所有窗口 UI | 全部 iframe（仅事件） |

规则：

- 请求只能发给单播地址（`main` / `win:` / `plugin:`）；发给 `type:` 或 `*` 的请求直接拒绝（`E_BROADCAST_REQUEST`）。
- 事件可发给任何地址。
- 插件主模块不接收 `type:` 广播；它按 `plugin:` 寻址，并通过生命周期事件感知自己的窗口。

### 4.2 信封

```ts
type Address = 'main' | `win:${string}` | `plugin:${string}` | `type:${string}` | '*';

interface Envelope<T = unknown> {
  id: string;                 // 全局唯一，`${from}:${seq}`
  ts: number;                 // Date.now()
  from: Address;
  to: Address;
  kind: 'request' | 'reply' | 'event';
  topic: string;              // 'window.create' | 'folder.readDir' | ...
  payload: T;
  correlationId?: string;     // kind === 'reply' 时指回请求 id
  error?: BusError;
}

interface BusError {
  code: 'E_NO_TARGET' | 'E_TIMEOUT' | 'E_TARGET_NOT_READY' | 'E_UNKNOWN_TOPIC'
      | 'E_HANDLER' | 'E_PLUGIN_DISABLED' | 'E_QUEUE_OVERFLOW' | 'E_BROADCAST_REQUEST'
      | 'E_STATE_TOO_LARGE';
  message: string;
  details?: unknown;
}
```

### 4.3 请求 / 回复 / 事件

```ts
request<T>(to: Address, topic: string, payload: unknown, opts?: { timeoutMs?: number }): Promise<T>;
emit(to: Address, topic: string, payload: unknown): void;
on(topic: string, handler: (payload: unknown, meta: { from: Address }) => void): Unsubscribe;
```

- `request` 默认超时 5000ms；超时以 `E_TIMEOUT` 拒绝。
- 只接受第一个 `reply`，迟到的回复丢弃并记日志。
- 事件不保证跨发送者顺序；同一发送者的消息按发送顺序投递（单线程分发天然保证）。
- 任何错误都以 `BusError` 形式回包，**不跨边界抛异常**。

### 4.4 就绪缓冲

每个目标维护一条内存队列：

```
状态机：unknown → ready（窗口 SDK 握手完成 / 插件 activate 完成）
```

- 目标未就绪：请求与事件入队，TTL 10s。
- 目标就绪：按入队顺序 flush。
- TTL 到期：请求回 `E_TARGET_NOT_READY`；事件丢弃并记日志。
- 队列上限 1000 条／目标；溢出回 `E_QUEUE_OVERFLOW`。
- 窗口被关闭时，其队列清空，未决请求回 `E_NO_TARGET`。

> 「队列」只在内存里，不落盘。跨重启的投递不在 v1 范围内（ADR-0006）。

### 4.5 控制面 topic（`main`）

| topic | 请求 | 回复 |
| --- | --- | --- |
| `window.create` | `{ typeId, params?, dedupeKey?, geometry?, title? }` | `{ id, created }` |
| `window.close` | `{ id, force? }` | `{ closed }` |
| `window.query` | `{ typeId?, pluginId?, dedupeKey?, params? }` | `{ windows: WindowInfo[] }` |
| `window.get` | `{ id }` | `WindowInfo` |
| `window.focus` | `{ id }` | `{}` |
| `window.maximize` / `window.restore` | `{ id }` | `{}` |
| `window.setTitle` | `{ id, title }` | `{}` |
| `window.setState` | `{ id, state }` | `{}`（主模块代窗口写会话状态时用） |
| `layout.snapshot` | `{}` | `WorkspaceSnapshot` |
| `command.execute` | `{ commandId, args? }` | `{ ok }` |
| `registry.describe` | `{}` | `{ windowTypes, commands, menus }` |
| `plugin.status` | `{}` | `{ plugins: PluginStatus[] }` |
| `app.quit` | `{}` | `{}` |

`WindowInfo`：

```ts
interface WindowInfo {
  id: string;
  typeId: string;
  pluginId: string;
  title: string;
  geometry: Rect;
  displayState: 'normal' | 'maximized';
  z: number;
  focused: boolean;
  dedupeKey?: string;
  ready: boolean;
}
```

控制面发出的事件：`window.created`、`window.closed`、`window.focused`、`window.geometry`。事件广播给 `plugin:<ownerId>` 与 `win:<id>`（自己的 UI）。

### 4.6 插件面与 UI 面

- `plugin:<id>` 的 topic 由插件自定义。插件主模块用 `ctx.handle(topic, fn)` 注册处理器；未知 topic 回 `E_UNKNOWN_TOPIC`。
- 框架保留 `command.execute` 这个 topic，用于把命令转给插件主模块。
- `win:<id>` 接收框架事件：`window.before-close`（请求，回 `{ allow }`）、`window.command`（请求，命令目标是 `focused-ui` 时）。
- 插件的 UI 也可以自定义 topic，但只能发往 `plugin:<id>`；窗口到窗口的 UI 直连不做（要经过 `main` 中转或插件主模块）。

### 4.7 总线中枢在哪

BusHub 在 **shell 渲染层**，不在 host：

- 窗口到窗口的通信是纯渲染层内存调用，不过 IPC。
- 插件主模块的收发经 preload 一层 IPC 桥（`host.bus.send` / `host.bus.onMessage`）。
- 代价：插件主模块 ↔ 插件主模块的消息要经过 shell 转一圈。可接受，且换来「控制面就是主窗口」这一与需求一致的心智模型。

---

## 5. 插件与注册表

### 5.1 插件包布局

```
<userData>/plugins/<pluginId>/
  manifest.json          # 唯一入口，见 5.2
  index.html             # 窗口 UI 入口（可多个，由 windowTypes[].entry 指定）
  assets/…               # UI 产物，全部静态
  main.js                # 可选，主进程模块（CJS）
  icon.svg               # 可选
```

- 安装 = 把目录放进 `plugins/`，重启生效。
- 启用／禁用写在 `<userData>/plugins.json`：`{ "disabled": ["some-plugin"] }`。
- 开发模式：`--plugin-dir=<path>` 追加一个只读插件目录，便于在仓库里调试。

### 5.2 manifest

```jsonc
{
  "id": "folder",                       // [a-z0-9-]{2,32}，全局唯一
  "name": "文件夹",
  "version": "1.0.0",
  "description": "树形浏览本地文件夹",
  "engines": { "framework": "^0.1.0" },  // 与 shell 的 API 版本比对，不满足则禁用并告警
  "main": "main.js",                     // 可选
  "icon": "icon.svg",
  "windowTypes": [
    {
      "id": "folder",
      "title": "文件夹",
      "entry": "index.html",
      "singleton": true,
      "resizable": true,
      "defaultSize": { "width": 320, "height": 560 },
      "minSize": { "width": 260, "height": 320 }
    }
  ],
  "commands": [
    { "id": "folder.open",   "title": "打开文件夹窗口", "target": "plugin" },
    { "id": "folder.addRoot","title": "添加文件夹…",   "target": "plugin" },
    { "id": "folder.newFile","title": "新建文件…",     "target": "plugin" },
    { "id": "folder.rename", "title": "重命名…",       "target": "plugin" },
    { "id": "folder.delete", "title": "移到废纸篓",     "target": "plugin" }
  ],
  "menus": {
    "top": [
      { "menu": "file", "command": "folder.open", "group": "20_folder", "order": 10 }
    ],
    "context": [
      { "scope": "folder.tree", "command": "folder.newFile", "group": "1_new", "order": 10,
        "when": "node.kind == 'dir' && node.writable" },
      { "scope": "folder.tree", "command": "folder.rename",  "group": "2_edit", "order": 10 },
      { "scope": "folder.tree", "command": "folder.delete",  "group": "3_danger", "order": 10,
        "when": "node.isRoot != true" }
    ]
  },
  "keybindings": [
    { "command": "folder.addRoot", "accelerator": "CmdOrCtrl+O", "when": "focus.type == 'folder'" }
  ],
  "capabilities": ["fs"]                 // 仅用于插件管理界面展示，v1 不做强制
}
```

字段约束：

- `windowTypes[].id` 全局唯一；建议 `<pluginId>.<name>`，但不强制。
- `commands[].target`：`plugin`（默认，转到 `plugin:<owner>`）、`focused-ui`（转到当前焦点窗口的 UI）、`main`（shell 内置处理）。
- `commands[].when` 可选：命令不可用时菜单项置灰（原生菜单由 shell 在重建时求值）。
- `menus.top[].menu`：`app`（仅 macOS）、`file`、`edit`、`view`、`window`、`help`，或自定义字符串（会成为新的顶级菜单，按 `group`/`order` 排）。
- `menus.context[].scope`：`desktop`、`window`、或插件自定义字符串（如 `folder.tree`）。
- `keybindings[].accelerator` 用 Electron accelerator 语法；冲突时后注册者告警并被忽略。

### 5.3 注册表构建

1. host 扫描目录 → 解析 JSON → 用同一份 schema 校验（类型、必填、id 格式）。
2. 校验冲突：重复的窗口类型 id、命令 id、快捷键。
3. 版本比对：`engines.framework` 与 shell 的 API 版本做 semver 检查，不满足则标记 `incompatible`，不加载。
4. 产出一份可序列化的 `RegistrySnapshot` 交给 shell；host 自己保留 manifest 路径与主模块引用。

**校验失败策略**：单个插件失败只禁用该插件，并在启动日志与「插件」菜单里标红；注册表冲突（两个插件声明同一个 id）时，先加载者胜出，后加载者整体禁用（避免半残状态）。

### 5.4 插件 UI 运行时

- 每个窗口一个 `<iframe>`，`src = plugin://<pluginId>/<entry>?windowId=<id>`。
- 自定义协议把 `plugin://<id>/<path>` 映射到插件目录，做路径穿越防护（`realpath` 后必须以插件目录开头）。
- iframe 属性：`sandbox="allow-scripts allow-same-origin allow-forms"`。插件源与 shell 源不同源，DOM 天生隔离；`allow-same-origin` 只是为了它自己的模块脚本、localStorage 与字体。
- 响应头带 CSP：`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'`。
- 禁止 `window.open` 与顶层导航（`webContents.setWindowOpenHandler` 拒绝；`will-navigate` 拦截）。

### 5.5 插件主模块运行时

```js
// main.js（CJS）
module.exports = {
  async activate(ctx) {
    ctx.handle('folder.readDir', async ({ path }) => { /* ... */ });
    ctx.handle('command.execute', async ({ commandId, args }) => { /* ... */ });
    ctx.windows.onCreated((info) => {});   // 只收到本插件的窗口
    ctx.windows.onClosed(({ id }) => {});
  },
  async deactivate() {}
};
```

`ctx` 提供：

| 能力 | 说明 |
| --- | --- |
| `ctx.pluginId` | 当前插件 id |
| `ctx.handle(topic, fn)` | 注册请求处理器，返回值即回复 |
| `ctx.bus.request/emit/on` | 直接使用总线（走 host 桥） |
| `ctx.windows.onCreated/onClosed` | 本插件窗口的生命周期 |
| `ctx.storage` | 插件级 KV（`<userData>/plugin-data/<id>.json`，防抖落盘） |
| `ctx.log` | 带插件前缀的日志 |

- `activate` 在创建主窗口之前调用；失败则插件禁用（`E_PLUGIN_DISABLED`）。
- 主模块运行在 Electron 主进程，拥有完整 Node 权限。**它崩溃就是应用崩溃**——这是 ADR-0005 明确接受的代价。
- 主模块异常不隔离：同步异常在 `require`/`activate` 时捕获；运行期未捕获异常只记日志，进程仍会退出。

### 5.6 插件 UI 的 SDK

插件作者把 `@storymaker/plugin-sdk` 打进自己的 UI 产物：

```ts
const sdk = await connectPlugin();          // 握手：发 hello，收 bootstrap

sdk.window.setTitle('文件夹');
sdk.window.close();
sdk.window.maximize(); sdk.window.restore();
sdk.window.getInfo(): Promise<WindowInfo>;

sdk.bus.request('plugin:folder', 'folder.readDir', { path }, { timeoutMs: 8000 });
sdk.bus.emit('main', 'folder.changed', { root });
sdk.bus.on('window.created', (info) => {});

sdk.state.get<T>();                          // 当前会话状态（恢复时即初始值）
sdk.state.set(patch);                        // 浅合并并触发防抖持久化
sdk.state.replace(next);

sdk.menu.openContext({ scope: 'folder.tree', context: { 'node.kind': 'dir' }, x, y });
sdk.context.set({ 'node.kind': 'dir' });     // 供 when 求值，右击时也可临时传

sdk.command.execute('folder.rename', { path });

sdk.onBeforeClose(async () => true);         // 返回 false 可阻止关闭；1.5s 超时视为允许

sdk.onFocus(() => {});                       // 内容区被点击／聚焦
```

握手协议（postMessage）必须校验：`event.source === iframe.contentWindow` 且 `event.origin === 'plugin://<id>'`，消息体带 `windowId` 与随机 `nonce`（shell 在 URL 上注入，SDK 回传）。

---

## 6. 窗口系统

### 6.1 数据模型

```ts
interface WindowRecord {
  id: string;                    // 'w1', 'w2', ...
  typeId: string;
  pluginId: string;
  title: string;
  geometry: Rect;                // 相对桌面的客户区坐标（含标题栏）
  restoreGeometry?: Rect;        // 最大化前的几何
  displayState: 'normal' | 'maximized';
  z: number;
  focused: boolean;
  minSize: Size;
  resizable: boolean;
  dedupeKey?: string;
  sessionState: unknown;         // 插件不透明 JSON
  ready: boolean;
}
```

### 6.2 生命周期

**创建**

1. 校验 `typeId` 存在、插件已启用。
2. 单例检查：该类型已有窗口 → `focus` 并发事件，回复 `{ id, created: false }`。
3. dedupeKey 检查：已有同 key 窗口 → 同上。
4. 分配 id；计算初始几何（见 6.3）；插入记录，`z = ++zCounter`，`ready = false`。
5. 挂载 iframe；SDK 握手后 `ready = true`，flush 队列，广播 `window.created`。

**关闭**

1. `window.close` 或标题栏按钮。
2. 若窗口 UI 注册了 `onBeforeClose`：发 `window.before-close` 请求，最多等 1500ms；返回 `allow:false` 则中止。
3. 卸载 iframe，清空该目标队列，删除记录，归一化 z。
4. 焦点交给剩余窗口里 z 最大者；广播 `window.closed`。

**焦点**

- 点击标题栏或内容区都提层：内容区的聚焦由 SDK 监听自身 `window.focus` 后发 `sdk.window.focus()` 实现（shell 看不见 iframe 内部事件）。
- `zCounter` 单调递增；超过 10^6 时整体重排为 1..N。

### 6.3 几何

- 新建窗口：从当前焦点窗口左上角偏移 28px；越界则居中；没有焦点窗口则居中。
- 最小尺寸来自 manifest；最大化 = 铺满桌面（内缩 8px），保留标题栏。
- 关闭再打开同类型窗口不记忆上次位置（会话状态里也不存），保证「新建」行为可预测。
- 桌面尺寸变化（原生窗口 resize）时：最大化窗口跟随；普通窗口夹取到可见区域。

### 6.4 拖拽、缩放、吸附

- 标题栏拖拽：`pointerdown` → 捕获 → `requestAnimationFrame` 更新；拖拽期间遮罩层盖住所有 iframe，避免指针事件被 iframe 吃掉。
- 八向缩放手柄：6px 命中区，光标形状随方向切换；同样受遮罩层保护。
- 吸附阈值 8px，候选边：
  - 桌面四边（含 8px 内缩）；
  - 其他窗口的四边；
  - 吸附发生时显示 1px 高亮参考线，松手消失。
- 吸附只影响交互，不改变数据模型：持久化仍然只有 `geometry`。
- 双击标题栏 = 最大化／还原；最大化状态下拖拽标题栏 = 还原并跟随指针。

### 6.5 叠放与焦点

- 点击窗口任意位置（标题栏或内容）→ 提到最上层并获得焦点。
- 失焦窗口不降低透明度（伤可读性），只改变阴影与边框色。
- 关闭焦点窗口后，焦点给剩余窗口里 z 最大者；没有窗口时焦点为空。

### 6.6 单例与去重

- `singleton: true`：同一 `typeId` 只允许一个实例，再次创建即聚焦。
- `dedupeKey`：调用方提供，窗口管理器按 `(typeId, dedupeKey)` 去重。约定格式 `<kind>:<value>`，例如 `file:/Users/x/a.md`。
- 两者可叠加：编辑器不是单例（可开多个不同文件），但同一文件只会有一个窗口。

### 6.7 窗口 chrome 规范

| 部位 | 规格 |
| --- | --- |
| 标题栏 | 高 34px；左内边距 12px；标题 13px、单行省略；右侧关闭 `×` 与最大化／还原 `□`／`❐` 两枚 24×24 图标按钮 |
| 圆角 | 10px；内容区 `overflow: hidden` |
| 阴影 | 聚焦 `0 12px 32px rgba(15,23,42,.22)`；失焦 `0 6px 18px rgba(15,23,42,.12)` |
| 边框 | 聚焦 1px 强调色；失焦 1px 中性色 |
| 拖拽区 | 整个标题栏（按钮除外）；`cursor: grab` / 拖拽中 `grabbing` |
| 最小化 | 无（ADR-0004） |
| 最大化 | 双击标题栏，或点最大化按钮；`Esc` 不还原 |

---

## 7. 持久化

### 7.1 文件

`<userData>/workspace.json`，原子写（先写 `workspace.json.tmp` 再 `rename`）：

```jsonc
{
  "version": 1,
  "savedAt": "2026-11-18T09:12:33.000Z",
  "zCounter": 42,
  "focusedId": "w7",
  "windows": [
    {
      "id": "w1",
      "typeId": "folder",
      "pluginId": "folder",
      "title": "文件夹",
      "geometry": { "x": 24, "y": 24, "width": 320, "height": 560 },
      "displayState": "normal",
      "z": 1,
      "dedupeKey": null,
      "sessionState": {
        "roots": ["/Users/me/project"],
        "expanded": ["/Users/me/project/src"],
        "selected": "/Users/me/project/src/index.ts"
      }
    }
  ]
}
```

保存：几何、displayState、z、typeId、pluginId、title、dedupeKey、sessionState。
不保存：iframe 内部 DOM／滚动、窗口内焦点、未保存的编辑缓冲。

### 7.2 保存时机

- 任意窗口变更（创建／关闭／移动／缩放／最大化／焦点／z／`state.set`）→ 标记脏 → 防抖 400ms → 交 host 原子写。
- host 在内存里保留最近一次快照；`before-quit` 时同步写一次最新快照（兜住最后 400ms）。
- 写失败：记日志并弹一次非阻塞提示；不阻塞退出。

### 7.3 恢复

1. host 启动时读文件，校验 `version`；解析失败或版本未知 → 原文件改名为 `workspace.<时间戳>.bak`，以空会话启动。
2. shell 按 `z` 升序创建窗口；`focusedId` 最后聚焦。
3. 插件缺失／类型不存在／`engines` 不满足 → 跳过该窗口，其余照常；启动后汇总一条提示。
4. `sessionState` 在握手时随 bootstrap 交给插件 UI；插件自行校验并降级（例如文件已被删除）。
5. 恢复过程中不自动聚焦中间窗口，避免闪烁；全部就绪后一次性聚焦。

### 7.4 会话状态契约

- 状态是**不透明 JSON**，框架只存储、不解释、不迁移（插件自己带 `stateVersion`）。
- `sdk.state.set(patch)` 浅合并；`replace` 整体替换。
- 单窗口上限 256KB（序列化后）；超限拒绝写入并回 `E_STATE_TOO_LARGE`，保留旧值。
- 未保存的编辑内容**不**持久化：编辑器在关闭／退出前必须自己拦截确认（ADR-0007）。

### 7.5 版本与迁移

- `version` 为整数；新增迁移函数 `migrate[v] = (data) => data` 链式执行。
- 迁移失败视为解析失败，走 7.3 的备份路径。
- 只允许向前迁移；读到的版本高于当前 → 备份并空启动（避免降级写坏）。

---

## 8. 菜单与命令

### 8.1 命令

- 命令是唯一的动作单元：菜单项、快捷键、窗口按钮都指向 command id。
- 解析顺序：`main`（shell 内置）→ `plugin`（发给所属插件主模块）→ `focused-ui`（发给焦点窗口 UI）。
- 命令的 `when` 不满足时：原生菜单项置灰；右键菜单项不渲染；快捷键仍会触发，但处理器必须自行校验（原生 accelerator 没有 when 语义）。

内置命令（shell 提供，不属于任何插件）：

| id | 行为 |
| --- | --- |
| `app.quit` | 退出 |
| `app.closeFocusedWindow` | 关闭焦点窗口（`CmdOrCtrl+W`） |
| `app.maximizeFocusedWindow` | 最大化／还原焦点窗口 |
| `app.plugins` | 打开插件状态对话框 |
| `app.about` | 关于 |

### 8.2 顶部菜单（原生）

- 模板由 shell 从注册表合成，变更时通过 preload 交给 host，`Menu.setApplicationMenu`。
- 顶级菜单顺序：`app`（仅 macOS）、`file`、`edit`、`view`、`window`、`help`，插件自定义菜单插在 `window` 与 `help` 之间。
- 菜单内按 `group` 字典序、`order` 数值、标题排序；`group` 变化处插分隔线。
- `edit` 与 `window` 使用 Electron role（undo/redo/cut/copy/paste/selectAll、close/zoom）。
- 重建时机：启动、焦点窗口变化、`dirty` 变化（节流 100ms）、插件状态变化。
- macOS 的 `app` 菜单固定角色；`File > 退出` 仅非 macOS。
- 动态勾选／禁用通过重建模板实现；v1 不做原生菜单项的动态标题。

### 8.3 右键菜单（DOM）

- 触发源：
  - 插件 UI 在 `contextmenu` 事件里调 `sdk.menu.openContext({ scope, context, x, y })`；
  - shell 自己的区域（桌面、标题栏、任务区）直接打开。
- shell 过滤 `menus.context`：`scope` 相等且 `when` 为真；按 `group`/`order` 排序、分组插分隔线。
- 渲染在**遮罩层**里（位于所有窗口之上），坐标做视口翻转；不遮挡时优先右下。
- 交互：↑↓ 移动、Enter 执行、Esc 关闭、点击外部关闭、滚动关闭。
- v1 只支持一级菜单与分隔线，不支持子菜单、复选、图标。
- `x/y` 用窗口客户区坐标，shell 负责换算到桌面坐标。

### 8.4 `when` 求值器

语法（共享给顶部菜单与右键菜单）：

```
expr    := or
or      := and ( '||' and )*
and     := unary ( '&&' unary )*
unary   := '!'? primary
primary := '(' expr ')' | ident ( ('==' | '!=') literal )? | literal
ident   := [A-Za-z_][A-Za-z0-9_.]*
literal := "'" ... "'" | number | true | false
```

- 未知键 = `undefined`：`==` 为假，`!=` 为真，单独出现为假；不抛错。
- 上下文键（框架提供）：`focus.type`、`focus.pluginId`、`focus.dirty`、`window.maximized`、`desktop.width`、`desktop.height`。
- 插件键由 `sdk.context.set` 提供，约定用自己的插件前缀（`folder.nodeKind`），v1 不强制隔离。
- 求值器是纯函数，单测覆盖。

### 8.5 快捷键

- 来自 `keybindings` 与内置命令；通过原生菜单的 accelerator 注册（菜单项隐藏也可用 role 承载）。
- 冲突：后注册者告警并忽略；内置命令优先级最高。
- `when` 不满足时快捷键仍触发，由命令处理器判上下文后 no-op。

---

## 9. 内置插件

### 9.1 folder（全局单例）

**UI**

- 顶部工具条：「添加文件夹」按钮、隐藏文件开关。
- 树：多根；目录优先、名称 `localeCompare` 排序；懒加载子节点；展开状态来自会话状态。
- 单击文件 = 打开编辑器；双击目录 = 展开／收起。
- 右击节点 → `sdk.menu.openContext({ scope: 'folder.tree', context })`，上下文字段：`node.kind`（`dir`/`file`）、`node.path`、`node.isRoot`、`node.writable`。

**主模块**

| topic / 命令 | 行为 |
| --- | --- |
| `folder.readDir` | 返回 `{ name, path, kind, size?, mtimeMs? }[]` |
| `folder.addRoot` | `dialog.showOpenDialog({ properties: ['openDirectory','multiSelections'] })` |
| `folder.newFile` / `folder.newDir` | 在选中目录内创建，重名则报错 |
| `folder.rename` | 校验非法字符，`fs.rename` |
| `folder.delete` | 二次确认后 `shell.trashItem` |
| `folder.reveal` | `shell.showItemInFolder` |
| `folder.copyPath` | `clipboard.writeText` |
| `command.execute` | 把菜单命令分派到上面的处理器 |

**监听**

- 每个根目录一个 `chokidar` watcher（`ignoreInitial: true`，`awaitWriteFinish` 100ms）。
- 变更合并后广播 `folder.changed` 给本插件的所有窗口 UI；UI 只刷新受影响的已展开节点。

**会话状态**

```jsonc
{ "stateVersion": 1, "roots": ["/abs/path"], "expanded": ["/abs/path/src"],
  "selected": "/abs/path/src/a.ts", "showHidden": false }
```

打开文件时传 `dedupeKey: 'file:' + realpath`。

### 9.2 editor（多实例）

**UI**

- CodeMirror 6：行号、历史、搜索、括号匹配；按扩展名挂语言包（js/ts/tsx/jsx/json/html/css/md/py/sh/yml/toml，其余纯文本）。
- 顶部只显示文件名；`dirty` 时前缀 `●`。
- 底部状态栏：完整路径、`Ln/Col`、`UTF-8`。
- `CmdOrCtrl+S` 保存；保存失败（mtime 冲突）弹选择：覆盖／重新加载／取消。

**主模块**

| topic | 行为 |
| --- | --- |
| `editor.readFile` | 返回 `{ content, mtimeMs, encoding }`；拒绝 >5MB 或二进制 |
| `editor.writeFile` | 带 `expectedMtimeMs`；不一致回 `E_CONFLICT` |
| `editor.stat` | 是否存在／mtime |

**脏状态与关闭**

- `dirty` 由 UI 计算并 `sdk.context.set({ 'focus.dirty': dirty })` 推给 shell（用于菜单置灰）。
- `onBeforeClose`：脏则弹原生确认（保存／不保存／取消）；取消则阻止关闭。
- 外部修改：watcher 监听单文件；未脏则静默重载，已脏则显示横幅「文件已被外部修改」，提供「重新加载／覆盖保存」。

**会话状态**

```jsonc
{ "stateVersion": 1, "filePath": "/abs/a.ts", "cursor": { "line": 12, "ch": 4 }, "scroll": 0 }
```

恢复时若文件不存在：窗口保留并展示错误页，状态不丢。

### 9.3 文本文件判定

打开前依次判断：

1. 扩展名在白名单内（`.txt .md .markdown .json .jsonc .js .jsx .ts .tsx .css .scss .html .htm .svg .yml .yaml .toml .ini .sh .py .rb .go .rs .java .c .h .cpp .xml .csv .log`）。
2. 大小 ≤ 5MB。
3. 前 8KB 不含 `\0`。
4. 否则提示「不支持的文件类型」，不创建窗口。

读取一律按 UTF-8；检测到 BOM 则记录并保留，写回时按原编码写。

---

## 10. 安全模型

| 层 | 措施 |
| --- | --- |
| 主窗口 | `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`；preload 只暴露白名单 API |
| 导航 | `will-navigate` 拦截、`setWindowOpenHandler` 拒绝、禁止 `webview` 标签 |
| 插件 UI | 独立 `plugin://<id>` 源、iframe sandbox、CSP、路径穿越防护、握手校验 source+origin+nonce |
| 插件主模块 | 完整 Node，**不做隔离**：安装即信任；插件管理界面展示 `capabilities` 与来源路径 |
| 会话数据 | 只存本地 `userData`；不联网 |

明确写进 ADR-0005 的风险：任何已安装插件都能读写整台机器的文件、发起网络请求、结束应用。v1 不提供签名或权限审批，安装动作本身就是信任决策。

---

## 11. 失败处理

| 故障 | 行为 |
| --- | --- |
| manifest 非法 / id 冲突 | 禁用该插件，其余正常启动；「插件」菜单标红 |
| `activate` 抛错 | 同上；该插件的窗口类型不可用 |
| 插件主模块运行期未捕获异常 | 记日志；进程可能退出（已接受的代价） |
| 插件 UI 崩溃 | iframe 显示错误占位，可关闭重开；不影响其他窗口 |
| 总线处理器抛错 | 回 `E_HANDLER`，附带 message；调用方决定是否提示 |
| 目标窗口提前关闭 | 未决请求回 `E_NO_TARGET` |
| 会话文件损坏 | 备份 + 空会话启动 |
| 插件在恢复时缺失 | 跳过对应窗口，汇总提示 |
| 状态超限 | 拒绝写入，保留旧值，界面提示一次 |

---

## 12. 测试策略

**单元（Vitest）**

- 注册表：manifest 校验、冲突检测、semver 门禁、菜单合并排序。
- `when` 求值器：优先级、未知键、比较。
- 总线：单播／广播、请求超时、就绪缓冲顺序与 TTL、队列溢出、关闭窗口清队列。
- 窗口几何：级联偏移、夹取、吸附候选、最大化还原。
- 持久化：schema 校验、迁移链、损坏备份、状态大小上限。
- 文本判定：扩展名、大小、NUL 探测。

**集成**

- 用假 iframe（`postMessage` 桩）跑通握手 → 就绪 → 请求／回复。
- 插件装载器：临时目录放合法／非法 manifest，断言启用与禁用结果。

**端到端（Playwright + Electron）**

1. 启动 → 打开文件夹窗口 → 添加根目录 → 点文件 → 编辑器窗口出现。
2. 编辑 → `Cmd+S` → 重启 → 两个窗口与内容恢复，编辑器光标恢复。
3. 拖拽窗口 → 重启 → 几何一致。
4. 右键菜单：树节点上的项随 `when` 出现／消失。
5. 单例：再次打开文件夹窗口只聚焦，不新建。
6. 关闭脏编辑器 → 弹确认 → 取消后窗口仍在。
7. 禁用插件后重启 → 对应窗口被跳过，应用正常。

**手工清单**：吸附参考线、最大化／还原、拖拽时 iframe 不吃指针、键盘导航菜单、缩放极限。

---

## 13. 里程碑

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| M0 骨架 | Electron + Vite + shell 空桌面；preload 白名单；注册表类型与校验器 | 应用能起，桌面可见，manifest 校验单测通过 |
| M1 窗口系统 | 窗口记录、创建／关闭／焦点／z、拖拽／缩放／吸附／最大化、chrome | 能开多个占位窗口并自由摆放，刷新前不丢几何 |
| M2 总线与插件运行时 | BusHub、就绪缓冲、`plugin://`、iframe 握手、SDK、插件主模块装载 | 占位插件能通过总线建窗、收发请求 |
| M3 持久化 | workspace 读写、防抖 + 退出 flush、恢复与降级 | 重启后窗口与状态恢复 |
| M4 菜单与命令 | 命令解析、原生菜单合成、DOM 右键菜单、`when` | 顶栏与右键都只由 manifest 驱动 |
| M5 内置插件 | folder + editor + chokidar + CodeMirror | 需求里的完整链路可走通 |
| M6 测试与打磨 | 单测／E2E／错误路径／打包 | 第 12 节用例全绿 |

---

## 14. 风险与未决

**风险**

1. 主进程插件异常会带走整个应用（ADR-0005 已接受）。
2. iframe 内 CodeMirror 首屏略重；大文件需要上限保护。
3. 无最小化／任务栏，窗口多时只能靠提层与吸附，可发现性差。
4. 单渲染层承载所有窗口，窗口数量增长后拖拽掉帧（先按 ≤20 窗设计）。
5. 原生菜单 accelerator 无法按 `when` 门禁，靠命令处理器兜底，可能出现「按了没反应」。

**未决（v2 候选）**

- 插件签名／来源校验／安装器 UI。
- 多显示器：再开一个原生窗口承载第二块桌面。
- 深色主题与主题注册点。
- 右键菜单子菜单、复选、图标。
- 大目录虚拟滚动与增量树。
- 插件热重载与开发服务器。
- 跨重启的消息投递（outbox/inbox）。

---

## 15. 工程结构与技术栈

```
storyMaker/
  apps/shell/                 # Electron 主进程 + preload + shell 渲染层
    src/main/                 # 插件装载、协议、workspace 落盘、原生菜单
    src/preload/              # contextBridge 白名单
    src/renderer/             # 桌面、WindowManager、BusHub、菜单、遮罩层
  packages/framework/         # 注册表、总线、窗口管理器、when、持久化客户端
  packages/plugin-sdk/        # iframe 侧 SDK
  packages/manifest/          # manifest 类型 + 校验器 + 共享类型
  plugins/folder/             # manifest + UI + main.js
  plugins/editor/             # manifest + UI + main.js
  docs/adr/                   # 决策记录
```

技术选型（ADR-0010）：

- Electron ≥ 32，Node ≥ 20，TypeScript 5，pnpm workspace。
- shell：React 18 + Vite 5 + Zustand（窗口表与 UI 状态）。
- 插件 UI：任意前端框架，构建成静态产物；内置两个插件用 React + Vite。
- 编辑器：CodeMirror 6；文件监听：chokidar 3。
- 测试：Vitest + Playwright（`_electron`）。
- 打包：electron-builder（macOS 优先，Windows/Linux 后续）。

---

## 16. 验收定义（v1 完成的判定）

1. 放一个第三方插件目录进 `<userData>/plugins/`，重启后它的窗口类型出现在菜单里并能打开。
2. 顶部菜单与右键菜单的每一项都能在某个 manifest 里找到来源；shell 里没有硬编码的业务菜单。
3. 任意摆放窗口、重启，几何与叠放顺序一致；编辑器恢复到上次文件与光标。
4. 文件夹窗口重复打开只聚焦；同一文件只开一个编辑器窗口。
5. 所有跨窗口操作（建窗、查询、关闭、通知）都能在总线日志里看到信封，且没有任何直接窗口引用。
6. 插件 UI 没有 Node 权限；插件主模块有，且这一点写在 README 与插件管理界面上。
