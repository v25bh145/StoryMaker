import { createStore } from 'zustand/vanilla'
import {
  BusHub,
  buildWorkspace,
  checkSessionState,
  attachesToEdge,
  clampRect,
  edgeLine,
  evaluateWhen,
  expandToFit,
  freeSpaceAt,
  maximizedRect,
  moveEdgeLine,
  rectContains,
  rectForNewWindow,
  rectsIntersect,
  rescaleLayout,
  resolveCreateTarget,
  snapMove,
  snapResize,
  type EdgePartner,
  type Guide,
  type ResizeEdge,
  type ResizeHandle,
  type SnapResult,
} from '@storymaker/framework'
import {
  BEFORE_CLOSE_TIMEOUT_MS,
  USER_INTERACTION_TIMEOUT_MS,
  MIN_WINDOW_SIZE,
  busError,
  type Address,
  type BootstrapPayload,
  type BusError,
  type Envelope,
  type PluginStatus,
  type Rect,
  type RegistryCommand,
  type RegistrySnapshot,
  type RegistryWindowType,
  type DisplayState,
  type LayoutPreset,
  type NativeMenuItem,
  type GroupRecord,
  type TabRecord,
  type WindowGroupInfo,
  type WindowInfo,
  type WindowTabInfo,
  type WorkspaceSnapshot,
} from '@storymaker/manifest'
import { buildNativeMenu, type WindowMenuActions } from './menu'

export const TITLEBAR_HEIGHT = 34
export const MAXIMIZE_INSET = 0
const SAVE_DEBOUNCE_MS = 400
const MENU_DEBOUNCE_MS = 100

/** 每个缩放手柄牵动哪几条边；贴合联动按边逐条处理。 */
const RESIZE_EDGES: Record<ResizeHandle, readonly ResizeEdge[]> = {
  n: ['n'],
  s: ['s'],
  e: ['e'],
  w: ['w'],
  ne: ['n', 'e'],
  nw: ['n', 'w'],
  se: ['s', 'e'],
  sw: ['s', 'w'],
}

/** 标签：内容与通信的单位，端点地址是 `win:<id>`。 */
export interface TabView extends TabRecord {
  /** 所在组的 id。 */
  groupId: string
  iframeReady: boolean
  url: string
  nonce: string
}

/** 组：几何、叠放与焦点的单位，一个组里按顺序放一列标签。 */
export interface GroupView {
  id: string
  geometry: Rect
  displayState: DisplayState
  z: number
  restoreGeometry?: Rect
  activeTabId: string
  tabIds: string[]
}

export interface MenuItemView {
  kind: 'item'
  command: string
  label: string
  enabled: boolean
  accelerator?: string
}

export interface MenuSeparatorView {
  kind: 'separator'
  id: string
}

export type ContextMenuEntry = MenuItemView | MenuSeparatorView

export interface ContextMenuState {
  x: number
  y: number
  entries: ContextMenuEntry[]
  args: Record<string, unknown>
}

export interface ToastState {
  id: number
  kind: 'info' | 'error'
  message: string
}

export interface MergeTarget {
  groupId: string
  /** 插到目标组标签列表的第几位。 */
  index: number
}

export interface DragState {
  windowId: string
  mode: 'move' | 'resize' | 'tab'
  handle: ResizeHandle | null
  /** 正在拖的标签（只有 mode === 'tab' 时有值）。 */
  tabId?: string
  /** 拖动中命中别的组标题栏时的投放落点。 */
  merge?: MergeTarget | null
}

/** 布局历史里的一条标签：只留重建窗口需要的东西，内容状态原样带走。 */
export interface LayoutTabSnapshot {
  id: string
  typeId: string
  pluginId: string
  title: string
  dedupeKey?: string
  sessionState: unknown
  context: Record<string, unknown>
  minSize: { width: number; height: number }
  resizable: boolean
}

/**
 * 布局历史里的一条：只记「窗口怎么摆」。
 *
 * 标签的 sessionState 会原样存下来，撤销「关闭窗口」时窗口回到原来的位置，
 * 里面打开的文件/文件夹也跟着回来；撤销文本编辑不在这一层。
 */
export interface LayoutSnapshot {
  label: string
  groups: GroupView[]
  tabs: LayoutTabSnapshot[]
  focusedId: string | null
  zCounter: number
}

export interface ShellState {
  phase: 'loading' | 'ready' | 'error'
  error: string | null
  bootstrap: BootstrapPayload | null
  groups: Record<string, GroupView>
  tabs: Record<string, TabView>
  /** 焦点是组级别的。 */
  focusedId: string | null
  zCounter: number
  desktop: { width: number; height: number }
  contextMenu: ContextMenuState | null
  toast: ToastState | null
  drag: DragState | null
  guides: Guide[]
  warnings: string[]
  /** 布局预设，跟工作区一起落盘。 */
  presets: LayoutPreset[]
  /** 需要用户输入文字的模态框（重命名预设用）。 */
  prompt: PromptState | null
}

export interface PromptState {
  title: string
  label: string
  value: string
}

const initialDesktop = (): { width: number; height: number } => ({
  width: Math.max(320, document.documentElement.clientWidth || window.innerWidth),
  height: Math.max(240, document.documentElement.clientHeight || window.innerHeight),
})

export const shellStore = createStore<ShellState>(() => ({
  phase: 'loading',
  error: null,
  bootstrap: null,
  groups: {},
  tabs: {},
  focusedId: null,
  zCounter: 0,
  desktop: initialDesktop(),
  contextMenu: null,
  toast: null,
  drag: null,
  guides: [],
  warnings: [],
  presets: [],
  prompt: null,
}))

interface CreateWindowInput {
  typeId: string
  params?: unknown
  dedupeKey?: string
  geometry?: Rect
  title?: string
  /** 指定并进哪个组；不传时按「去重 → 同类型归并 → 新组」解析。 */
  groupId?: string
}

interface InsertTabInput {
  id: string
  typeId: string
  pluginId: string
  title: string
  dedupeKey?: string
  sessionState: unknown
  minSize: { width: number; height: number }
  resizable: boolean
  context: Record<string, unknown>
}

interface InsertGroupInput {
  id: string
  geometry: Rect
  displayState: 'normal' | 'maximized'
  z: number
  restoreGeometry?: Rect
  tab: InsertTabInput
}

const messageOf = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error) return String((error as BusError).message)
  return String(error)
}

declare global {
  interface Window {
    /** 只在测试模式（?test=1）下定义：e2e 驱动通过它发信封、读快照。 */
    __sm?: ShellRuntime
  }
}

export class ShellRuntime {
  readonly store = shellStore
  #hub: BusHub | null = null
  #bootstrap: BootstrapPayload | null = null
  #registry: RegistrySnapshot | null = null
  #typeMap = new Map<string, RegistryWindowType>()
  #commandMap = new Map<string, RegistryCommand>()
  #z = 0
  #seq = 0
  #gseq = 0
  /** 布局撤销/重做栈；只放窗口怎么摆，不放标签内容。 */
  #undoStack: LayoutSnapshot[] = []
  #redoStack: LayoutSnapshot[] = []
  /** 拖动/拉伸开始前的布局，松手时只有真的动了才入栈。 */
  #pendingInteraction: LayoutSnapshot | null = null
  /** 启动阶段（恢复会话、开默认窗口）不算用户操作，不进历史。 */
  #historyEnabled = false
  #saveTimer: ReturnType<typeof setTimeout> | null = null
  #menuTimer: ReturnType<typeof setTimeout> | null = null
  #toastTimer: ReturnType<typeof setTimeout> | null = null
  #frames = new Map<string, HTMLIFrameElement>()
  #initSent = new Set<string>()
  #loaded = new Set<string>()
  #saveErrorShown = false
  #disposed = false

