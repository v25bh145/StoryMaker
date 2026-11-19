# Markdown 所见即所得编辑器窗口（markdown editor）

> 状态：待实现 · 2026-11-19
> 源自：需求调研（m02809）＋ 九轮逐题确认
> 新增约定：`asset://` 协议（把图片文件交给插件页面显示）；`markdown` 窗口类型
> 不改的约定：`SPEC.md` 里「编辑器」仍是源码编辑器；`CONTEXT.md` 的「组 / 标签」两层不变

## Problem Statement

现在唯一的编辑窗口是源码编辑器：`.md` 文件打开后看到的是 `##`、`**`、`| --- |` 这些记号，写作时要自己在脑子里渲染一遍。想加粗得手打星号，想插表格得数竖线，粘贴一段 markdown 只能原样粘进来。用户要的是一个**打开就是排版后样子**的写作窗口：标题是标题、列表是列表、表格是表格，`/` 能唤出命令，选中文字能直接加粗或变代码。

## Solution

新增一个插件 `plugins/markdown`，对外提供一个**新的窗口类型 `markdown`**，专门编辑 `.md / .markdown / .mkd`：

- 文件夹窗口里点这三类文件，默认打开 markdown 窗口（富文本）；右键仍可「用源码编辑器打开」，走原来的 editor。
- 编辑器内核是 TipTap 3（ProseMirror）＋ 官方 `@tiptap/markdown` 做 markdown 解析与序列化；保存时把文档序列化回 markdown 写盘。
- 支持标题、粗体/斜体/删除线/行内代码、有序/无序/任务列表、引用、代码块、链接、表格、图片、分割线、公式；**不做下划线**（markdown 没有标准写法）。
- 输入 `## `、`> `、`- `、```` ``` ````、`` `x` ``、`**x**` 等前缀即时转成格式；选中文字出现气泡工具栏；输入 `/` 弹出命令面板（块级转换 + 插入表格/图片/公式/分割线）。
- 粘贴 markdown 文本按 markdown 解析；粘贴剪贴板图片写到 `<userData>/resource/image/`，文档里用绝对路径引用。
- 保存是手动的（Cmd+S），有脏标记与关闭确认，与现有编辑器一致；同一文件可以被 markdown 窗口和源码编辑器同时打开，靠 mtime 冲突检测防抢写。

## User Stories

1. 作为作者，我想在文件夹里点一个 `.md` 文件就打开排版后的富文本窗口，而不是看到一堆 `#` 和 `*`。
2. 作为作者，我想在富文本里直接改标题、列表、引用，改完 Cmd+S 落盘，磁盘上仍是标准 markdown。
3. 作为作者，我想输入 `## ` 就把这一行变成二级标题，输入 `- ` 就变成列表，不用去点菜单。
4. 作为作者，我想选中一段文字后浮出工具栏，点一下就加粗 / 变斜体 / 变行内代码 / 加链接。
5. 作为作者，我想输入 `/` 弹出命令面板，用键盘选中「表格」「图片」「公式」并插入。
6. 作为作者，我想把一段 markdown 文本粘进来时它直接变成格式，而不是一堆星号和井号。
7. 作为作者，我想把截图直接粘进文档，图片自动存到应用的数据目录，文档里写绝对路径。
8. 作为作者，我想在文档里插表格、增删行列，保存后是标准 markdown 表格。
9. 作为作者，我想插行内公式 `$…$` 和块级公式 `$$…$$`，编辑时能看到渲染结果。
10. 作为作者，我想在文件被外部改过时，保存被拒绝并提示冲突，而不是悄悄覆盖别人的修改。
11. 作为作者，我想在窗口标题看到文件名与 `•` 脏标记，关闭脏窗口时被问一次要不要保存。
12. 作为作者，我想同一个文件既开富文本又开源码（对比/批量替换），两边各自保存、冲突有提示。
13. 作为作者，我想在 markdown 窗口里用 Cmd+S 保存，命令 ID 与编辑器一致，菜单「编辑 → 保存」也能用。
14. 作为使用者，我想 markdown 窗口和别的窗口一样可以拖动、贴合、合并成标签、存进布局预设。
15. 作为使用者，我想「窗口 → 新建窗口」里**不出现** markdown（它必须要文件参数），避免点出一个没有文件的空窗口。
16. 作为使用者，我想点开一个不是 `.md` 的文件时，仍然走原来的源码编辑器，不要被富文本吞掉。
17. 作为使用者，我想 markdown 窗口重启后恢复：文件路径、标签顺序、几何都回来，内容重新从磁盘读。
18. 作为开发者，我想富文本与 markdown 的往返有测试覆盖：打开→原样保存不丢内容，改一处→只有该处变化（允许已知的规范化）。

