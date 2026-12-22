import type {
  AppLocale, FontSettings,
  BootstrapPayload,
  DialogConfirmOptions,
  Envelope,
  NativeMenuItem,
  ThemeSource,
  WindowInfo,
  WorkspaceSnapshot,
} from '@storymaker/manifest'

/** renderer ↔ host 的 IPC 通道。 */
export const CHANNELS = {
  bootstrap: 'host:bootstrap',
  localeSet: 'host:settings:locale:set',
  fontGet: 'host:settings:font:get',
  fontSet: 'host:settings:font:set',
  themeGet: 'host:settings:theme:get',
  themeSet: 'host:settings:theme:set',
  workspaceSave: 'host:workspace:save',
  menuSet: 'host:menu:set',
  menuCommand: 'host:menu:command',
  pluginBus: 'host:plugin-bus',
  dialogConfirm: 'host:dialog:confirm',
  dialogMessage: 'host:dialog:message',
  openFolder: 'host:dialog:open-folder',
  openImage: 'host:dialog:open-image',
  openFile: 'host:dialog:open-file',
  saveFile: 'host:dialog:save-file',
  saveImage: 'host:fs:save-image',
  reveal: 'host:reveal',
  fsTrash: 'host:fs:trash',
  stat: 'host:fs:stat',
  quit: 'host:quit',
  quitRequest: 'host:quit:request',
  quitResponse: 'host:quit:response',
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

export interface SaveFileOptions {
  title?: string
  /** 推荐目录。 */
  defaultPath?: string
  /** 推荐文件名；和 defaultPath 拼成完整路径。 */
  defaultName?: string
}

/** 一次外部拖入：松手时拿到的路径与松手位置（桌面坐标）。 */
export interface ExternalDropPayload {
  paths: string[]
  x: number
  y: number
  /** 按住 ⌥ 拖进来：默认是复制，按住了就是移动。 */
  altKey?: boolean
}

export interface StatResult {
  path: string
  kind: 'file' | 'dir' | 'missing'
}

export interface MessageOptions {
  type?: 'info' | 'error'
  title: string
  message: string
}

/** preload 暴露给 shell 渲染层的全部能力（白名单）。 */
export interface QuitRequest {
  requestId: string
}

export interface QuitResponse {
  requestId: string
  ok: boolean
  reason?: 'cancel' | 'save-failed'
  tab?: string
}

export interface HostApi {
  bootstrap(): Promise<BootstrapResult>
  setLocale(locale: AppLocale): Promise<AppLocale>
  getFont(): Promise<FontSettings>
  setFont(font: FontSettings): Promise<FontSettings>
  getTheme(): Promise<ThemeSource>
  setTheme(theme: ThemeSource): Promise<ThemeSource>
  saveWorkspace(snapshot: WorkspaceSnapshot): Promise<{ ok: boolean; error?: string }>
  setMenu(items: NativeMenuItem[]): void
  onMenuCommand(listener: (commandId: string) => void): () => void
  onPluginBus(listener: (envelope: Envelope) => void): () => void
  onPluginGone(listener: (pluginId: string) => void): () => void
  sendPluginBus(envelope: Envelope): void
  confirm(options: DialogConfirmOptions): Promise<number>
  message(options: MessageOptions): Promise<void>
  openFolder(options?: { defaultPath?: string; title?: string; single?: boolean }): Promise<string[]>
  /** 选一张图片，取消时返回 null。 */
  openImage(options?: { defaultPath?: string }): Promise<string | null>
  /** 选文件（可多选），取消时返回空数组。 */
  openFile(options?: { defaultPath?: string; title?: string }): Promise<string[]>
  /** 选一个「另存为」的目标路径，取消时返回 null。 */
  saveFile(options?: SaveFileOptions): Promise<string | null>
  /** 把图片落到 `<userData>/resource/image/`，返回绝对路径与可渲染的 asset URL。 */
  saveImage(input: SaveImageInput): Promise<SavedImage | null>
  reveal(path: string): Promise<void>
  /** 批量看这些路径现在是什么（跟着外部拖入用：拖进来的是文件还是文件夹）。 */
  stat(paths: string[]): Promise<StatResult[]>
  /**
   * 接管窗口上的原生 drop。
   *
   * 只有浏览器已经决定把这次拖放交给 shell 时才武装——没武装就放着不管，
   * 免得把落在 chrome 上的拖放吞掉。
   */
  armExternalDrop(armed: boolean): void
  onExternalDrop(listener: (payload: ExternalDropPayload) => void): () => void
  trash(path: string): Promise<void>
  quit(): void
  onQuitRequest(listener: (payload: QuitRequest) => void): () => void
  quitResponse(payload: QuitResponse): void
  /** @deprecated 退出已改走 quit-request/quit-response。 */
  onBeforeQuit(listener: () => void): () => void
  /** @deprecated 退出已改走 quit-request/quit-response。 */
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