  get hub(): BusHub {
    if (!this.#hub) throw new Error('总线尚未初始化')
    return this.#hub
  }

  get registry(): RegistrySnapshot {
    if (!this.#registry) throw new Error('注册表尚未初始化')
    return this.#registry
  }

  get bootstrap(): BootstrapPayload {
    if (!this.#bootstrap) throw new Error('bootstrap 尚未完成')
    return this.#bootstrap
  }

  async start(): Promise<void> {
    if (new URLSearchParams(window.location.search).get('test') === '1') {
      window.__sm = this
    }
    try {
      const { bootstrap, warnings } = await window.host.bootstrap()
      this.#bootstrap = bootstrap
      this.#registry = bootstrap.registry
      this.#typeMap = new Map(bootstrap.registry.windowTypes.map((type) => [type.id, type]))
      this.#commandMap = new Map(bootstrap.registry.commands.map((command) => [command.id, command]))
      this.store.setState({
        bootstrap,
        warnings,
      })

      this.#setupBus()
      this.#setupDom()

      const restored = this.#restoreWorkspace(bootstrap.workspace)
      if (!restored) {
        const folder = this.#typeMap.get('folder')
        if (folder) {
          const { id } = await this.createWindow({ typeId: 'folder' }, { silent: true })
          this.focusWindow(id)
        }
      }

      this.#historyEnabled = true
      this.rebuildMenu()
      this.store.setState({ phase: 'ready' })
      this.scheduleSave()
    } catch (error) {
      this.store.setState({ phase: 'error', error: messageOf(error) })
    }
  }

  /* -------------------------------- 总线 -------------------------------- */

  #setupBus(): void {
    const hub = new BusHub({
      broadcastTargets: (to) => this.#broadcastTargets(to),
      onEnvelope: (envelope, phase) => {
        if (phase === 'drop') console.warn('[bus drop]', envelope.topic, envelope.to, envelope.error)
      },
    })
    this.#hub = hub

    for (const plugin of this.registry.plugins) {
      if (!plugin.enabled) continue
      hub.registerEndpoint(
        `plugin:${plugin.id}`,
        (envelope) => window.host.sendPluginBus(envelope),
        { ready: true },
      )
    }

    hub.handle('main', 'window.create', async (payload) =>
      this.createWindow(payload as CreateWindowInput),
    )
    hub.handle('main', 'window.close', async (payload) => {
      const { id, force } = payload as { id: string; force?: boolean }
      await this.closeWindow(id, force === true)
      return { closed: true }
    })
    hub.handle('main', 'window.query', async (payload) => this.queryWindows(payload ?? {}))
    hub.handle('main', 'window.get', async (payload) => {
      const { id } = payload as { id: string }
      const group = this.resolveGroup(id)
      return group ? this.#groupInfo(group) : null
    })
    hub.handle('main', 'window.focus', async (payload) => {
      const { id } = payload as { id: string }
      this.focusWindow(id)
      return { focused: true }
    })
    hub.handle('main', 'window.maximize', async (payload) => {
      const { id } = payload as { id?: string }
      this.maximizeWindow(id ?? this.store.getState().focusedId)
      return { maximized: true }
    })
    hub.handle('main', 'window.restore', async (payload) => {
      const { id } = payload as { id?: string }
      this.restoreWindow(id ?? this.store.getState().focusedId)
      return { maximized: false }
    })
    hub.handle('main', 'window.setTitle', async (payload) => {
      const { id, title } = payload as { id: string; title: string }
      if (typeof title === 'string' && title.length > 0) this.setTitle(id, title)
      return { ok: true }
    })
    hub.handle('main', 'window.setState', async (payload) => {
      const { id, state } = payload as { id: string; state: unknown }
      const check = checkSessionState(state)
      if (!check.ok) throw busError('E_STATE_TOO_LARGE', check.error ?? '会话状态过大')
      this.patchTab(id, { sessionState: state })
      this.scheduleSave()
      return { ok: true }
    })
    hub.handle('main', 'layout.snapshot', async () => this.snapshot())
    hub.handle('main', 'layout.presets.list', async () => this.presets)
    hub.handle('main', 'layout.presets.save', async () => this.savePreset())
    hub.handle('main', 'layout.presets.apply', async (payload) => {
      const { id } = (payload ?? {}) as { id?: string }
      return { applied: id ? await this.applyPreset(id) : false }
    })
    hub.handle('main', 'layout.presets.rename', async (payload) => {
      const { id, name } = (payload ?? {}) as { id?: string; name?: string }
      return { renamed: Boolean(id && name && this.renamePreset(id, name)) }
    })
    hub.handle('main', 'layout.presets.delete', async (payload) => {
      const { id } = (payload ?? {}) as { id?: string }
      return { deleted: Boolean(id && this.deletePreset(id)) }
    })
    hub.handle('main', 'command.execute', async (payload) => {
      const { commandId, args } = payload as { commandId: string; args?: Record<string, unknown> }
      await this.dispatchCommand(commandId, args)
      return { ok: true }
    })
    hub.handle('main', 'registry.describe', async () => this.registry)
    hub.handle('main', 'plugin.status', async () => this.registry.plugins)
    hub.handle('main', 'app.quit', async () => {
      window.host.quit()
      return { ok: true }
    })
    hub.handle('main', 'dialog.confirm', async (payload) =>
      window.host.confirm(payload as Parameters<typeof window.host.confirm>[0]),
    )
    hub.handle('main', 'dialog.message', async (payload) => {
      await window.host.message(payload as Parameters<typeof window.host.message>[0])
      return { ok: true }
    })
    hub.handle('main', 'dialog.openFolder', async (payload) => {
      const options = (payload ?? {}) as { defaultPath?: string }
      return window.host.openFolder(options)
    })
    hub.handle('main', 'dialog.openImage', async (payload) => {
      const options = (payload ?? {}) as { defaultPath?: string }
      return window.host.openImage(options)
    })
    hub.handle('main', 'dialog.openFile', async (payload) => {
      const options = (payload ?? {}) as { defaultPath?: string; title?: string }
      return window.host.openFile(options)
    })
    hub.handle('main', 'fs.saveImage', async (payload) => {
      const input = (payload ?? {}) as { data?: string; sourcePath?: string; extension?: string }
      const saved = await window.host.saveImage(input)
      if (!saved) throw busError('E_INVALID', '图片无法保存（格式不支持或文件过大）')
      return saved
    })
    hub.handle('main', 'fs.trash', async (payload) => {
      const { path } = (payload ?? {}) as { path?: string }
      if (!path) throw busError('E_INVALID', '缺少 path')
      await window.host.trash(path)
      return { ok: true }
    })
    hub.handle('main', 'fs.reveal', async (payload) => {
      const { path } = (payload ?? {}) as { path?: string }
      if (!path) throw busError('E_INVALID', '缺少 path')
      await window.host.reveal(path)
      return { ok: true }
    })

    window.host.onPluginBus((envelope) => this.hub.receive(envelope))
    window.host.onMenuCommand((commandId) => {
      void this.dispatchCommand(commandId).catch((error) => this.toast('error', messageOf(error)))
    })
    window.host.onBeforeQuit(() => {
      void this.flush()
    })
  }

  #broadcastTargets(to: string): Address[] {
    if (to === '*') {
      return this.registry.plugins
        .filter((plugin) => plugin.enabled)
        .map((plugin) => `plugin:${plugin.id}` as Address)
    }
    if (!to.startsWith('type:')) return []
    const typeId = to.slice('type:'.length)
    const type = this.#typeMap.get(typeId)
    return type ? [`plugin:${type.pluginId}`] : []
  }

  #setupDom(): void {
    window.addEventListener('message', (event) => this.#onFrameMessage(event))
    window.addEventListener('resize', () => this.#onDesktopResize())
  }

  /* -------------------------------- 窗口 -------------------------------- */

  getGroup(id: string): GroupView | undefined {
    return this.store.getState().groups[id]
  }

  getTab(id: string): TabView | undefined {
    return this.store.getState().tabs[id]
  }

  /** 组 id 优先；拿标签 id 也能找到它所在的组（插件只知道自己标签的 id）。 */
  resolveGroup(id: string): GroupView | null {
    const state = this.store.getState()
    if (state.groups[id]) return state.groups[id]!
    const tab = state.tabs[id]
    return tab ? state.groups[tab.groupId] ?? null : null
  }

  resolveTab(id: string): TabView | null {
    const state = this.store.getState()
    const direct = state.tabs[id]
    if (direct) return direct
    const group = state.groups[id]
    return group ? state.tabs[group.activeTabId] ?? null : null
  }

  tabsOf(group: GroupView): TabView[] {
    const { tabs } = this.store.getState()
    return group.tabIds
      .map((id) => tabs[id])
      .filter((tab): tab is TabView => Boolean(tab))
  }

  activeTab(group: GroupView): TabView | null {
    return this.store.getState().tabs[group.activeTabId] ?? null
  }

  focusedGroup(): GroupView | null {
    const { focusedId, groups } = this.store.getState()
    return focusedId ? groups[focusedId] ?? null : null
  }

  /** 插件视角的当前窗口：焦点组的活跃标签。 */
  focusedWindow(): TabView | null {
    const group = this.focusedGroup()
    return group ? this.activeTab(group) : null
  }

  #tabInfo(tab: TabView): WindowTabInfo {
    return {
      id: tab.id,
      typeId: tab.typeId,
      pluginId: tab.pluginId,
      title: tab.title,
      dedupeKey: tab.dedupeKey,
      ready: tab.iframeReady,
    }
  }

  #groupInfo(group: GroupView): WindowGroupInfo {
    return {
      id: group.id,
      geometry: group.geometry,
      displayState: group.displayState,
      z: group.z,
      focused: this.store.getState().focusedId === group.id,
      activeTabId: group.activeTabId,
      tabs: this.tabsOf(group).map((tab) => this.#tabInfo(tab)),
    }
  }

  /** 插件视角的窗口信息：几何与叠放取自标签所在的组。 */
  #windowInfo(tab: TabView): WindowInfo {
    const state = this.store.getState()
    const group = state.groups[tab.groupId]
    return {
      id: tab.id,
      typeId: tab.typeId,
      pluginId: tab.pluginId,
      title: tab.title,
      geometry: group?.geometry ?? { x: 0, y: 0, width: 0, height: 0 },
      displayState: group?.displayState ?? 'normal',
      z: group?.z ?? 0,
      focused: Boolean(group && state.focusedId === group.id),
      dedupeKey: tab.dedupeKey,
      ready: tab.iframeReady,
    }
  }

  queryWindows(query: unknown): WindowGroupInfo[] {
    const { typeId, pluginId, dedupeKey, params } = (query ?? {}) as {
      typeId?: string
      pluginId?: string
      dedupeKey?: string
      params?: unknown
    }
    const paramsJson = params === undefined ? null : JSON.stringify(params)
    return Object.values(this.store.getState().groups)
      .filter((group) =>
        this.tabsOf(group).some(
          (tab) =>
            (!typeId || tab.typeId === typeId) &&
            (!pluginId || tab.pluginId === pluginId) &&
            (dedupeKey === undefined || tab.dedupeKey === dedupeKey) &&
            (paramsJson === null || JSON.stringify(tab.sessionState) === paramsJson),
        ),
      )
      .sort((a, b) => a.z - b.z)
      .map((group) => this.#groupInfo(group))
  }

  /** 组内标签的最小尺寸取各标签里最大的那组，避免把窗口缩到某个插件画不下的尺寸。 */
  #minSizeOf(group: GroupView): { width: number; height: number } {
    let width = MIN_WINDOW_SIZE.width
    let height = MIN_WINDOW_SIZE.height
    for (const tab of this.tabsOf(group)) {
      width = Math.max(width, tab.minSize.width)
      height = Math.max(height, tab.minSize.height)
    }
    return { width, height }
  }

