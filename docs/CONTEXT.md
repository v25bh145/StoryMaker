# CONTEXT — StoryMaker 术语表

> 这份文件只定义词，不写设计细节。设计在 `SPEC.md`，决策理由在 `docs/adr/`。
> 新增术语时先问：它和已有词是不是同一个东西？

## 核心名词

**桌面（Desktop）**
主窗口里那块铺满客户区的画布。所有应用内窗口都活在它上面，坐标以它的左上角为原点。桌面不是组件库里的某个 panel，它就是整个 shell 的背景层。

**主窗口（Main Window）**
整个应用唯一的原生 `BrowserWindow`。它不是桌面上的一个窗口，它就是装桌面的那个壳。用户拖动的只是操作系统窗口，应用内的「窗口」不会离开这个原生窗口。

**shell**
主窗口里的渲染层应用（React + TS）。桌面的绘制、窗口管理器、总线中枢、右键菜单、遮罩层都在这里。shell 不 `import` 任何插件代码。

**host**
Electron 主进程。只做底座：装载插件主模块、注册 `plugin://` 协议、读写 `workspace.json`、把原生菜单挂到系统上。host 不决定窗口的创建与销毁。

**控制窗口 / `main` 端点**
总线上的地址 `main`，由 shell 的窗口管理器实现。任何窗口要建窗、关窗、查窗口，都发消息给它。它不是桌面上的一个窗口，也不是 Electron 主进程。**「控制窗口」= 主窗口的控制面。**

**窗口实例（Window Instance）**
桌面上一个真实存在的窗口，有 id（`w1`、`w2`…）、几何、z 序、所属窗口类型。它在 DOM 里是一层外壳 + 一个 iframe。

**窗口类型（Window Type）**
插件声明的一种窗口种类，例如 `folder`、`editor`。类型决定标题、默认尺寸、是否单例、UI 入口。创建窗口时传的是类型 id，不是组件。

**窗口记录（WindowRecord）**
窗口实例在窗口管理器里的那条数据。窗口的一切可持久化信息都在这里，UI 只是它的投影。

**组（Group）**
桌面上一个真实窗口的身份：它有自己的几何、叠放、焦点和活跃标签，id 形如 `g1`。一个组至少有一个标签；组里不止一个标签时，标题栏下面长出标签条。**组不是容器组件**，它是窗口在数据模型里的那一层。

**标签（Tab）**
组里的一个窗口实例，id 沿用 `w1`、`w2`……，**总线端点 `win:<id>` 指向的始终是标签**。标签带类型、标题、去重键和会话状态，但不带几何——几何属于组。插件看到的仍是「一个窗口」，它不知道自己被合进了哪个组。

**汇总关闭（Group Close）**
点组标题栏的关闭按钮时，组里有未保存内容就先问一次：取消 / 保存全部并关闭 / 不保存关闭。组里只要有一个插件没实现 `window.save`，就不提供「保存全部」。它是关组的行为，不是关标签的——单个标签的 × 从标签右键菜单走。

**布局预设（Layout Preset）**
一份完整布局的快照：每个组的位置、大小、显示状态、叠放，组内标签的组成与顺序、活跃标签。它和工作区一起存进 `workspace.json` 的 `presets`，应用时整份替换当前窗口。它不是「保存文件」——预设只记窗口怎么摆，不记窗口里的内容。

**布局历史（Layout History）**
「编辑 → 撤销/重做」里属于布局的那一半：移动、调整大小、新建、关闭、合并、拆出、应用预设各记一条快照，只记窗口怎么摆，不记窗口里的内容。焦点在文本编辑器里时先撤文本，编辑器说没得撤了才回退到布局；撤销「关闭窗口」会把窗口连同它的会话状态一起重建。

**单例（Singleton）**
`singleton: true` 的窗口类型全局只允许一个实例；再次创建只会聚焦已有窗口并返回 `created: false`。

**dedupeKey**
调用方给的去重键，格式约定 `<kind>:<value>`（如 `file:/abs/a.ts`）。同一 `(typeId, dedupeKey)` 只会有一个窗口。用来实现「同一文件只开一个编辑器窗口」。

**插件（Plugin）**
一个运行时可安装的包，可以贡献窗口类型、命令、菜单项、快捷键，也可以带一个主进程模块。插件不是「内部模块」的同义词：它必须是独立目录 + manifest。

