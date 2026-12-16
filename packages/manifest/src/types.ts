/** StoryMaker 共享类型：manifest、注册表、总线、窗口、持久化。 */

export const FRAMEWORK_VERSION = '0.1.0'
export const WORKSPACE_VERSION = 2
export const MAX_SESSION_STATE_BYTES = 256 * 1024
export const MAX_PLUGIN_MESSAGE_QUEUE = 1000
export const READY_TTL_MS = 10_000
export const REQUEST_TIMEOUT_MS = 5_000
export const BEFORE_CLOSE_TIMEOUT_MS = 1_500
/**
 * 需要用户操作的请求（选目录的原生对话框、关闭前的保存确认）没有固定耗时：
 * 用户翻目录翻两分钟是正常的，用 5 秒的默认超时会把它打断。给它一个很大的兜底。
 */
export const USER_INTERACTION_TIMEOUT_MS = 5 * 60_000
export const MIN_WINDOW_SIZE = { width: 220, height: 140 }
export const SNAP_THRESHOLD = 8

export type Address = 'main' | `win:${string}` | `plugin:${string}` | `type:${string}` | '*'

export type BusErrorCode =
  | 'E_NO_TARGET'
  | 'E_TIMEOUT'
  | 'E_TARGET_NOT_READY'
  | 'E_UNKNOWN_TOPIC'
  | 'E_HANDLER'
  | 'E_PLUGIN_DISABLED'
  | 'E_QUEUE_OVERFLOW'
  | 'E_BROADCAST_REQUEST'
  | 'E_STATE_TOO_LARGE'
  | 'E_CONFLICT'
  | 'E_INVALID'
  | 'E_NOT_FOUND'
  | 'E_IO'

export interface BusError {
  code: BusErrorCode
  message: string
  details?: unknown
}

export const busError = (code: BusErrorCode, message: string, details?: unknown): BusError =>
  details === undefined ? { code, message } : { code, message, details }