  #groupOrder(groupId: string): number {
    const suffix = Number.parseInt(groupId.replace(/^g/, ''), 10)
    return Number.isFinite(suffix) ? suffix : Number.MAX_SAFE_INTEGER
  }

  #insertTab(input: InsertTabInput): TabView {
    const type = this.#typeMap.get(input.typeId)
    const nonce = crypto.randomUUID()
    const tab: TabView = {
      id: input.id,
      groupId: '',
      typeId: input.typeId,
      pluginId: input.pluginId,
      title: input.title,
      dedupeKey: input.dedupeKey,
      minSize: input.minSize,
      resizable: input.resizable,
      sessionState: input.sessionState,
      context: input.context,
      iframeReady: false,
      nonce,
      url: type ? this.#windowUrl(type, input.id, nonce) : 'about:blank',
    }
    this.store.setState((state) => ({ tabs: { ...state.tabs, [tab.id]: tab } }))
    this.hub.registerEndpoint(
      `win:${tab.id}`,
      (envelope) => this.postToWindow(tab.id, { type: 'sm:bus', envelope }),
      { ready: false },
    )
    return tab
  }

  #insertGroup(input: InsertGroupInput): { group: GroupView; tab: TabView } {
    const tab = this.#insertTab(input.tab)
    const group: GroupView = {
      id: input.id,
      geometry: input.geometry,
      displayState: input.displayState,
      z: input.z,
      restoreGeometry: input.restoreGeometry,
      activeTabId: tab.id,
      tabIds: [tab.id],
    }
    this.store.setState((state) => ({
      groups: { ...state.groups, [group.id]: group },
      tabs: { ...state.tabs, [tab.id]: { ...state.tabs[tab.id]!, groupId: group.id } },
    }))
    this.#mirrorWindows()
    return { group, tab }
  }

  async createWindow(
    input: CreateWindowInput,
    options: { silent?: boolean } = {},
  ): Promise<{ id: string; tabId: string; created: boolean }> {
    const type = this.#typeMap.get(input.typeId)
    if (!type) throw busError('E_NOT_FOUND', `窗口类型 ${input.typeId} 未注册`)
    if (!this.#pluginEnabled(type.pluginId)) {
      throw busError('E_PLUGIN_DISABLED', `插件 ${type.pluginId} 未启用`)
    }
    const state = this.store.getState()

    // 1. 落位：去重 → 指定组 → 同类型最早的组 → 新组（判定本身在纯函数里，见 window-target.ts）。
    const orderedGroups = Object.values(state.groups).sort(
      (a, b) => this.#groupOrder(a.id) - this.#groupOrder(b.id),
    )
    const target = resolveCreateTarget(
      {
        typeId: type.id,
        singleton: type.singleton === true,
        dedupeKey: input.dedupeKey,
        groupId: input.groupId,
      },
      orderedGroups.map((group) => ({
        id: group.id,
        tabs: this.tabsOf(group).map((tab) => ({
          id: tab.id,
          typeId: tab.typeId,
          dedupeKey: tab.dedupeKey,
        })),
      })),
    )
    if (target.kind === 'tab') {
      this.activateTab(target.tabId)
      return { id: target.groupId, tabId: target.tabId, created: false }
    }

    const minSize = type.minSize ?? MIN_WINDOW_SIZE
    const tabId = `w${++this.#seq}`
    const tabInput: InsertTabInput = {
      id: tabId,
      typeId: type.id,
      pluginId: type.pluginId,
      title: input.title ?? type.title,
      dedupeKey: input.dedupeKey,
      sessionState: input.params ?? null,
      minSize,
      resizable: type.resizable !== false,
      context: {},
    }

    // 2. 追加到已存在的组末尾。
    if (target.kind === 'group') {
      this.#recordLayout('添加窗口')
      const groupId = target.groupId
      const tab = this.#insertTab(tabInput)
      this.store.setState((current) => {
        const group = current.groups[groupId]!
        return {
          groups: {
            ...current.groups,
            [group.id]: { ...group, tabIds: [...group.tabIds, tab.id], activeTabId: tab.id },
          },
          tabs: { ...current.tabs, [tab.id]: { ...current.tabs[tab.id]!, groupId: group.id } },
        }
      })
      if (!options.silent) this.activateTab(tab.id)
      this.#broadcastWindowEvent('window.created', tab)
      this.scheduleMenuRebuild()
      this.scheduleSave()
      this.#mirrorWindows()
      return { id: groupId, tabId, created: true }
    }

    const desktop = this.desktop()
    const focused = this.focusedGroup()
    const geometry = clampRect(
      input.geometry ??
        rectForNewWindow(desktop, type.defaultSize, focused ? focused.geometry : null, minSize),
      desktop,
      minSize,
    )
    this.#recordLayout('添加窗口')
    const { group, tab } = this.#insertGroup({
      id: `g${++this.#gseq}`,
      geometry,
      displayState: 'normal',
      z: ++this.#z,
      tab: tabInput,
    })
    this.store.setState({ zCounter: this.#z })
    if (!options.silent) this.focusWindow(group.id)
    this.#broadcastWindowEvent('window.created', tab)
    this.scheduleMenuRebuild()
    this.scheduleSave()
    return { id: group.id, tabId: tab.id, created: true }
  }

  #restoreWorkspace(snapshot: WorkspaceSnapshot | null): boolean {
    if (!snapshot) return false
    if (snapshot.presets.length > 0) this.store.setState({ presets: snapshot.presets })
    if (snapshot.groups.length === 0) return false
    const desktop = this.desktop()
    const sorted = [...snapshot.groups].sort((a, b) => a.z - b.z)
    // 上次保存时的桌面可能更大（比如全屏关闭、窗口模式重开）：按比例把整张布局搬过来，
    // 贴着屏幕边/彼此贴着的窗口才会继续贴着，而不是被一个个 clamp 回来堆在一起。
    const scaled = new Map(
      rescaleLayout(
        sorted
          .filter((group) => group.displayState !== 'maximized')
          .map((group) => ({ id: group.id, rect: group.geometry })),
        snapshot.desktop ?? desktop,
        desktop,
      ).map((item) => [item.id, item.rect]),
    )
    let restored = 0
    for (const persisted of sorted) {
      const tabs: TabView[] = []
      for (const persistedTab of persisted.tabs) {
        const type = this.#typeMap.get(persistedTab.typeId)
        if (!type || type.pluginId !== persistedTab.pluginId) {
          this.toast('info', `跳过未安装的窗口：${persistedTab.typeId}`)
          continue
        }
        if (!this.#pluginEnabled(persistedTab.pluginId)) continue
        const tab = this.#insertTab({
          id: persistedTab.id,
          typeId: type.id,
          pluginId: persistedTab.pluginId,
          title: persistedTab.title || type.title,
          dedupeKey: persistedTab.dedupeKey ?? undefined,
          sessionState: persistedTab.sessionState ?? null,
          minSize: type.minSize ?? MIN_WINDOW_SIZE,
          resizable: type.resizable !== false,
          context: {},
        })
        tabs.push(tab)
        const suffix = Number.parseInt(persistedTab.id.replace(/^w/, ''), 10)
        if (Number.isFinite(suffix)) this.#seq = Math.max(this.#seq, suffix)
      }
      if (tabs.length === 0) continue
      const groupId = persisted.id
      const maximized = persisted.displayState === 'maximized'
      const base = persisted.geometry
      const minSize = tabs.reduce(
        (size, tab) => ({
          width: Math.max(size.width, tab.minSize.width),
          height: Math.max(size.height, tab.minSize.height),
        }),
        MIN_WINDOW_SIZE,
      )
      const geometry = maximized
        ? maximizedRect(desktop, MAXIMIZE_INSET)
        : clampRect(scaled.get(persisted.id) ?? base, desktop, minSize)
      const group: GroupView = {
        id: groupId,
        geometry,
        displayState: maximized ? 'maximized' : 'normal',
        z: persisted.z,
        restoreGeometry: maximized ? persisted.restoreGeometry ?? base : undefined,
        activeTabId: tabs.some((tab) => tab.id === persisted.activeTabId)
          ? persisted.activeTabId
          : tabs[0]!.id,
        tabIds: tabs.map((tab) => tab.id),
      }
      this.store.setState((state) => {
        const nextTabs = { ...state.tabs }
        for (const tab of tabs) nextTabs[tab.id] = { ...nextTabs[tab.id]!, groupId }
        return { groups: { ...state.groups, [groupId]: group }, tabs: nextTabs }
      })
      const groupSuffix = Number.parseInt(groupId.replace(/^g/, ''), 10)
      if (Number.isFinite(groupSuffix)) this.#gseq = Math.max(this.#gseq, groupSuffix)
      this.#z = Math.max(this.#z, persisted.z)
      restored += 1
    }
    if (restored === 0) return false
    this.#z = Math.max(this.#z, snapshot.zCounter)
    this.store.setState({ zCounter: this.#z })
    const focused = snapshot.focusedId ? this.store.getState().groups[snapshot.focusedId] : null
    if (focused) this.focusWindow(focused.id, { raise: false, silent: true })
    this.#mirrorWindows()
    return true
  }

  /** 激活某个标签：切活跃标签 + 聚焦它所在的组。 */
  activateTab(tabId: string): void {
    const tab = this.getTab(tabId)
    if (!tab) return
    const group = this.getGroup(tab.groupId)
    if (!group) return
    this.store.setState((state) => ({
      groups: { ...state.groups, [group.id]: { ...state.groups[group.id]!, activeTabId: tabId } },
    }))
    this.focusWindow(group.id)
    this.scheduleSave()
  }

  focusWindow(id: string, options: { raise?: boolean; silent?: boolean } = {}): void {
    const group = this.resolveGroup(id)
    if (!group) return
    const tab = this.getTab(id)
    if (tab && tab.groupId === group.id && group.activeTabId !== tab.id) {
      this.store.setState((state) => ({
        groups: { ...state.groups, [group.id]: { ...state.groups[group.id]!, activeTabId: tab.id } },
      }))
    }
    const raise = options.raise !== false
    const z = raise ? ++this.#z : group.z
    this.store.setState((state) => {
      const groups: Record<string, GroupView> = {}
      for (const [key, value] of Object.entries(state.groups)) {
        groups[key] = value.id === group.id ? { ...value, z } : value
      }
      return { groups, focusedId: group.id, zCounter: this.#z }
    })
    const active = this.activeTab(this.getGroup(group.id) ?? group)
    if (!options.silent && active) this.#broadcastWindowEvent('window.focused', active)
    if (active) this.postToWindow(active.id, { type: 'sm:focus', focused: true })
    this.scheduleMenuRebuild()
    this.scheduleSave()
    this.#mirrorWindows()
  }

  clearFocus(): void {
    this.store.setState({ focusedId: null })
    this.scheduleMenuRebuild()
    this.scheduleSave()
    this.#mirrorWindows()
  }

  /**
   * 关窗口。传标签 id 只关那个标签；传组 id 关整组——整组有未保存内容时
   * 只问一次（取消 / 保存全部并关闭 / 不保存关闭），而不是让每个插件各弹一遍。
   */
  async closeWindow(id: string, force = false): Promise<void> {
    const group = this.resolveGroup(id)
    if (!group) return
    const direct = this.getTab(id)
    if (direct && direct.groupId === group.id) {
      await this.closeTabs([direct], force)
      return
    }
    const tabs = this.tabsOf(group)
    // 单标签组保持插件自己的关闭确认，行为与分组之前一致。
    if (tabs.length <= 1) {
      await this.closeTabs(tabs, force)
      return
    }
    if (force) {
      await this.closeTabs(tabs, true)
      return
    }
    const dirty = tabs.filter((tab) => tab.context['focus.dirty'] === true)
    if (dirty.length === 0) {
      await this.closeTabs(tabs)
      return
    }

    const savable = await this.canSaveAll(dirty)
    const buttons = savable ? ['取消', '保存全部并关闭', '不保存关闭'] : ['取消', '不保存关闭']
    const choice = await window.host.confirm({
      title: '关闭窗口',
      message: `这一组还有 ${dirty.length} 个未保存的内容`,
      detail: dirty.map((tab) => tab.title).join('\n'),
      buttons,
      cancelId: 0,
      defaultId: 1,
    })
    const discardIndex = savable ? 2 : 1
    if (savable && choice === 1) {
      for (const tab of dirty) {
        try {
          const result = await this.hub.request<{ saved?: boolean }>(
            'main',
            `win:${tab.id}`,
            'window.save',
            {},
            { timeoutMs: USER_INTERACTION_TIMEOUT_MS },
          )
          if (result?.saved === false) throw new Error('保存失败')
        } catch {
          // 保存失败就地中止：组和内容都留着，只把失败的标签报出来。
          this.toast('error', `「${tab.title}」保存失败，已取消关闭`)
          return
        }
      }
      await this.closeTabs(tabs, true)
      return
    }
    if (choice === discardIndex) await this.closeTabs(tabs, true)
  }

  /**
   * 这些标签是否都支持 `window.save`。
   *
   * 用 `dryRun` 探针问一遍：没实现这个主题的插件会抛 E_UNKNOWN_TOPIC，
   * 这时「保存全部并关闭」不该出现——按下去也只会失败。
   */
  async canSaveAll(tabs: TabView[]): Promise<boolean> {
    for (const tab of tabs) {
      try {
        const result = await this.hub.request<{ supported?: boolean }>(
          'main',
          `win:${tab.id}`,
          'window.save',
          { dryRun: true },
          { timeoutMs: 800 },
        )
        if (result?.supported !== true) return false
      } catch {
        return false
      }
    }
    return true
  }

  async closeTabs(tabs: TabView[], force = false): Promise<void> {
    const closable: TabView[] = []
    for (const tab of tabs) {
      if (!force) {
        try {
          const result = await this.hub.request<{ allow?: boolean }>(
            'main',
            `win:${tab.id}`,
            'window.before-close',
            {},
            { timeoutMs: USER_INTERACTION_TIMEOUT_MS },
          )
          // 任何一个标签拒绝，整次关闭都中止：不能关掉一半。
          if (!result || result.allow === false) return
        } catch (error) {
          // 问不到就别关：里面可能有没保存的内容。插件没就绪（E_TARGET_NOT_READY）除外。
          if ((error as BusError | undefined)?.code === 'E_TARGET_NOT_READY') continue
          this.toast('error', '窗口没有响应，关闭已取消')
          return
        }
      }
      if (this.getTab(tab.id)) closable.push(tab)
    }
    if (closable.length === 0) return
    this.#recordLayout('关闭窗口')

    const removedGroups = new Set<string>()
    this.store.setState((state) => {
      const tabs = { ...state.tabs }
      const groups = { ...state.groups }
      for (const tab of closable) {
        delete tabs[tab.id]
        const group = groups[tab.groupId]
        if (!group) continue
        const tabIds = group.tabIds.filter((groupId) => groupId !== tab.id)
        if (tabIds.length === 0) {
          delete groups[group.id]
          removedGroups.add(group.id)
          continue
        }
        groups[group.id] = {
          ...group,
          tabIds,
          activeTabId: group.activeTabId === tab.id ? tabIds[tabIds.length - 1]! : group.activeTabId,
        }
      }
      let focusedId = state.focusedId
      if (focusedId && !groups[focusedId]) {
        const next = Object.values(groups).sort((a, b) => b.z - a.z)[0]
        focusedId = next?.id ?? null
      }
      return { tabs, groups, focusedId }
    })
    for (const tab of closable) {
      this.hub.unregisterEndpoint(`win:${tab.id}`)
      this.#frames.delete(tab.id)
      this.#initSent.delete(tab.id)
      this.#loaded.delete(tab.id)
      this.#broadcastWindowEvent('window.closed', tab)
    }
    for (const groupId of removedGroups) {
      const state = this.store.getState()
      if (state.focusedId === groupId) this.clearFocus()
    }
    const focused = this.focusedGroup()
    if (focused) this.focusWindow(focused.id, { raise: false, silent: true })
    this.scheduleMenuRebuild()
    this.scheduleSave()
    this.#mirrorWindows()
  }

  patchTab(id: string, patch: Partial<TabView>): void {
    const tab = this.getTab(id)
    if (!tab) return
    this.store.setState((state) => ({
      tabs: { ...state.tabs, [id]: { ...state.tabs[id]!, ...patch } },
    }))
  }

  patchGroup(id: string, patch: Partial<GroupView>): void {
    const group = this.getGroup(id)
    if (!group) return
    this.store.setState((state) => ({
      groups: { ...state.groups, [id]: { ...state.groups[id]!, ...patch } },
    }))
  }

  setTitle(id: string, title: string): void {
    if (!title) return
    const tab = this.resolveTab(id)
    if (!tab) return
    this.patchTab(tab.id, { title })
    this.scheduleSave()
  }

  updateContext(id: string, patch: Record<string, unknown>): void {
    const tab = this.resolveTab(id)
    if (!tab) return
    this.patchTab(tab.id, { context: { ...tab.context, ...patch } })
    this.scheduleMenuRebuild()
    this.scheduleSave()
  }

  maximizeWindow(id: string | null): void {
    if (!id) return
    const group = this.resolveGroup(id)
    if (!group || group.displayState === 'maximized') {
      if (group) this.focusWindow(group.id)
      return
    }
    this.#recordLayout('最大化窗口')
    this.patchGroup(group.id, {
      displayState: 'maximized',
      restoreGeometry: group.geometry,
      geometry: maximizedRect(this.desktop(), MAXIMIZE_INSET),
    })
    // 最大化往往是从别的窗口上点下来的：几何变了没被抬到最前，看上去就像只放了半屏。
    this.focusWindow(group.id)
    const tab = this.activeTab(group)
    if (tab) this.#broadcastWindowEvent('window.geometry', tab)
    this.scheduleMenuRebuild()
    this.scheduleSave()
  }

  restoreWindow(id: string | null): void {
    if (!id) return
    const group = this.resolveGroup(id)
    if (!group || group.displayState !== 'maximized') return
    this.#recordLayout('还原窗口')
    const geometry = clampRect(
      group.restoreGeometry ?? { ...group.geometry, x: 48, y: 48 },
      this.desktop(),
      this.#minSizeOf(group),
    )
    this.patchGroup(group.id, { displayState: 'normal', geometry, restoreGeometry: undefined })
    const tab = this.activeTab(group)
    if (tab) this.#broadcastWindowEvent('window.geometry', tab)
    this.scheduleMenuRebuild()
    this.scheduleSave()
  }

  toggleMaximize(id: string | null): void {
    if (!id) return
    const group = this.resolveGroup(id)
    if (!group) return
    if (group.displayState === 'maximized') this.restoreWindow(group.id)
    else this.maximizeWindow(group.id)
  }

  /**
   * 双击标签栏：把窗口铺进点击处周围的空白。
   *
   * 三档规则（用户 2026-11-19 确认）：
   * - 双击点正下方压着别的组 → 直接铺满整个桌面；
   * - 没跟别的组重叠 → 扩到能覆盖且互不重叠的最大空间；
   * - 有重叠但双击点下面是桌面背景 → 扩到双击点所在的那块最大空白。
   * 已经最大化的窗口，双击回到原来的尺寸。
   */
  zoomWindow(id: string, pointX: number, pointY: number): void {
    const group = this.resolveGroup(id)
    if (!group) return
    if (group.displayState === 'maximized') {
      this.restoreWindow(group.id)
      return
    }
    // 铺开过一次了：再双击一次退回铺开前的几何，和「最大化 → 再点一下还原」同一套语义。
    if (group.restoreGeometry) {
      this.#recordLayout('铺开窗口')
      this.patchGroup(group.id, {
        geometry: clampRect(group.restoreGeometry, this.desktop(), this.#minSizeOf(group)),
        displayState: 'normal',
        restoreGeometry: undefined,
      })
      const tab = this.activeTab(group)
      if (tab) this.#broadcastWindowEvent('window.geometry', tab)
      this.scheduleMenuRebuild()
      this.scheduleSave()
      return
    }
    const others = Object.values(this.store.getState().groups)
      .filter((other) => other.id !== group.id && other.displayState === 'normal')
      .sort((a, b) => a.z - b.z)
    const desktop = this.desktop()
    const rects = others.map((other) => other.geometry)
    // 双击点此刻被谁垫在下面：有的话按第 3 档铺满。
    if (others.some((other) => rectContains(other.geometry, pointX, pointY))) {
      this.maximizeWindow(group.id)
      return
    }
    const overlapping = others.some((other) => rectsIntersect(other.geometry, group.geometry))
    const target = overlapping
      ? freeSpaceAt({ x: pointX, y: pointY }, rects, desktop)
      : expandToFit(group.geometry, rects, desktop)
    this.patchGroup(group.id, {
      geometry: clampRect(target, desktop, this.#minSizeOf(group)),
      displayState: 'normal',
      restoreGeometry: group.geometry,
    })
    const tab = this.activeTab(group)
    if (tab) this.#broadcastWindowEvent('window.geometry', tab)
    this.scheduleMenuRebuild()
    this.scheduleSave()
  }

  /**
   * 开始拖动：返回拖动起点用的矩形。
   *
   * 最大化窗口不参与拖动——它已经铺满桌面，拖它只会让人以为「一拖就变回原尺寸」。
   * 要改尺寸先还原（双击标题栏或点最大化按钮）。
   */
  beginMove(id: string, _pointerX: number, _pointerY: number): Rect | null {
    const group = this.resolveGroup(id)
    if (!group) return null
    return group.geometry
  }

  otherRects(id: string): Rect[] {
    const group = this.resolveGroup(id)
    return Object.values(this.store.getState().groups)
      .filter((item) => item.id !== group?.id)
      .map((item) => item.geometry)
  }

  snapMoveRect(id: string, rect: Rect): SnapResult {
    return snapMove(rect, this.desktop(), this.otherRects(id))
  }

  snapResizeRect(id: string, rect: Rect, handle: ResizeHandle): SnapResult {
    const group = this.resolveGroup(id)
    const minSize = group ? this.#minSizeOf(group) : MIN_WINDOW_SIZE
    return snapResize(rect, handle, this.desktop(), this.otherRects(id), minSize)
  }

  applyRect(id: string, rect: Rect, guides: Guide[] = []): void {
    this.applyGeometry(id, rect)
    this.store.setState({ guides })
  }

  applyGeometry(id: string, rect: Rect): void {
    const group = this.resolveGroup(id)
    if (!group) return
    // 手改过几何以后，之前那次「铺开」就不再是回退点了。
    this.patchGroup(group.id, {
      geometry: clampRect(rect, this.desktop(), this.#minSizeOf(group)),
      restoreGeometry: undefined,
    })
  }

  /**
   * 拉伸时把贴着这条边的邻居一起带走。
   *
   * 贴合的两条边在视觉上就是一条，单独动一边会立刻裂出一道缝，
   * 所以这里把共享边当成一个整体来移动，返回邻居需要同步的几何。
   */
  resizeGroup(
    id: string,
    rect: Rect,
    handle: ResizeHandle,
  ): { rect: Rect; partners: { id: string; geometry: Rect }[] } {
    const group = this.resolveGroup(id)
    if (!group) return { rect, partners: [] }
    let next = clampRect(rect, this.desktop(), this.#minSizeOf(group))
    const others = Object.values(this.store.getState().groups).filter(
      (other) => other.id !== group.id && other.displayState === 'normal',
    )
    // 一条边线可能牵动多个邻居；角落手柄会让同一邻居出现在两条边上，先记在 map 里合并。
    const pending = new Map<string, Rect>()
    let current = group.geometry
    for (const edge of RESIZE_EDGES[handle]) {
      // 拖动前的几何决定这条边线在哪；next 已经挪过，缝隙已经张开了。
      const line = edgeLine(group.geometry, edge)
      const delta = edgeLine(next, edge) - line
      if (delta === 0) continue
      // 同一条线上贴着的窗口都算：不管各自贴的是哪一段，整条线一起动。
      const matches: EdgePartner[] = []
      for (const other of others) {
        const side = attachesToEdge(other.geometry, edge, line)
        if (side) matches.push({ id: other.id, rect: pending.get(other.id) ?? other.geometry, side })
      }
      // 没有邻居也要把这个窗口自己的边挪过去——否则单独一个窗口就完全拉不动。
      const applied = moveEdgeLine(
        current,
        edge,
        delta,
        matches,
        this.#minSizeOf(group),
        (partnerId) => {
          const partner = others.find((other) => other.id === partnerId)
          return partner ? this.#minSizeOf(partner) : MIN_WINDOW_SIZE
        },
      )
      current = applied.rect
      for (const item of applied.partners) pending.set(item.id, item.rect)
    }
    const partners = [...pending].map(([partnerId, geometry]) => ({ id: partnerId, geometry }))
    return { rect: current, partners }
  }

  commitInteraction(id: string): void {
    this.store.setState({ guides: [], drag: null })
    const pending = this.#pendingInteraction
    this.#pendingInteraction = null
    if (pending && this.#layoutChanged(pending)) this.#pushUndo(pending)
    const group = this.resolveGroup(id)
    if (!group) return
    // 联动拉伸可能改了两个窗口的几何，逐个通知，插件才知道自己的窗口变了。
    for (const item of Object.values(this.store.getState().groups)) {
      const tab = this.activeTab(item)
      if (tab) this.#broadcastWindowEvent('window.geometry', tab)
    }
    this.scheduleSave()
    this.#mirrorWindows()
  }


  /** 拖动/拉伸开始前记一份布局；松手时只有真的改了才进撤销栈。 */
  beginInteraction(label: '移动窗口' | '调整窗口大小'): void {
    this.#pendingInteraction = this.#captureLayout(label)
  }

  /** 布局撤销：先让焦点窗口处理文本撤销，它说没处理才回退到布局。 */
  layoutUndo(): boolean {
    const entry = this.#undoStack.pop()
    if (!entry) {
      this.toast('info', '没有可撤销的布局操作')
      return false
    }
    this.#redoStack.push(this.#captureLayout(entry.label))
    this.#applyLayout(entry)
    this.toast('info', `已撤销：${entry.label}`)
    return true
  }

  layoutRedo(): boolean {
    const entry = this.#redoStack.pop()
    if (!entry) {
      this.toast('info', '没有可重做的布局操作')
      return false
    }
    this.#undoStack.push(this.#captureLayout(entry.label))
    this.#applyLayout(entry)
    this.toast('info', `已重做：${entry.label}`)
    return true
  }

  #recordLayout(label: string): void {
    if (!this.#historyEnabled) return
    this.#pushUndo(this.#captureLayout(label))
  }

  #pushUndo(snapshot: LayoutSnapshot): void {
    this.#undoStack.push(snapshot)
    if (this.#undoStack.length > 60) this.#undoStack.shift()
    // 新的操作把重做栈截断：历史是一条线，不是树。
    this.#redoStack = []
  }

  #captureLayout(label: string): LayoutSnapshot {
    const state = this.store.getState()
    return {
      label,
      groups: Object.values(state.groups).map((group) => ({
        ...group,
        geometry: { ...group.geometry },
        restoreGeometry: group.restoreGeometry ? { ...group.restoreGeometry } : undefined,
        tabIds: [...group.tabIds],
      })),
      tabs: Object.values(state.tabs).map((tab) => ({
        id: tab.id,
        typeId: tab.typeId,
        pluginId: tab.pluginId,
        title: tab.title,
        dedupeKey: tab.dedupeKey,
        sessionState: tab.sessionState,
        context: tab.context,
        minSize: tab.minSize,
        resizable: tab.resizable,
      })),
      focusedId: state.focusedId,
      zCounter: state.zCounter,
    }
  }

  #layoutChanged(before: LayoutSnapshot): boolean {
    const current = this.#captureLayout(before.label)
    if (current.groups.length !== before.groups.length) return true
    const previous = new Map(before.groups.map((group) => [group.id, group]))
    return current.groups.some((group) => {
      const old = previous.get(group.id)
      if (!old) return true
      return (
        old.displayState !== group.displayState ||
        old.geometry.x !== group.geometry.x ||
        old.geometry.y !== group.geometry.y ||
        old.geometry.width !== group.geometry.width ||
        old.geometry.height !== group.geometry.height ||
        old.tabIds.join('\u0000') !== group.tabIds.join('\u0000')
      )
    })
  }

  /**
   * 把布局恢复到快照描述的样子。
   *
   * 能留的都留：还存在的标签保留同一个 iframe（别让编辑器重挂、丢掉滚动位置）；
   * 撤销「关闭窗口」时才重建被关掉的那几个；撤销「添加窗口」时把多出来的移除。
   */
  #applyLayout(snapshot: LayoutSnapshot): void {
    const current = this.store.getState()
    const target = new Map(snapshot.tabs.map((tab) => [tab.id, tab]))
    const removed = Object.values(current.tabs).filter((tab) => !target.has(tab.id))

    for (const tab of removed) {
      this.hub.unregisterEndpoint(`win:${tab.id}`)
      this.#frames.delete(tab.id)
      this.#initSent.delete(tab.id)
      this.#loaded.delete(tab.id)
    }
    for (const tab of snapshot.tabs) {
      if (current.tabs[tab.id]) continue
      this.#insertTab({
        id: tab.id,
        typeId: tab.typeId,
        pluginId: tab.pluginId,
        title: tab.title,
        dedupeKey: tab.dedupeKey,
        sessionState: tab.sessionState,
        minSize: tab.minSize,
        resizable: tab.resizable,
        context: tab.context,
      })
    }

    const live = this.store.getState().tabs
    const tabs: Record<string, TabView> = { ...live }
    for (const tab of removed) delete tabs[tab.id]

    const groups: Record<string, GroupView> = {}
    for (const group of snapshot.groups) {
      groups[group.id] = {
        ...group,
        geometry: { ...group.geometry },
        restoreGeometry: group.restoreGeometry ? { ...group.restoreGeometry } : undefined,
        tabIds: [...group.tabIds],
      }
    }
    for (const group of snapshot.groups) {
      for (const tabId of group.tabIds) {
        const tab = tabs[tabId]
        if (tab && tab.groupId !== group.id) tabs[tabId] = { ...tab, groupId: group.id }
      }
    }

    const maxZ = Object.values(groups).reduce((max, group) => Math.max(max, group.z), 0)
    const focusedId =
      snapshot.focusedId && groups[snapshot.focusedId] ? snapshot.focusedId : null
    this.store.setState({
      groups,
      tabs,
      focusedId,
      zCounter: Math.max(snapshot.zCounter, maxZ),
    })
    this.#z = Math.max(this.#z, maxZ)

    for (const tab of removed) this.#broadcastWindowEvent('window.closed', tab)
    for (const tab of snapshot.tabs) {
      if (current.tabs[tab.id]) continue
      const created = this.getTab(tab.id)
      if (created) this.#broadcastWindowEvent('window.created', created)
    }

    if (focusedId) this.focusWindow(focusedId, { raise: false, silent: true })
    this.scheduleMenuRebuild()
    this.scheduleSave()
    this.#mirrorWindows()
  }

  setDrag(drag: DragState | null): void {
    this.store.setState({ drag })
  }

  /** 拖动过程中把投放落点写进 drag 状态，界面据此画高亮与插入线。 */
  setMergeTarget(target: MergeTarget | null): void {
    const { drag } = this.store.getState()
    if (!drag || (drag.mode !== 'move' && drag.mode !== 'tab')) return
    const current = drag.merge ?? null
    if (current?.groupId === target?.groupId && current?.index === target?.index) return
    this.store.setState({ drag: { ...drag, merge: target } })
  }

  /**
   * 指针落在哪个组的标题栏上、插到第几位。
   *
   * 插入位置按标签包围盒的中点算：指针在某个标签左半边就插到它前面。
   * 只有一个标签（标签条没显示）时按组的左/右半边判断。
   */
  mergeTargetAt(
    clientX: number,
    clientY: number,
    sourceGroupId: string,
    options: { allowSource?: boolean } = {},
  ): MergeTarget | null {
    const { groups } = this.store.getState()
    const candidates = Object.values(groups)
      .filter(
        (group) =>
          (options.allowSource === true || group.id !== sourceGroupId) && group.displayState === 'normal',
      )
      .sort((a, b) => b.z - a.z)
    for (const group of candidates) {
      const { x, y, width } = group.geometry
      if (clientX < x || clientX > x + width) continue
      const frame = document.querySelector<HTMLElement>(`[data-window-id="${group.id}"]`)
      const strip = frame?.querySelector<HTMLElement>('.window-tabs')
      const stripRect = strip?.getBoundingClientRect()
      // 标题栏和标签条都算投放区：标签条单独占一行，只按标题栏高度判断时
      // 指针压到标签中段以下就没反应，用户会以为只有最上面一条缝能放。
      const inTitlebar = clientY >= y && clientY <= y + TITLEBAR_HEIGHT + 6
      const inTabs = stripRect
        ? clientX >= stripRect.left &&
          clientX <= stripRect.right &&
          clientY >= stripRect.top - 2 &&
          clientY <= stripRect.bottom + 4
        : false
      if (!inTitlebar && !inTabs) continue
      const tabs = strip ? Array.from(strip.querySelectorAll<HTMLElement>('.window-tab')) : []
      let index = 1
      if (tabs.length > 0) {
        index = tabs.findIndex((element) => {
          const rect = element.getBoundingClientRect()
          return clientX < rect.left + rect.width / 2
        })
        if (index === -1) index = tabs.length
      } else if (clientX < x + width / 2) {
        index = 0
      }
      return { groupId: group.id, index }
    }
    return null
  }

  /** 指针落在哪个组身上（含标题栏与内容区）。 */
  groupAt(clientX: number, clientY: number, excludeGroupId?: string): GroupView | null {
    const { groups } = this.store.getState()
    const ordered = Object.values(groups)
      .filter((group) => group.id !== excludeGroupId)
      .sort((a, b) => b.z - a.z)
    for (const group of ordered) {
      const { x, y, width, height } = group.geometry
      if (clientX >= x && clientX <= x + width && clientY >= y && clientY <= y + height) {
        return group
      }
    }
    return null
  }

  /** 放弃当前拖拽，不改变任何窗口状态。 */
  cancelDrag(): void {
    this.store.setState({ drag: null, guides: [] })
  }

  /**
   * 把标签从它所在的组里摘出来。
   *
   * 组里最后一个标签被摘走时整组消失，焦点按 z 落到剩下的组；标签记录本身
   * 留在 `tabs` 里，调用方决定它接着去哪。
   */
  #detachTab(tabId: string): { groupId: string; index: number; geometry: Rect } | null {
    const state = this.store.getState()
    const tab = state.tabs[tabId]
    if (!tab) return null
    const group = state.groups[tab.groupId]
    if (!group) return null
    const index = group.tabIds.indexOf(tabId)
    if (index === -1) return null

    const groups = { ...state.groups }
    const tabIds = group.tabIds.filter((id) => id !== tabId)
    if (tabIds.length === 0) {
      delete groups[group.id]
    } else {
      const fallback = tabIds[Math.min(index, tabIds.length - 1)]!
      groups[group.id] = {
        ...group,
        tabIds,
        activeTabId: group.activeTabId === tabId ? fallback : group.activeTabId,
      }
    }
    let focusedId = state.focusedId
    if (focusedId === group.id && !groups[group.id]) {
      const next = Object.values(groups).sort((a, b) => b.z - a.z)[0]
      focusedId = next?.id ?? null
    }
    this.store.setState({ groups, focusedId, drag: null, guides: [] })
    return { groupId: group.id, index, geometry: group.geometry }
  }

  /**
   * 把标签移到别的组（或本组的另一个位置）。
   *
   * `index` 是相对目标组当前标签顺序的插入位；拖回原位、或插在自己后面都算没动。
   */
  moveTab(tabId: string, targetGroupId: string, index: number): boolean {
    const state = this.store.getState()
    const tab = state.tabs[tabId]
    const target = state.groups[targetGroupId]
    if (!tab || !target) return false

    if (tab.groupId === targetGroupId) {
      const current = target.tabIds.indexOf(tabId)
      if (index === current || index === current + 1) {
        this.store.setState({ drag: null, guides: [] })
        return false
      }
    }

    this.#recordLayout('移动标签')
    const origin = this.#detachTab(tabId)
    if (!origin) return false
    const next = this.store.getState()
    const group = next.groups[targetGroupId]
    const moved = next.tabs[tabId]
    if (!group || !moved) return false

    const adjusted = origin.groupId === targetGroupId && index > origin.index ? index - 1 : index
    const insertAt = Math.max(0, Math.min(adjusted, group.tabIds.length))
    const tabIds = [...group.tabIds]
    tabIds.splice(insertAt, 0, tabId)
    this.store.setState({
      groups: { ...next.groups, [targetGroupId]: { ...group, tabIds, activeTabId: tabId } },
      tabs: { ...next.tabs, [tabId]: { ...moved, groupId: targetGroupId } },
    })
    this.activateTab(tabId)
    this.scheduleMenuRebuild()
    this.#mirrorWindows()
    return true
  }

  /**
   * 把标签拆成独立组：新组的左上角落在 `(x, y)`，尺寸沿用原组。
   */
  splitTab(tabId: string, x: number, y: number): boolean {
    const state = this.store.getState()
    const tab = state.tabs[tabId]
    if (!tab) return false
    this.#recordLayout('拆出窗口')
    const origin = this.#detachTab(tabId)
    if (!origin) return false

    const next = this.store.getState()
    const moved = next.tabs[tabId]
    if (!moved) return false
    const geometry = clampRect(
      { x, y, width: origin.geometry.width, height: origin.geometry.height },
      this.desktop(),
      moved.minSize,
    )
    const groupId = `g${++this.#gseq}`
    const group: GroupView = {
      id: groupId,
      geometry,
      displayState: 'normal',
      z: ++this.#z,
      activeTabId: tabId,
      tabIds: [tabId],
    }
    this.store.setState({
      groups: { ...next.groups, [groupId]: group },
      tabs: { ...next.tabs, [tabId]: { ...moved, groupId } },
      zCounter: this.#z,
    })
    this.focusWindow(groupId, { raise: false })
    this.scheduleMenuRebuild()
    this.#mirrorWindows()
    return true
  }

  /**
   * 把 `sourceGroupId` 的所有标签按 `index` 插进目标组，源组随之消失。
   * 源的活跃标签在新组里保持活跃。
   */
  mergeGroup(sourceGroupId: string, targetGroupId: string, index: number): boolean {
    if (sourceGroupId === targetGroupId) return false
    const state = this.store.getState()
    const source = state.groups[sourceGroupId]
    const target = state.groups[targetGroupId]
    if (!source || !target) return false
    const moving = this.tabsOf(source)
    if (moving.length === 0) return false

    this.#recordLayout('合并窗口')
    const insertAt = Math.max(0, Math.min(index, target.tabIds.length))
    const tabIds = [...target.tabIds]
    tabIds.splice(insertAt, 0, ...moving.map((tab) => tab.id))
    const tabs = { ...state.tabs }
    for (const tab of moving) tabs[tab.id] = { ...tab, groupId: targetGroupId }

    const groups = {
      ...state.groups,
      [targetGroupId]: { ...target, tabIds, activeTabId: source.activeTabId },
    }
    delete groups[sourceGroupId]

    this.store.setState({ groups, tabs, drag: null, guides: [] })
    this.activateTab(source.activeTabId)
    this.scheduleMenuRebuild()
    this.scheduleSave()
    this.#mirrorWindows()
    return true
  }

  desktop(): { width: number; height: number } {
    return this.store.getState().desktop
  }

  /* ------------------------------ iframe 桥 ------------------------------ */

  attachFrame(id: string, frame: HTMLIFrameElement): void {
    this.#frames.set(id, frame)
    // load 可能先于 attach 到（此时 frameLoaded 找不到 frame），补发一次 init。
    if (this.#loaded.has(id)) {
      this.#initSent.delete(id)
      this.#postInit(id)
    }
  }

  detachFrame(id: string, frame: HTMLIFrameElement): void {
    if (this.#frames.get(id) === frame) {
      this.#frames.delete(id)
      this.#loaded.delete(id)
    }
  }

  frameLoaded(id: string): void {
    this.#loaded.add(id)
    this.#initSent.delete(id)
    this.patchTab(id, { iframeReady: false })
    this.hub.setReady(`win:${id}`, false)
    this.#postInit(id)
  }

  #windowUrl(type: RegistryWindowType, id: string, nonce: string): string {
    const entry = type.entry
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/')
    const params = new URLSearchParams({
      windowId: id,
      pluginId: type.pluginId,
      typeId: type.id,
      nonce,
    })
    return `plugin://${type.pluginId}/${entry}?${params.toString()}`
  }

  #postInit(id: string): void {
    const view = this.getTab(id)
    const frame = this.#frames.get(id)
    if (!view || !frame || !frame.contentWindow) return
    frame.contentWindow.postMessage(
      {
        type: 'sm:init',
        init: {
          bootstrap: this.bootstrap,
          state: view.sessionState ?? null,
          context: view.context,
          focused: this.store.getState().focusedId === view.groupId,
        },
      },
      '*',
    )
    this.#initSent.add(id)
  }

  postToWindow(id: string, message: unknown): void {
    const frame = this.#frames.get(id)
    frame?.contentWindow?.postMessage(message, '*')
  }

  #onFrameMessage(event: MessageEvent): void {
    const origin = event.origin
    if (origin !== 'null' && !origin.startsWith('plugin://')) return
    let found: [string, HTMLIFrameElement] | null = null
    for (const entry of this.#frames.entries()) {
      if (entry[1].contentWindow === event.source) {
        found = entry
        break
      }
    }
    if (!found) return
    const [id] = found
    const message = event.data as { type?: string } & Record<string, unknown>
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return
    switch (message.type) {
      case 'sm:ready': {
        if (message.windowId && message.windowId !== id) return
        const expected = this.getTab(id)?.nonce
        if (message.nonce && expected && message.nonce !== expected) return
        this.#markReady(id)
        break
      }
      case 'sm:activate': {
        this.activateTab(id)
        break
      }
      case 'sm:bus': {
        const envelope = message.envelope as Envelope | undefined
        if (envelope) this.hub.receive(envelope)
        break
      }
      case 'sm:state': {
        const check = checkSessionState(message.state)
        if (!check.ok) {
          this.toast('error', check.error ?? '会话状态过大')
          return
        }
        this.patchTab(id, { sessionState: check.value })
        this.scheduleSave()
        break
      }
      case 'sm:title': {
        if (typeof message.title === 'string') this.setTitle(id, message.title)
        break
      }
      case 'sm:context': {
        if (message.patch && typeof message.patch === 'object') {
          this.updateContext(id, message.patch as Record<string, unknown>)
        }
        break
      }
      case 'sm:contextmenu': {
        const tab = this.getTab(id)
        const group = tab ? this.getGroup(tab.groupId) : null
        if (!tab || !group) return
        const x = group.geometry.x + Number(message.x ?? 0)
        const y = group.geometry.y + TITLEBAR_HEIGHT + Number(message.y ?? 0)
        const extra =
          message.extra && typeof message.extra === 'object'
            ? (message.extra as Record<string, unknown>)
            : {}
        this.openContextMenu(tab, String(message.scope ?? 'window'), x, y, extra)
        break
      }
      case 'sm:log': {
        const level = message.level === 'error' ? 'error' : message.level === 'warn' ? 'warn' : 'info'
        console[level](`[${this.getTab(id)?.pluginId ?? 'plugin'}]`, message.message)
        break
      }
      default:
        break
    }
  }

  #markReady(id: string): void {
    const tab = this.getTab(id)
    if (!tab) return
    if (!this.#initSent.has(id)) this.#postInit(id)
    if (tab.iframeReady) return
    this.patchTab(id, { iframeReady: true })
    this.hub.setReady(`win:${id}`, true)
    this.focusWindow(tab.groupId, { raise: false })
  }

  /* ------------------------------ 右键菜单 ------------------------------ */

  /** 标签右键菜单：关闭当前 / 右侧 / 左侧 / 其他，越界项不可点。 */
  openTabMenu(tabId: string, x: number, y: number): void {
    const tab = this.getTab(tabId)
    const group = tab ? this.getGroup(tab.groupId) : null
    if (!tab || !group) return
    const index = group.tabIds.indexOf(tabId)
    const last = group.tabIds.length - 1
    const entries: ContextMenuEntry[] = [
      { kind: 'item', command: 'tab.close-current', label: '关闭当前', enabled: true },
      { kind: 'separator', id: 'sep-tab-1' },
      { kind: 'item', command: 'tab.close-right', label: '关闭右侧', enabled: index < last },
      { kind: 'item', command: 'tab.close-left', label: '关闭左侧', enabled: index > 0 },
      { kind: 'item', command: 'tab.close-others', label: '关闭其他', enabled: last > 0 },
    ]
    this.store.setState({ contextMenu: { x, y, entries, args: { tabId } } })
  }

  async #runTabCommand(commandId: string, args: Record<string, unknown>): Promise<void> {
    const tab = this.getTab(String(args.tabId ?? ''))
    if (!tab) return
    const group = this.getGroup(tab.groupId)
    if (!group) return
    const index = group.tabIds.indexOf(tab.id)
    const pick = (ids: string[]): TabView[] =>
      ids.map((id) => this.getTab(id)).filter((item): item is TabView => Boolean(item))
    if (commandId === 'tab.close-current') {
      await this.closeTabs([tab])
      return
    }
    if (commandId === 'tab.close-right') {
      await this.closeTabs(pick(group.tabIds.slice(index + 1)))
      return
    }
    if (commandId === 'tab.close-left') {
      await this.closeTabs(pick(group.tabIds.slice(0, index)))
      return
    }
    if (commandId === 'tab.close-others') {
      await this.closeTabs(pick(group.tabIds.filter((id) => id !== tab.id)))
    }
  }

  openContextMenu(
    view: TabView | null,
    scope: string,
    x: number,
    y: number,
    extra: Record<string, unknown> = {},
  ): void {
    const facts = this.facts(view, extra)
    const contributions = this.registry.contextMenus
      .filter((item) => item.scope === scope)
      .filter((item) => evaluateWhen(item.when, facts))
      .sort(
        (a, b) =>
          (a.group ?? '').localeCompare(b.group ?? '') || (a.order ?? 0) - (b.order ?? 0),
      )
    const entries: ContextMenuEntry[] = []
    let group: string | null = null
    for (const item of contributions) {
      const command = this.#commandMap.get(item.command)
      if (!command) continue
      if (group !== null && (item.group ?? '') !== group) {
        entries.push({ kind: 'separator', id: `sep-${entries.length}` })
      }
      group = item.group ?? ''
      entries.push({
        kind: 'item',
        command: command.id,
        label: item.label ?? command.title,
        enabled: evaluateWhen(command.when, facts),
      })
    }
    if (entries.length === 0) {
      this.store.setState({ contextMenu: null })
      return
    }
    this.store.setState({
      contextMenu: { x, y, entries, args: { ...extra, windowId: view?.id } },
    })
  }

  closeContextMenu(): void {
    if (this.store.getState().contextMenu) this.store.setState({ contextMenu: null })
  }

  /* -------------------------------- 菜单 -------------------------------- */

  facts(view?: TabView | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const focused = view ?? this.focusedWindow()
    const group = focused ? this.getGroup(focused.groupId) : this.focusedGroup()
    return {
      'focus.type': focused?.typeId ?? null,
      'focus.pluginId': focused?.pluginId ?? null,
      'focus.dirty': focused?.context['focus.dirty'] === true,
      'window.maximized': group?.displayState === 'maximized',
      'desktop.width': this.desktop().width,
      'desktop.height': this.desktop().height,
      ...(focused?.context ?? {}),
      ...extra,
    }
  }

  rebuildMenu(): void {
    try {
      const items = buildNativeMenu(
        this.registry,
        this.facts(),
        {
          platform: this.bootstrap.platform,
          appName: 'StoryMaker',
          isPackaged: this.bootstrap.isPackaged,
        },
        this.#windowActions(),
        this.presets.map((preset) => ({ id: preset.id, label: preset.name })),
      )
      this.menuTemplate = items
      window.host.setMenu(items)
    } catch (error) {
      console.error('构建菜单失败', error)
    }
  }

  /** 最后一次构建出来的菜单模板；e2e 用它断言菜单结构与 command id。 */
  menuTemplate: NativeMenuItem[] = []

  #windowActions(): WindowMenuActions {
    const state = this.store.getState()
    const open: string[] = []
    const groups = Object.values(state.groups).sort(
      (a, b) => this.#groupOrder(a.id) - this.#groupOrder(b.id),
    )
    for (const group of groups) {
      for (const tabId of group.tabIds) {
        const tab = state.tabs[tabId]
        if (!tab) continue
        const type = this.#typeMap.get(tab.typeId)
        if (!type?.singleton) continue
        if (!open.includes(type.id)) open.push(type.id)
      }
    }
    // 实例化窗口按组的叠放顺序、组内按标签顺序列出来。
    const instances = groups.flatMap((group) =>
      group.tabIds.flatMap((tabId) => {
        const tab = state.tabs[tabId]
        if (!tab) return []
        const type = this.#typeMap.get(tab.typeId)
        return type?.singleton ? [] : [{ tabId: tab.id, title: tab.title }]
      }),
    )
    return { open, instances }
  }

  scheduleMenuRebuild(): void {
    if (this.#menuTimer) return
    this.#menuTimer = setTimeout(() => {
      this.#menuTimer = null
      this.rebuildMenu()
    }, MENU_DEBOUNCE_MS)
  }

  async dispatchCommand(commandId: string, args?: Record<string, unknown>): Promise<void> {
    // 菜单里的窗口项不经过插件：window.new:<typeId> 走创建路由，window.show:<typeId>
    // 找到已经在跑的窗口并把它提上来（单例类型打勾项就是这条路）。
    if (commandId.startsWith('window.new:')) {
      await this.createWindow({ typeId: commandId.slice('window.new:'.length) })
      return
    }
    if (commandId.startsWith('preset.')) {
      await this.#runPresetCommand(commandId)
      return
    }
    if (commandId.startsWith('window.focus-tab:')) {
      const tabId = commandId.slice('window.focus-tab:'.length)
      if (this.getTab(tabId)) this.activateTab(tabId)
      return
    }
    if (commandId.startsWith('window.show:')) {
      const typeId = commandId.slice('window.show:'.length)
      const state = this.store.getState()
      const groups = Object.values(state.groups).sort(
        (a, b) => this.#groupOrder(a.id) - this.#groupOrder(b.id),
      )
      for (const group of groups) {
        const tabId = group.tabIds.find((id) => state.tabs[id]?.typeId === typeId)
        if (!tabId) continue
        this.activateTab(tabId)
        return
      }
      await this.createWindow({ typeId })
      return
    }
    this.closeContextMenu()
    if (commandId.startsWith('tab.')) {
      await this.#runTabCommand(commandId, args ?? {})
      return
    }
    const builtin = new Set([
      'app.quit',
      'app.closeFocusedWindow',
      'app.saveActiveTab',
      'app.undo',
      'app.redo',
      'app.openFolderWindow',
      'app.maximizeFocusedWindow',
      'app.plugins',
      'app.about',
    ])
    if (builtin.has(commandId)) {
      await this.#runBuiltin(commandId)
      return
    }
    const command = this.#commandMap.get(commandId)
    if (!command) {
      this.toast('error', `命令未注册：${commandId}`)
      return
    }
    const focused = this.focusedWindow()
    const payload = { commandId, args: args ?? null, windowId: focused?.id ?? null }
    try {
      if (command.target === 'plugin') {
        await this.hub.request('main', `plugin:${command.pluginId}`, 'command.execute', payload, {
          timeoutMs: USER_INTERACTION_TIMEOUT_MS,
        })
        return
      }
      if (command.target === 'focused-ui') {
        if (!focused) {
          this.toast('info', '先选择一个窗口')
          return
        }
        await this.hub.request('main', `win:${focused.id}`, 'window.command', payload, {
          timeoutMs: USER_INTERACTION_TIMEOUT_MS,
        })
        return
      }
      this.toast('error', `命令 target 不支持执行：${command.target ?? '空'}`)
    } catch (error) {
      this.toast('error', messageOf(error))
    }
  }

  /** 让焦点窗口处理文本撤销；返回 true 表示它真的动了（布局不要跟着动）。 */
  async #undoInFocusedWindow(commandId: string): Promise<boolean> {
    const tab = this.focusedWindow()
    if (!tab) return false
    try {
      const result = await this.hub.request<{ handled?: boolean }>(
        'main',
        `win:${tab.id}`,
        'window.command',
        { commandId },
        { timeoutMs: 1_500 },
      )
      return result?.handled === true
    } catch {
      return false
    }
  }

  async #runBuiltin(commandId: string): Promise<void> {
    const focused = this.focusedWindow()
    switch (commandId) {
      case 'app.quit':
        window.host.quit()
        return
      case 'app.closeFocusedWindow': {
        const group = this.focusedGroup()
        if (group) await this.closeWindow(group.id)
        return
      }
      case 'app.saveActiveTab': {
        const tab = this.focusedWindow()
        if (!tab) {
          this.toast('info', '先选择一个窗口')
          return
        }
        try {
          // 走和「关闭时保存全部」同一条主题：插件不实现就没有 window.save，这里会超时。
          const result = await this.hub.request<{ saved?: boolean; supported?: boolean }>(
            'main',
            `win:${tab.id}`,
            'window.save',
            {},
            { timeoutMs: USER_INTERACTION_TIMEOUT_MS },
          )
          if (result?.saved) this.toast('info', `已保存「${tab.title}」`)
          else this.toast('info', `「${tab.title}」没有可保存的内容`)
        } catch {
          this.toast('error', `「${tab.title}」不支持保存`)
        }
        return
      }
      case 'app.undo':
      case 'app.redo': {
        // 先问焦点窗口：文本编辑器能撤就撤文本，它说没处理（或没有焦点窗口）才撤布局。
        if (await this.#undoInFocusedWindow(commandId)) return
        if (commandId === 'app.undo') this.layoutUndo()
        else this.layoutRedo()
        return
      }
      case 'app.openFolderWindow': {
        const existing = Object.values(this.store.getState().tabs).find(
          (tab) => tab.typeId === 'folder',
        )
        if (existing) this.activateTab(existing.id)
        else {
          const { id, tabId } = await this.createWindow({ typeId: 'folder' })
          this.focusWindow(id)
          this.activateTab(tabId)
        }
        return
      }
      case 'app.maximizeFocusedWindow':
        this.toggleMaximize(focused?.id ?? null)
        return
      case 'app.plugins': {
        const lines = this.registry.plugins.map(
          (plugin) =>
            `${plugin.name} ${plugin.version} — ${plugin.state}${plugin.hasMain ? '（有主模块）' : ''}${plugin.error ? `：${plugin.error}` : ''}`,
        )
        await window.host.message({
          title: `已加载插件（${this.registry.plugins.length}）`,
          message: lines.join('\n') || '没有插件',
        })
        return
      }
      case 'app.about':
        await window.host.message({
          title: '关于 StoryMaker',
          message: `StoryMaker ${this.bootstrap.frameworkVersion}\nElectron 桌面窗口框架`,
        })
        return
      default:
        return
    }
  }

  /* ------------------------------ 持久化 ------------------------------ */

  /* ------------------------------ 布局预设 ------------------------------ */

  get presets(): LayoutPreset[] {
    return this.store.getState().presets
  }

  /** 存一份当前布局；不给名字时自动取名「布局 N」（N 取没被占用的最小序号）。 */
  savePreset(name?: string): LayoutPreset {
    const taken = new Set(this.presets.map((preset) => preset.name))
    let index = 1
    while (taken.has(`布局 ${index}`)) index += 1
    const snap = this.#presetSnapshot()
    const preset: LayoutPreset = {
      id: crypto.randomUUID(),
      name: name?.trim() || `布局 ${index}`,
      savedAt: new Date().toISOString(),
      focusedId: snap.focusedId,
      zCounter: snap.zCounter,
      groups: snap.groups,
    }
    this.store.setState((state) => ({ presets: [...state.presets, preset] }))
    this.scheduleMenuRebuild()
    this.scheduleSave()
    return preset
  }

  renamePreset(id: string, name: string): boolean {
    const next = name.trim()
    if (!next) return false
    const preset = this.presets.find((item) => item.id === id)
    if (!preset) return false
    this.store.setState((state) => ({
      presets: state.presets.map((item) => (item.id === id ? { ...item, name: next } : item)),
    }))
    this.scheduleMenuRebuild()
    this.scheduleSave()
    return true
  }

  /** 用当前窗口覆盖预设内容，名字与 id 不变。 */
  overwritePreset(id: string): boolean {
    if (!this.presets.some((item) => item.id === id)) return false
    const snap = this.#presetSnapshot()
    this.store.setState((state) => ({
      presets: state.presets.map((item) =>
        item.id === id
          ? {
              ...item,
              savedAt: new Date().toISOString(),
              focusedId: snap.focusedId,
              zCounter: snap.zCounter,
              groups: snap.groups,
            }
          : item,
      ),
    }))
    this.scheduleMenuRebuild()
    this.scheduleSave()
    return true
  }

  deletePreset(id: string): boolean {
    if (!this.presets.some((item) => item.id === id)) return false
    this.store.setState((state) => ({ presets: state.presets.filter((item) => item.id !== id) }))
    this.scheduleMenuRebuild()
    this.scheduleSave()
    return true
  }

  /** 应用预设前先确认：这会关掉当前所有窗口。 */
  async applyPreset(id: string): Promise<boolean> {
    const preset = this.presets.find((item) => item.id === id)
    if (!preset) return false
    const choice = await window.host.confirm({
      title: '应用布局',
      message: `用「${preset.name}」替换当前窗口？`,
      detail: '当前打开的窗口会被关掉，没保存的修改不会保留。',
      buttons: ['取消', '应用'],
      cancelId: 0,
      defaultId: 1,
    })
    if (choice !== 1) return false
    this.#recordLayout('应用预设')
    this.#replaceWithPreset(preset)
    return true
  }

  /**
   * 用预设重建全部窗口。
   *
   * id 一律重新分配：预设里的组/标签 id 可能和当前窗口撞车，直接沿用会让
   * 端点注册和 React 的 key 都乱掉。几何、叠放、标签顺序与活跃标签照抄。
   */
  /** 预设只记「窗口怎么摆」，不记内部信息（打开的文件夹、文件等）。 */
  #presetSnapshot(): WorkspaceSnapshot {
    const snap = this.snapshot()
    return {
      ...snap,
      groups: snap.groups.map((group) => ({
        ...group,
        tabs: group.tabs.map((tab) => ({ ...tab, sessionState: null })),
      })),
    }
  }

  /** 应用预设时，同类型（同去重键优先）的已开窗口把内部信息借给新窗口。 */
  #reuseSessionStates(): { byKey: Map<string, unknown>; byType: Map<string, unknown> } {
    const byKey = new Map<string, unknown>()
    const byType = new Map<string, unknown>()
    for (const tab of Object.values(this.store.getState().tabs)) {
      if (tab.sessionState === null || tab.sessionState === undefined) continue
      byType.set(tab.typeId, tab.sessionState)
      byKey.set(`${tab.typeId}\u0000${tab.dedupeKey ?? ''}`, tab.sessionState)
    }
    return { byKey, byType }
  }

  #replaceWithPreset(preset: LayoutPreset): void {
    const before = this.store.getState()
    const reuse = this.#reuseSessionStates()
    for (const tabId of Object.keys(before.tabs)) {
      this.hub.unregisterEndpoint(`win:${tabId}`)
      this.#frames.delete(tabId)
      this.#initSent.delete(tabId)
      this.#loaded.delete(tabId)
      this.#broadcastWindowEvent('window.closed', before.tabs[tabId]!)
    }
    this.store.setState({ groups: {}, tabs: {}, focusedId: null, drag: null, guides: [] })
    this.#seq = 0
    this.#gseq = 0
    this.#z = 0

    const desktop = this.desktop()
    const groupMap = new Map<string, string>()
    for (const persisted of [...preset.groups].sort((a, b) => a.z - b.z)) {
      const tabs: TabView[] = []
      for (const persistedTab of persisted.tabs) {
        const type = this.#typeMap.get(persistedTab.typeId)
        if (!type || type.pluginId !== persistedTab.pluginId) continue
        if (!this.#pluginEnabled(persistedTab.pluginId)) continue
        tabs.push(
          this.#insertTab({
            id: `w${++this.#seq}`,
            typeId: type.id,
            pluginId: persistedTab.pluginId,
            title: persistedTab.title || type.title,
            dedupeKey: persistedTab.dedupeKey ?? undefined,
            sessionState:
              reuse.byKey.get(`${persistedTab.typeId}\u0000${persistedTab.dedupeKey ?? ''}`) ??
              reuse.byType.get(persistedTab.typeId) ??
              persistedTab.sessionState ??
              null,
            minSize: type.minSize ?? MIN_WINDOW_SIZE,
            resizable: type.resizable !== false,
            context: {},
          }),
        )
      }
      if (tabs.length === 0) continue
      const minSize = tabs.reduce(
        (size, tab) => ({
          width: Math.max(size.width, tab.minSize.width),
          height: Math.max(size.height, tab.minSize.height),
        }),
        MIN_WINDOW_SIZE,
      )
      const maximized = persisted.displayState === 'maximized'
      const base = persisted.geometry
      const geometry = maximized
        ? maximizedRect(desktop, MAXIMIZE_INSET)
        : clampRect(base, desktop, minSize)
      const groupId = `g${++this.#gseq}`
      groupMap.set(persisted.id, groupId)
      const group: GroupView = {
        id: groupId,
        geometry,
        displayState: maximized ? 'maximized' : 'normal',
        z: persisted.z,
        restoreGeometry: maximized ? persisted.restoreGeometry ?? base : undefined,
        activeTabId: tabs.some((tab) => tab.id === persisted.activeTabId)
          ? tabs.find((tab) => tab.id === persisted.activeTabId)!.id
          : tabs[0]!.id,
        tabIds: tabs.map((tab) => tab.id),
      }
      this.store.setState((state) => {
        const nextTabs = { ...state.tabs }
        for (const tab of tabs) nextTabs[tab.id] = { ...nextTabs[tab.id]!, groupId }
        return { groups: { ...state.groups, [groupId]: group }, tabs: nextTabs }
      })
      this.#z = Math.max(this.#z, persisted.z)
    }

    this.#z = Math.max(this.#z, preset.zCounter)
    this.store.setState({ zCounter: this.#z })
    const focused = preset.focusedId ? groupMap.get(preset.focusedId) : undefined
    const target = focused ?? Object.values(this.store.getState().groups).sort((a, b) => b.z - a.z)[0]?.id
    if (target) this.focusWindow(target, { raise: false, silent: true })
    this.scheduleMenuRebuild()
    this.scheduleSave()
    this.#mirrorWindows()
  }

  async #runPresetCommand(commandId: string): Promise<void> {
    if (commandId === 'preset.save') {
      const taken = new Set(this.presets.map((preset) => preset.name))
      let index = 1
      while (taken.has(`布局 ${index}`)) index += 1
      const name = await this.askPrompt({
        title: '保存为新预设',
        label: '预设名称',
        value: `布局 ${index}`,
      })
      if (name === null) return
      const preset = this.savePreset(name)
      this.toast('info', `已保存「${preset.name}」`)
      return
    }
    const [action, id] = (() => {
      const rest = commandId.slice('preset.'.length)
      const colon = rest.indexOf(':')
      return colon < 0 ? [rest, ''] : [rest.slice(0, colon), rest.slice(colon + 1)]
    })() as [string, string]
    const preset = this.presets.find((item) => item.id === id)
    if (!preset) return
    if (action === 'apply') {
      await this.applyPreset(id)
      return
    }
    if (action === 'rename') {
      const name = await this.askPrompt({
        title: '重命名布局',
        label: '布局名称',
        value: preset.name,
      })
      if (name && this.renamePreset(id, name)) this.toast('info', `已改名为「${name.trim()}」`)
      return
    }
    if (action === 'overwrite') {
      const choice = await window.host.confirm({
        title: '覆盖预设',
        message: `用当前布局覆盖「${preset.name}」？`,
        detail: '原来的窗口摆放会被替换掉。',
        buttons: ['取消', '覆盖'],
        cancelId: 0,
        defaultId: 1,
      })
      if (choice !== 1) return
      this.overwritePreset(id)
      this.toast('info', `「${preset.name}」已更新为当前布局`)
      return
    }
    if (action === 'delete') {
      const choice = await window.host.confirm({
        title: '删除布局',
        message: `删除「${preset.name}」？`,
        detail: '当前窗口不会受影响。',
        buttons: ['取消', '删除'],
        cancelId: 0,
        defaultId: 1,
      })
      if (choice === 1) {
        this.deletePreset(id)
        this.toast('info', `已删除「${preset.name}」`)
      }
    }
  }

  /* ------------------------------- 输入弹窗 ------------------------------- */

  #promptResolve: ((value: string | null) => void) | null = null

  askPrompt(options: PromptState): Promise<string | null> {
    this.#promptResolve?.(null)
    return new Promise((resolve) => {
      this.#promptResolve = resolve
      this.store.setState({ prompt: options })
    })
  }

  resolvePrompt(value: string | null): void {
    const resolve = this.#promptResolve
    this.#promptResolve = null
    this.store.setState({ prompt: null })
    resolve?.(value)
  }

  snapshot(): WorkspaceSnapshot {
    const { groups, tabs, focusedId } = this.store.getState()
    const records: GroupRecord[] = Object.values(groups)
      .sort((a, b) => a.z - b.z)
      .map((group) => ({
        id: group.id,
        geometry: group.geometry,
        displayState: group.displayState,
        z: group.z,
        restoreGeometry: group.restoreGeometry,
        activeTabId: group.activeTabId,
        tabs: group.tabIds
          .map((id) => tabs[id])
          .filter((tab): tab is TabView => Boolean(tab))
          .map((tab) => ({
            id: tab.id,
            typeId: tab.typeId,
            pluginId: tab.pluginId,
            title: tab.title,
            dedupeKey: tab.dedupeKey,
            minSize: tab.minSize,
            resizable: tab.resizable,
            sessionState: tab.sessionState,
            context: tab.context,
          })),
      }))
    return buildWorkspace(records, focusedId, this.#z, new Date(), this.presets, this.desktop())
  }

  scheduleSave(): void {
    if (this.#saveTimer) clearTimeout(this.#saveTimer)
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null
      void this.saveNow()
    }, SAVE_DEBOUNCE_MS)
  }

  async saveNow(): Promise<boolean> {
    try {
      const result = await window.host.saveWorkspace(this.snapshot())
      if (!result.ok) {
        if (!this.#saveErrorShown) {
          this.#saveErrorShown = true
          this.toast('error', `布局保存失败：${result.error ?? '未知错误'}`)
        }
        return false
      }
      return true
    } catch (error) {
      console.error('保存布局失败', error)
      return false
    }
  }

  async flush(): Promise<void> {
    if (this.#saveTimer) {
      clearTimeout(this.#saveTimer)
      this.#saveTimer = null
    }
    try {
      await this.saveNow()
    } finally {
      window.host.beforeQuitDone()
    }
  }

  #mirrorWindows(): void {
    const state = this.store.getState()
    const info = Object.values(state.tabs)
      .filter((tab) => Boolean(state.groups[tab.groupId]))
      .sort((a, b) => (state.groups[a.groupId]?.z ?? 0) - (state.groups[b.groupId]?.z ?? 0))
      .map((tab) => this.#windowInfo(tab))
    try {
      window.host.updateWindows(info)
    } catch {
      // preload 缺失时忽略。
    }
  }

  /* -------------------------------- 事件 -------------------------------- */

  #broadcastWindowEvent(
    topic: 'window.created' | 'window.closed' | 'window.focused' | 'window.geometry',
    view: TabView,
  ): void {
    if (!this.#hub) return
    const payload = this.#windowInfo(view)
    this.hub.emit('main', `plugin:${view.pluginId}`, topic, payload)
    if (topic === 'window.created' || topic === 'window.geometry' || topic === 'window.closed') {
      this.hub.emit('main', `win:${view.id}`, topic, payload)
    }
    if (topic === 'window.focused') {
      this.postToWindow(view.id, { type: 'sm:focus', focused: true })
    }
  }

  #onDesktopResize(): void {
    const previous = this.store.getState().desktop
    const desktop = initialDesktop()
    const state = this.store.getState()
    const normal = Object.values(state.groups).filter((group) => group.displayState !== 'maximized')
    const scaled = new Map(
      rescaleLayout(
        normal.map((group) => ({ id: group.id, rect: group.geometry })),
        previous,
        desktop,
      ).map((item) => [item.id, item.rect]),
    )
    const groups: Record<string, GroupView> = {}
    for (const [id, group] of Object.entries(state.groups)) {
      const geometry =
        group.displayState === 'maximized'
          ? maximizedRect(desktop, MAXIMIZE_INSET)
          : clampRect(scaled.get(id) ?? group.geometry, desktop, this.#minSizeOf(group))
      groups[id] = { ...group, geometry }
    }
    this.store.setState({ desktop, groups })
    this.scheduleSave()
    this.scheduleMenuRebuild()
  }

  toast(kind: 'info' | 'error', message: string): void {
    if (this.#toastTimer) clearTimeout(this.#toastTimer)
    this.store.setState({ toast: { id: Date.now(), kind, message } })
    this.#toastTimer = setTimeout(() => {
      this.store.setState({ toast: null })
      this.#toastTimer = null
    }, 4000)
  }

  dismissToast(): void {
    if (this.#toastTimer) clearTimeout(this.#toastTimer)
    this.#toastTimer = null
    this.store.setState({ toast: null })
  }

  #pluginEnabled(pluginId: string): boolean {
    return this.registry.plugins.some((plugin) => plugin.id === pluginId && plugin.enabled)
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#hub?.dispose()
    this.#hub = null
  }
}

export const shellRuntime = new ShellRuntime()
export { shellRuntime as runtime }