**插件包（Plugin Package）**
`<userData>/plugins/<id>/` 下的目录，含 `manifest.json`、UI 静态资源、可选的 `main.js`。

**manifest**
插件的唯一入口，纯数据。注册器只吃 manifest，不接受副作用式注册（没有 `registerWindowType()` 这种调用）。

**插件主模块（Plugin Main Module）**
插件包里的 `main.js`，在 Electron 主进程里 `require`，拥有完整 Node 权限。它通过 `ctx.handle(topic, fn)` 响应总线请求。**它崩溃等于应用崩溃**——这是明确接受的代价。

**插件 UI**
插件包里的静态页面，跑在沙箱 iframe 里，没有 Node，只能通过 SDK 走总线。每个窗口一个 iframe，源是 `plugin://<pluginId>`。

**SDK**
`@storymaker/plugin-sdk`，插件 UI 侧的客户端。负责握手、`bus`、`state`、`menu`、`onBeforeClose`。

**注册表（Registry）**
启动时由所有 manifest 合成的只读数据结构：窗口类型、命令、顶部菜单、右键菜单、快捷键。冲突在合成时报错，运行期不再变。

**贡献点（Contribution）**
manifest 里的一条声明：一个窗口类型、一个命令、一个菜单项、一个快捷键。所有扩展都通过贡献点发生。

**命令（Command）**
唯一的动作单元，有 id、标题、`target`（`main` / `plugin` / `focused-ui`）与可选 `when`。菜单项、快捷键都指向命令 id，不直接绑函数。

**作用域（Scope）**
右键菜单的归属字符串，例如 `desktop`、`window`、`folder.tree`。插件在打开右键菜单时声明自己是谁。

**上下文键（Context Key）**
`when` 表达式里能读到的键值，例如 `focus.type`、`focus.dirty`、`node.kind`。框架提供一组，插件用 `sdk.context.set` 补充，约定带自己的插件前缀。

**when 表达式**
菜单项／命令的可用性条件，语法见 `SPEC.md` §8.4。未知键不报错，按假处理。

**总线（Bus）**
窗口、插件主模块、控制面之间唯一的通信方式。有地址、信封、请求／回复、事件。

**信封（Envelope）**
一条总线消息的完整结构：`id`、`from`、`to`、`kind`、`topic`、`payload`、`correlationId`、`error`。

**地址（Address）**
总线上的收件人：`main`、`win:<id>`、`plugin:<id>`、`type:<typeId>`、`*`。请求只能发给单播地址。

**就绪缓冲（Readiness Buffer）**
目标还没准备好时（窗口 iframe 未握手、插件未 `activate`），消息暂存在内存队列里，就绪后按序补投；TTL 10s，超时回错误。窗口的就绪信号由 SDK 在**收到 shell 的 `init` 之后**发出，所以 `load` 与就绪的先后是确定的，不会被晚到的 `load` 事件复位。

**Markdown 窗口（Markdown Window）**
`markdown` 窗口类型：同一个 `.md` 文件的**富文本**视图。它和源码编辑器是两套窗口，去重键分别是 `md:<realpath>` 与 `file:<realpath>`——同一个文件可以两边各开一个，谁先保存谁写盘，另一方靠 mtime 冲突检测（`E_CONFLICT`）发现。窗口类型不写 `launchable`，只能带 `filePath` 打开，不会出现在「窗口 → 新建窗口」里。

**富文本（Rich Text）**
文档以 ProseMirror 树存在，用户看到的是渲染后的标题、列表、表格，而不是 Markdown 记号。保存时由序列化器写回 Markdown，**因此会规范化**（列表符号、表格对齐空格、强调符写法），这是选真 WYSIWYG 的代价，不是 bug。载入文件不算一次编辑：读进来之后撤销栈是空的，第一次撤销撤的是布局而不是刚打开的内容。

**图片目录（Image Directory）**
`<userData>/resource/image/`。粘贴截图与「插入图片」都先把字节落到这里，文档里写的仍是**绝对路径**，这样换工具打开也读得懂。

