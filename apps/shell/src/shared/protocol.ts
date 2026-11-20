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
  openImage: 'host:dialog:open-image',
  openFile: 'host:dialog:open-file',
  saveImage: 'host:fs:save-image',
  reveal: 'host:reveal',
  fsTrash: 'host:fs:trash',
  quit: 'host:quit',
  flush: 'host:flush',
  flushDone: 'host:flush:done',
  windowsUpdate: 'host:windows:update',
} as const

export interface BootstrapResult {
  bootstrap: BootstrapPayload
  warnings: string[]
}

export interface SaveImageInput {
  /** 粘贴进来的图片，base64（不含 data: 前缀）。 */
  data?: string
  /** 选文件得到的路径；给了它就复制进资源目录。 */
  sourcePath?: string
  extension?: string
}

export interface SavedImage {
  path: string
  url: string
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
  /** 选一张图片，取消时返回 null。 */
  openImage(options?: { defaultPath?: string }): Promise<string | null>
  /** 选文件（可多选），取消时返回空数组。 */
  openFile(options?: { defaultPath?: string; title?: string }): Promise<string[]>
  /** 把图片落到 `<userData>/resource/image/`，返回绝对路径与可渲染的 asset URL。 */
  saveImage(input: SaveImageInput): Promise<SavedImage | null>
  reveal(path: string): Promise<void>
  trash(path: string): Promise<void>
  quit(): void
  onBeforeQuit(listener: () => void): () => void
  beforeQuitDone(): void
  /** 把窗口表镜像给 host，供插件主模块同步查询。 */
  updateWindows(windows: WindowInfo[]): void
  /** 冒烟测试输出一行结果；正式运行不会调用。 */
}

declare global {
  interface Window {
    host: HostApi
  }
}