## Implementation Decisions

### 插件与窗口类型

- 新插件目录 `plugins/markdown`：`manifest.json`（id `markdown`，name「Markdown」）、`main.js`、`ui/`（`index.html`、`main.tsx`、`App.tsx`、`styles.css`）。
- 窗口类型：`{ id: 'markdown', title: 'Markdown', entry: 'dist/index.html', defaultSize: { width: 900, height: 700 }, minSize: { width: 420, height: 320 } }`；**不写 `launchable`**，所以「窗口 → 新建窗口」不会列它（与 editor 一致）。
- 文件类型闸门：只接受 `.md` / `.markdown` / `.mkd`（大小写不敏感）。文件夹窗口按扩展名决定 `typeId`；markdown 窗口自己在 init 时再校验一次，不符合就显示错误态而不是白屏。
- 去重键：markdown 窗口用 `md:<realpath>`，源码编辑器保持 `file:<realpath>`。两者**互不去重**，同一文件可以各开一个（mtime 冲突检测兜底）。
- 命令：`markdown.save`（focused-ui，`when: focus.type == 'markdown'`），菜单挂到「文件」与编辑器右键 scope，快捷键 `CmdOrCtrl+S`。

### 文件 IO（插件主进程）

- 主题：`markdown.readFile({ path })` → `{ path, content, size, mtimeMs }`；`markdown.writeFile({ path, content, expectedMtimeMs })`；`markdown.stat({ path })`；`markdown.watch({ path })` / `markdown.unwatch`；事件 `markdown.changed`。
- 语义照抄现有编辑器的文件 IO：超过 5MB 拒绝、内容含 0 字节视为二进制、写入走临时文件 + rename、`|mtime - expectedMtimeMs| > 2ms` 抛 `E_CONFLICT`「文件已被外部修改，保存取消」。
- 不做跨插件调用（不 request `plugin:editor`）：两份实现各自独立，避免插件之间形成隐式依赖。

### 渲染

- 依赖（根 `package.json`，插件 UI 由 Vite 打包）：`@tiptap/core`、`@tiptap/react`、`@tiptap/pm`、`@tiptap/starter-kit`、`@tiptap/extension-table`（kit）、`@tiptap/extension-image`、`@tiptap/extension-task-list`、`@tiptap/extension-task-item`、`@tiptap/extension-mathematics`（+ `katex`）、`@tiptap/extension-placeholder`、`@tiptap/suggestion`、`@tiptap/markdown`。
- 用**官方** `@tiptap/markdown`（3.x，基于 `marked`），不用社区包 `tiptap-markdown`（作者已在 README 声明停止维护、建议迁移到官方扩展）。序列化入口以包内类型定义为准（`editor.getMarkdown()` / storage 上的 markdown 管理器）。
- 代码块保留语言标记（```js），**不做语法高亮**（避免再引入 lowlight/highlight.js 的体积）。
- 数学：`@tiptap/extension-mathematics` + KaTeX；行内 `$…$`、块级 `$$…$$`；点击公式节点弹输入框改内容。
- 表格：`@tiptap/extension-table` 的 kit；插入默认 3×3 带表头；Tab/Shift+Tab 在单元格间走。

### 交互

- 斜杠菜单：`@tiptap/suggestion`（char `/`）＋ React 弹层，渲染在插件 iframe 内、按光标坐标定位；命令：标题 1–3、无序列表、有序列表、任务列表、引用、代码块、表格、分割线、图片、行内公式、块级公式；输入关键字过滤，↑↓ 选择，Enter 执行，Esc 关闭。
- 气泡工具栏：选区非空时浮出，按钮：粗体、斜体、删除线、行内代码、链接（编辑/移除）；用 `editor.view.coordsAtPos` 定位。
- 输入规则：标题 `# `–`###### `、引用 `> `、无序 `- `、有序 `1. `、代码块 ```` ``` ````、任务 `- [ ] `；行内 mark 的输入规则 TipTap 只自带行内代码，`**粗**`、`*斜*`、`~~删~~` 自己写 `markInputRule`。
- 粘贴：纯文本按 markdown 解析（官方扩展的粘贴转换选项）；HTML 由 TipTap 直接解析；图片（`image/*`）走导入流程。
- 图片：`markdown.importImage({ name, base64 })` → 写 `<userData>/resource/image/<8 位 sha1>.<ext>`，返回绝对路径；上限 10MB；同一文件重复导入命中同一 hash。菜单选文件走 `dialog.openFile`（新增 IPC，返回图片路径），粘贴走剪贴板 blob → base64。
- 图片显示：新增 `asset://` 协议（main 侧 `protocol.handle`），`asset://image?path=<urlencoded 绝对路径>`；只服务图片扩展名且文件存在；CSP 的 `img-src` 加 `asset:`。markdown 里存的始终是绝对路径，渲染时才换成 `asset://`，序列化时换回。
- 保存：手动；有改动才写；`markdown.save` → `markdown.writeFile`（带 `expectedMtimeMs`）。
- 脏标记：`sdk.setContext({ 'focus.dirty': next })` + 标题加 `•`（与编辑器一致）；`window.save` 主题同样实现（配合整组「保存全部并关闭」）。
- 关闭：`onBeforeClose` → 不脏放行；脏则三按钮「取消 / 不保存关闭 / 保存并关闭」。
- 外部修改：`markdown.watch`；文档干净时直接重载并 toast「文件已在外部更新」，脏时只 toast「文件已在外部修改，保存时会被拒绝」，不覆盖用户输入。