**asset:// 协议**
只读的图片协议，形如 `asset://image?path=<编码后的绝对路径>`。存在原因：插件页的 CSP 是 `img-src 'self' data:` 且 `connect-src 'none'`，`file://` 读不到图片；主进程因此只把这个协议指向图片目录内部，越界路径一律 403。文档里存的不是 `asset://`，是路径——协议只是渲染时的一层转换。

**会话状态（Session State）**
插件自己决定要保存的不透明 JSON，框架只负责搬运。编辑器存文件与光标，文件夹存根目录与展开节点。

**工作区（Workspace）**
`workspace.json` 里的全部内容：窗口列表（几何、z、类型、会话状态）+ 焦点 + zCounter。**工作区 = 布局 + 每个窗口的会话状态。**

**遮罩层（Overlay）**
盖在所有窗口与 iframe 之上的一层，用于拖拽、缩放、吸附参考线和右键菜单。它解决的是「iframe 会吃掉指针事件」这个具体问题。右键菜单打开时另有一层透明遮罩：菜单外的第一次按下只收起菜单，不穿透到被盖住的窗口或插件界面。

**吸附（Snapping）**
拖拽／缩放时向桌面边缘或相邻窗口边缘对齐的交互行为，阈值 8px。它不进入数据模型，持久化的只有最终几何。

## 测试

**测试模式（Test Mode）**
`STORYMAKER_TEST=1` 启动时，主窗口以 `?test=1` 加载，`start()` 首行把 `shellRuntime` 挂到 `window.__sm` 上，供 Playwright 直接调用。这是测试接缝，不是产品特性：不设这个环境变量时 `__sm` 不存在，其余行为完全一致。

**测试用户目录（Test User Data）**
`STORYMAKER_USER_DATA` 指向的目录。host 在任何 `path`／cookie 读取之前 `app.setPath('userData', …)`，于是 `workspace.json`、插件安装目录都落在临时目录里。每个 e2e 用例各用一份（`mkdtemp`），互不污染，也不碰真实用户 profile；需要固定布局的用例预先写一份 `workspace.json` 进去。

**测试目录选择（Test Folder Picker）**
`STORYMAKER_TEST_FOLDERS`（`path.delimiter` 分隔的绝对路径）在测试模式下替换原生的「打开文件夹」对话框：`dialog.openFolder` 不弹窗，按顺序循环返回列表里的下一个目录。e2e 因此能反复走「插件 → main → 回填根目录」的完整往返；不设这个变量时仍然弹真实选择器。

**测试图片（Test Image）**
`STORYMAKER_TEST_IMAGE` 是测试模式下「插入图片」对话框的替代输入：`dialog.openImage` 不弹窗，直接返回这个路径。

**测试驱动（Test Driver）**
`e2e/support/driver.ts` 里的 `StoryMakerApp`，e2e 用例唯一的操作入口。它用 Playwright `_electron` 起真实的 Electron 进程，行为一律走总线（`hub.request('test', …)`），读数直接读 `window.query`、`layout.snapshot`、`store`；只有当交互本身是被测对象（拖标题栏、缩放、在插件 iframe 里输入）时才驱动真实指针与键盘。

## 容易被误解的词

- **「窗口」** 不是 `BrowserWindow`。整个应用只有一个 `BrowserWindow`。
- **「主窗口」** 不是桌面上的一个窗口，是装桌面的原生窗口。
- **「消息队列」** 是内存总线 + 就绪缓冲，不是持久化队列，不跨重启。
- **「保存」** 是自动会话恢复，不是用户点按钮的 Save。
- **「插件」** 是运行时可安装的第三方包，不是仓库里的一个模块。
- **「窗口」在总线上**指标签（`win:<id>`），在桌面布局上指组（`g1`）。分不清时看说的是通信还是几何。

## 不变量

1. 窗口之间不互相持有引用，只能通过总线寻址。
2. shell 不 import 插件代码；插件代码只经 `plugin://` 与 host 的 `require` 进入。
3. 插件 UI 只能通过 SDK 接触宿主；没有 `window.parent` 直连。
4. 注册只发生在启动时，运行期注册表只读。
5. 布局是「组 → 标签」两层：几何、叠放、焦点属于组，通信属于标签。没有更深的布局树，组也不能嵌套。
6. 控制权只有一份：窗口的创建与销毁由 `main` 决定，host 不参与。
