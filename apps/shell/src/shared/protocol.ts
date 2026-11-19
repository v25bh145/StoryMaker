import type {
  BootstrapPayload,
  DialogConfirmOptions,
  Envelope,
  NativeMenuItem,
  WindowInfo,
  WorkspaceSnapshot,
} from '@storymaker/manifest'

/** renderer ↔ host 的 IPC 通道。 */
export const CHANNELS = {
  bootstrap: 'host:bootstrap',
  workspaceSave: 'host:workspace:save',
  menuSet: 'host:menu:set',
  menuCommand: 'host:menu:command',
  pluginBus: 'host:plugin-bus',
  dialogConfirm: 'host:dialog:confirm',
  dialogMessage: 'host:dialog:message',
  openFolder: 'host:dialog:open-folder',
  reveal: 'host:reveal',
  fsTrash: 'host:fs:trash',
  quit: 'host:quit',
  flush: 'host:flush',
  flushDone: 'host:flush:done',
  windowsUpdate: 'host:windows:update',
  smoke: 'host:smoke:line',
  smokeDone: 'host:smoke:done',
} as const

export interface BootstrapResult {
  bootstrap: BootstrapPayload
  warnings: string[]
}

export interface MessageOptions {
  type?: 'info' | 'error'
  title: string
  message: string
}

/** preload 暴露给 shell 渲染层的全部能力（白名单）。 */
export interface HostApi {
  bootstrap(): Promise<BootstrapResult>
  saveWorkspace(snapshot: WorkspaceSnapshot): Promise<{ ok: boolean; error?: string }>
  setMenu(items: NativeMenuItem[]): void
  onMenuCommand(listener: (commandId: string) => void): () => void
  onPluginBus(listener: (envelope: Envelope) => void): () => void
  onPluginGone(listener: (pluginId: string) => void): () => void
  sendPluginBus(envelope: Envelope): void
  confirm(options: DialogConfirmOptions): Promise<number>
  message(options: MessageOptions): Promise<void>
  openFolder(options?: { defaultPath?: string }): Promise<string[]>
  reveal(path: string): Promise<void>
  trash(path: string): Promise<void>
  quit(): void
  onBeforeQuit(listener: () => void): () => void
  beforeQuitDone(): void
  /** 把窗口表镜像给 host，供插件主模块同步查询。 */
  updateWindows(windows: WindowInfo[]): void
  /** 冒烟测试输出一行结果；正式运行不会调用。 */
  reportSmoke(line: string): void
  reportSmokeDone(): void
}

declare global {
  interface Window {
    host: HostApi
  }
}