### 错误

- `E_CONFLICT`（复用现有码）——保存时 mtime 不匹配。
- `E_INVALID` —— 不是 markdown 扩展名 / 图片超出大小 / 路径不存在。
- 文件不存在或不可读：窗口进入错误态，显示路径与原因，不白屏。

### 测试缝

- `STORYMAKER_TEST_IMAGE`：`dialog.openFile` 在测试模式下直接返回这个路径（与 `STORYMAKER_TEST_FOLDERS` 同思路）。
- `STORYMAKER_TEST_CLIPBOARD_IMAGE`：测试模式下，粘贴图片的读取改为从该文件读（模拟剪贴板 blob），避免 e2e 造真实剪贴板。
- e2e 通过 `window.__sm` 的驱动发请求；插件内部交互（斜杠菜单、气泡工具栏、contenteditable）用 Playwright 的 `frameLocator` 直接操作，现有 `plugin://` 跨域帧已可用。

### 测试决策

- 单测（vitest，`packages/` 或插件侧纯函数）：图片路径映射（绝对路径 ↔ `asset://`）、扩展名闸门、`importImage` 的 hash/扩展名/大小校验、序列化前后 AST 等价（不比较字节）。
- e2e（Playwright，`e2e/specs/markdown-editor.spec.ts`）：
  1. 文件夹点 `.md` → 出现 `markdown` 窗口、`contenteditable` 里有 `<h2>`；点 `.txt` 仍开 editor。
  2. 编辑一段 → Cmd+S → 磁盘内容包含新文本、markdown 结构正确、窗口标题去掉 `•`。
  3. 输入 `## ` → 变成标题；输入 `- ` → 变成列表。
  4. `/` 弹出面板，选「表格」→ 文档里出现表格，保存后是 `| --- |` 表格。
  5. 粘贴 markdown 文本（走剪贴板模拟）→ 变成标题/粗体，而不是纯文本。
  6. 粘贴图片（测试缝）→ `resource/image/` 下出现文件、文档里是绝对路径 `<img>`。
  7. 外部改文件后再保存 → 被拒绝（`E_CONFLICT`）且内容没被覆盖。
  8. 关闭脏窗口 → 出现三按钮确认，取消后窗口还在。
  9. 同一个文件再用源码编辑器打开 → 两个窗口并存（按 `md:` / `file:` 两个键）。

## Out of Scope

- 下划线（无标准 markdown 写法）。
- 代码块语法高亮、图片拖拽缩放、目录/大纲面板、实时协作、导出 HTML/PDF、自动保存。
- 相对路径图片（第一版只渲染绝对路径与 `resource/image` 里的文件；相对路径保持原文本，不解析）。
- 多文件标签页——窗口标签已经由 shell 的组/标签提供，编辑器内部不再做一套。

## Further Notes

- `tiptap-markdown`（社区包）已停止维护，官方 `@tiptap/markdown` 从 3.7 起提供；两者 API 接近但不完全一样，实现时以类型定义为准。
- 序列化会做 markdown 规范化（列表符号统一 `-`、表格对齐补空格、`*斜体*` 等），这是选 B 路线已知的代价；`git diff` 里可能出现格式噪音，测试只断言 AST/内容等价，不断言字节相等。
- bundle 体积：TipTap + ProseMirror + marked + KaTeX 会让 `plugins/markdown/dist` 明显大于现有插件的 164–744KB；构建后在 README 或 ADR 里记一笔实测值。
- 窗口菜单不列 markdown（无 `launchable`），这是用户要的「只支持带文件参数开启」在 UI 层的体现；`command.execute('window.new:markdown')` 仍会创建一个没有文件参数的窗口——第一版靠窗口自己的错误态兜底，后续可在 `window.create` 里加窗口类型的参数约束。