export interface Envelope<T = unknown> {
  id: string
  ts: number
  from: Address
  to: Address
  kind: 'request' | 'reply' | 'event'
  topic: string
  payload: T
  correlationId?: string
  error?: BusError
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface Size {
  width: number
  height: number
}

export type DisplayState = 'normal' | 'maximized'

/** 插件视角的「窗口」：标签即窗口，几何/叠放取自它所在的组。插件不需要知道组的存在。 */
export interface WindowInfo {
  id: string
  typeId: string
  pluginId: string
  title: string
  geometry: Rect
  displayState: DisplayState
  z: number
  focused: boolean
  dedupeKey?: string
  ready: boolean
}

/** 控制面看到的标签。 */
export interface WindowTabInfo {
  id: string
  typeId: string
  pluginId: string
  title: string
  dedupeKey?: string
  ready: boolean
  /** 这个标签携带的文件（由 `windowTypes[].files` 从建窗参数解析）。 */
  files?: TabFileRef[]
}

/** 控制面看到的组：几何、叠放与焦点都以组为单位。 */
export interface WindowGroupInfo {
  id: string
  geometry: Rect
  displayState: DisplayState
  z: number
  focused: boolean
  activeTabId: string
  tabs: WindowTabInfo[]
}

export interface TabRecord {
  id: string
  typeId: string
  pluginId: string
  title: string
  dedupeKey?: string
  /** 这个窗口携带的文件（由窗口类型在 manifest 里声明）。 */
  files?: TabFileRef[]
  minSize: Size
  resizable: boolean
  sessionState: unknown
  context: Record<string, unknown>
}

export interface GroupRecord {
  id: string
  geometry: Rect
  displayState: DisplayState
  z: number
  restoreGeometry?: Rect
  activeTabId: string
  recentTabIds?: string[]
  tabs: TabRecord[]
}

export interface PersistedTab {
  id: string
  typeId: string
  pluginId: string
  title: string
  dedupeKey: string | null
  sessionState: unknown
  files?: TabFileRef[]
}

export interface PersistedGroup {
  id: string
  geometry: Rect
  displayState: DisplayState
  z: number
  activeTabId: string
  recentTabIds?: string[]
  tabs: PersistedTab[]
  restoreGeometry?: Rect | null
}

/** 布局预设：一份完整的组快照，应用时整份替换当前布局。 */
export interface LayoutPreset {
  id: string
  name: string
  savedAt: string
  focusedId: string | null
  zCounter: number
  groups: PersistedGroup[]
}

export interface WorkspaceSnapshot {
  version: number
  savedAt?: string
  /** 保存时的桌面尺寸；恢复时用来把贴边/相邻关系按比例搬回新桌面。 */
  desktop?: { width: number; height: number }
  zCounter: number
  focusedId: string | null
  groups: PersistedGroup[]
  presets: LayoutPreset[]
  skillHistory?: string[]
}

/* ------------------------------- manifest ------------------------------- */

export type AppLocale = 'zh-CN' | 'en'
export type SettingsSection = 'system' | 'appearance' | 'shortcuts'

export type ThemeSource = 'light' | 'dark' | 'system'

export type CommandTarget = 'main' | 'plugin' | 'focused-ui'

export interface WindowTypeManifest {
  id: string
  title: string
  entry: string
  singleton?: boolean
  resizable?: boolean
  /**
   * 这个类型能不能不带参数打开。菜单里的「新建窗口」只列 `launchable` 为 true 的
   * 类型：像编辑器这种必须有 filePath 才能活的窗口，只能从别处带着参数开。
   */
  launchable?: boolean
  /** 在统一设置窗口中呈现的独立页面。 */
  settingsPage?: boolean
  /** 插件设置区块所在的侧边栏页面，旧插件默认加入系统。 */
  settingsSection?: SettingsSection
  /** 区块在同一设置页面中的顺序。 */
  settingsOrder?: number
  /** 拖动整个窗口时保持独立，不与其他窗口合并。 */
  standalone?: boolean
  defaultSize: Size
  minSize?: Size
  /**
   * 建窗参数里哪些键是文件路径（如 `["filePath"]`）。
   *
   * 声明过的窗口可以被「当文件拖走」：拖它的标题栏时，载荷是这几份文件而不是
   * 窗口本身。没声明的窗口拖拽仍然只影响窗口。
   */
  files?: string[]
}

/** 标签携带的文件：从建窗参数里按 `windowTypes[].files` 解析出来的。 */
export interface TabFileRef {
  path: string
  name: string
}

export interface CommandManifest {
  id: string
  title: string
  target?: CommandTarget
  when?: string
}

export interface MenuTopContribution {
  menu: string
  command: string
  group?: string
  order?: number
  when?: string
  /** 顶层菜单的显示名；同一 menu 的第一条带 label 的贡献说话，缺省回退到内置名或 menu id。 */
  label?: string
}

export interface MenuContextContribution {
  scope: string
  command: string
  group?: string
  order?: number
  when?: string
  label?: string
}

export interface KeybindingManifest {
  command: string
  accelerator: string
  when?: string
}

export interface PluginManifest {
  id: string
  name: string
  version: string
  description?: string
  engines?: { framework?: string }
  main?: string
  icon?: string
  windowTypes?: WindowTypeManifest[]
  commands?: CommandManifest[]
  menus?: { top?: MenuTopContribution[]; context?: MenuContextContribution[] }
  keybindings?: KeybindingManifest[]
  capabilities?: string[]
}

/* ------------------------------- registry ------------------------------- */

export type PluginState = 'active' | 'disabled' | 'incompatible' | 'error' | 'conflict'

export interface PluginStatus {
  id: string
  name: string
  version: string
  dir: string
  state: PluginState
  enabled: boolean
  hasMain: boolean
  capabilities: string[]
  error?: string
  mainLoaded?: boolean
}

export interface RegistryWindowType extends WindowTypeManifest {
  pluginId: string
}

export interface RegistryCommand extends CommandManifest {
  pluginId: string
}

export interface RegistryTopMenu extends MenuTopContribution {
  pluginId: string
}

export interface RegistryContextMenu extends MenuContextContribution {
  pluginId: string
}

export interface RegistryKeybinding extends KeybindingManifest {
  pluginId: string
}

export interface RegistrySnapshot {
  frameworkVersion: string
  windowTypes: RegistryWindowType[]
  commands: RegistryCommand[]
  topMenus: RegistryTopMenu[]
  contextMenus: RegistryContextMenu[]
  keybindings: RegistryKeybinding[]
  plugins: PluginStatus[]
}

export interface BootstrapPayload {
  locale: AppLocale
  appVersion: string
  releaseDate: string
  frameworkVersion: string
  registry: RegistrySnapshot
  workspace: WorkspaceSnapshot | null
  plugins: PluginStatus[]
  paths: { userData: string; plugins: string; repoPlugins: string }
  platform: string
  isPackaged: boolean
}

/* ------------------------------ host bridge ----------------------------- */

export interface DialogConfirmOptions {
  title: string
  message: string
  detail?: string
  buttons: string[]
  cancelId?: number
  defaultId?: number
}

export interface ToastPayload {
  kind: 'info' | 'error'
  message: string
}

export interface NativeMenuItem {
  id?: string
  label?: string
  type?: 'normal' | 'separator' | 'submenu' | 'checkbox'
  role?: string
  accelerator?: string
  enabled?: boolean
  checked?: boolean
  command?: string
  submenu?: NativeMenuItem[]
}
