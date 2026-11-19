/** StoryMaker 共享类型：manifest、注册表、总线、窗口、持久化。 */

export const FRAMEWORK_VERSION = '0.1.0'
export const WORKSPACE_VERSION = 1
export const MAX_SESSION_STATE_BYTES = 256 * 1024
export const MAX_PLUGIN_MESSAGE_QUEUE = 1000
export const READY_TTL_MS = 10_000
export const REQUEST_TIMEOUT_MS = 5_000
export const BEFORE_CLOSE_TIMEOUT_MS = 1_500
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

export interface WindowRecord extends WindowInfo {
  restoreGeometry?: Rect
  minSize: Size
  resizable: boolean
  sessionState: unknown
  context: Record<string, unknown>
}

export interface PersistedWindow {
  id: string
  typeId: string
  pluginId: string
  title: string
  geometry: Rect
  displayState: DisplayState
  z: number
  dedupeKey: string | null
  sessionState: unknown
  restoreGeometry?: Rect | null
}

export interface WorkspaceSnapshot {
  version: number
  savedAt?: string
  zCounter: number
  focusedId: string | null
  windows: PersistedWindow[]
}

/* ------------------------------- manifest ------------------------------- */

export type CommandTarget = 'main' | 'plugin' | 'focused-ui'

export interface WindowTypeManifest {
  id: string
  title: string
  entry: string
  singleton?: boolean
  resizable?: boolean
  defaultSize: Size
  minSize?: Size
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
  type?: 'normal' | 'separator' | 'submenu'
  role?: string
  accelerator?: string
  enabled?: boolean
  checked?: boolean
  command?: string
  submenu?: NativeMenuItem[]
}
