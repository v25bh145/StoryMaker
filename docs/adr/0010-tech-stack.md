# ADR-0010：技术栈

- 状态：已接受
- 日期：2026-11-18

## 背景

需要一组能同时满足这些条件的选型：单个原生窗口里的画布式窗口系统、沙箱 iframe 插件 UI、自定义 `plugin://` 协议、主进程 `require` 插件、跨平台文件监听、可测试的 E2E。

## 决策

| 层 | 选型 |
| --- | --- |
| 运行时 | Electron ≥ 32、Node ≥ 20 |
| 语言 | TypeScript 5（`strict`） |
| 包管理 | pnpm workspace |
| shell | React 18 + Vite 5 + Zustand |
| 编辑器 | CodeMirror 6 |
| 文件监听 | chokidar 3 |
| 单元测试 | Vitest |
| E2E | Playwright（`_electron`） |
| 打包 | electron-builder |

包结构：`apps/shell`、`packages/framework`、`packages/plugin-sdk`、`packages/manifest`、`plugins/folder`、`plugins/editor`。

插件 UI 侧**不绑定**框架：SDK 是普通 TS 库，插件可以用任意前端栈，页面只要求能被 `plugin://` 提供。

## 后果

正面：

- Electron 32+ 才有稳定的 `protocol.handle` 与 `sandbox` iframe 组合，正好覆盖 `plugin://` 与插件隔离。
- CodeMirror 6 无 React 依赖，editor 插件可以只依赖 SDK 与它，验证「插件不绑定框架」这条不变量。
- pnpm workspace 让内置插件以「外部插件」的同一套形状被加载，避免出现只有内置插件才有的特权路径。

负面：

- 插件作者若用 React，需要自己带打包产物；框架不提供构建脚手架（v1）。
- Electron 的版本升级绑定 Node，主进程插件会随之受影响。
- Playwright 的 Electron 支持对画布类交互（拖拽、resize）需要较多自定义辅助函数。

## 备选方案

- **原生 Web Components 写 shell**：少一层依赖，但状态管理与开发体验明显更差。
- **Vue 写 shell**：可行，但与 CodeMirror 6、现有生态的示例更多在 React 侧。
- **Electron Forge 打包**：插件与多平台产物的配置比 electron-builder 繁琐。
