import { createStore } from 'zustand/vanilla'
import {
  BusHub,
  buildWorkspace,
  checkSessionState,
  clampRect,
  evaluateWhen,
  maximizedRect,
  rectForNewWindow,
  snapMove,
  snapResize,
  type Guide,
  type ResizeHandle,
  type SnapResult,
} from '@storymaker/framework'
import {
  BEFORE_CLOSE_TIMEOUT_MS,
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
  type WindowInfo,
  type WindowRecord,
  type WorkspaceSnapshot,
} from '@storymaker/manifest'
import { buildNativeMenu } from './menu'

export const TITLEBAR_HEIGHT = 34
export const MAXIMIZE_INSET = 8
const SAVE_DEBOUNCE_MS = 400
const MENU_DEBOUNCE_MS = 100
const READY_WAIT_MS = 10_000

export interface WindowView extends WindowRecord {
  iframeReady: boolean
  url: string
  nonce: string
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

export interface DragState {
  windowId: string
  mode: 'move' | 'resize'
  handle: ResizeHandle | null
}

export interface ShellState {
  phase: 'loading' | 'ready' | 'error'
  error: string | null
  bootstrap: BootstrapPayload | null
  windows: Record<string, WindowView>
  focusedId: string | null
  zCounter: number
  desktop: { width: number; height: number }
  contextMenu: ContextMenuState | null
  toast: ToastState | null
  drag: DragState | null
  guides: Guide[]
  warnings: string[]
}

const initialDesktop = (): { width: number; height: number } => ({
  width: Math.max(320, document.documentElement.clientWidth || window.innerWidth),
  height: Math.max(240, document.documentElement.clientHeight || window.innerHeight),
})

export const shellStore = createStore<ShellState>(() => ({
  phase: 'loading',
  error: null,
  bootstrap: null,
  windows: {},
  focusedId: null,
  zCounter: 0,
  desktop: initialDesktop(),
  contextMenu: null,
  toast: null,
  drag: null,
  guides: [],
  warnings: [],
}))

interface CreateWindowInput {
  typeId: string
  params?: unknown
  dedupeKey?: string
  geometry?: Rect
  title?: string
}

interface InsertWindowInput {
  id: string
  typeId: string
  pluginId: string
  title: string
  geometry: Rect
  displayState: 'normal' | 'maximized'
  z: number
  dedupeKey?: string
  sessionState: unknown
  restoreGeometry?: Rect
  minSize: { width: number; height: number }
  resizable: boolean
  context: Record<string, unknown>
}

const messageOf = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error) return String((error as BusError).message)
  return String(error)
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`)
    await delay(50)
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
  #saveTimer: ReturnType<typeof setTimeout> | null = null
  #menuTimer: ReturnType<typeof setTimeout> | null = null
  #toastTimer: ReturnType<typeof setTimeout> | null = null
  #frames = new Map<string, HTMLIFrameElement>()
  #initSent = new Set<string>()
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

      this.rebuildMenu()
      this.store.setState({ phase: 'ready' })
      this.scheduleSave()

      if (new URLSearchParams(window.location.search).get('smoke') === '1') {
        void this.#runSmoke()
      }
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
      return this.getWindowView(id) ? this.#windowInfo(this.getWindowView(id)!) : null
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
      if (typeof title === 'string' && title.length > 0) this.patchWindow(id, { title })
      return { ok: true }
    })
    hub.handle('main', 'window.setState', async (payload) => {
      const { id, state } = payload as { id: string; state: unknown }
      const check = checkSessionState(state)
      if (!check.ok) throw busError('E_STATE_TOO_LARGE', check.error ?? '会话状态过大')
      this.patchWindow(id, { sessionState: state })
      this.scheduleSave()
      return { ok: true }
    })
    hub.handle('main', 'layout.snapshot', async () => this.snapshot())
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

  getWindowView(id: string): WindowView | undefined {
    return this.store.getState().windows[id]
  }

  focusedWindow(): WindowView | null {
    const { focusedId, windows } = this.store.getState()
    return focusedId ? windows[focusedId] ?? null : null
  }

  #windowInfo(view: WindowView): WindowInfo {
    return {
      id: view.id,
      typeId: view.typeId,
      pluginId: view.pluginId,
      title: view.title,
      geometry: view.geometry,
      displayState: view.displayState,
      z: view.z,
      focused: this.store.getState().focusedId === view.id,
      dedupeKey: view.dedupeKey,
      ready: view.iframeReady,
    }
  }

  queryWindows(query: unknown): WindowInfo[] {
    const { typeId, pluginId, dedupeKey, params } = (query ?? {}) as {
      typeId?: string
      pluginId?: string
      dedupeKey?: string
      params?: unknown
    }
    const paramsJson = params === undefined ? null : JSON.stringify(params)
    return Object.values(this.store.getState().windows)
      .filter((view) => !typeId || view.typeId === typeId)
      .filter((view) => !pluginId || view.pluginId === pluginId)
      .filter((view) => dedupeKey === undefined || view.dedupeKey === dedupeKey)
      .filter(
        (view) =>
          paramsJson === null ||
          JSON.stringify(view.sessionState) === paramsJson,
      )
      .sort((a, b) => a.z - b.z)
      .map((view) => this.#windowInfo(view))
  }

  #insertWindow(input: InsertWindowInput): WindowView {
    const type = this.#typeMap.get(input.typeId)
    const nonce = crypto.randomUUID()
    const view: WindowView = {
      id: input.id,
      typeId: input.typeId,
      pluginId: input.pluginId,
      title: input.title,
      geometry: input.geometry,
      displayState: input.displayState,
      z: input.z,
      focused: false,
      dedupeKey: input.dedupeKey,
      restoreGeometry: input.restoreGeometry,
      minSize: input.minSize,
      resizable: input.resizable,
      sessionState: input.sessionState,
      context: input.context,
      ready: false,
      iframeReady: false,
      nonce,
      url: type ? this.#windowUrl(type, input.id, nonce) : 'about:blank',
    }
    this.store.setState((state) => ({ windows: { ...state.windows, [view.id]: view } }))
    this.hub.registerEndpoint(
      `win:${view.id}`,
      (envelope) => this.postToWindow(view.id, { type: 'sm:bus', envelope }),
      { ready: false },
    )
    this.#mirrorWindows()
    return view
  }

  async createWindow(
    input: CreateWindowInput,
    options: { silent?: boolean } = {},
  ): Promise<{ id: string; created: boolean }> {
    const type = this.#typeMap.get(input.typeId)
    if (!type) throw busError('E_NOT_FOUND', `窗口类型 ${input.typeId} 未注册`)
    if (!this.#pluginEnabled(type.pluginId)) {
      throw busError('E_PLUGIN_DISABLED', `插件 ${type.pluginId} 未启用`)
    }
    const state = this.store.getState()
    const dedupeKey = input.dedupeKey
    const existing = Object.values(state.windows).find((view) => {
      if (view.typeId !== type.id) return false
      if (type.singleton) return true
      return dedupeKey !== undefined && view.dedupeKey === dedupeKey
    })
    if (existing) {
      this.focusWindow(existing.id)
      return { id: existing.id, created: false }
    }

    const desktop = this.desktop()
    const minSize = type.minSize ?? MIN_WINDOW_SIZE
    const focused = this.focusedWindow()
    const geometry = clampRect(
      input.geometry ??
        rectForNewWindow(desktop, type.defaultSize, focused ? focused.geometry : null, minSize),
      desktop,
      minSize,
    )
    const id = `w${++this.#seq}`
    const view = this.#insertWindow({
      id,
      typeId: type.id,
      pluginId: type.pluginId,
      title: input.title ?? type.title,
      geometry,
      displayState: 'normal',
      z: ++this.#z,
      dedupeKey,
      sessionState: input.params ?? null,
      minSize,
      resizable: type.resizable !== false,
      context: {},
    })
    this.store.setState({ zCounter: this.#z })
    if (!options.silent) this.focusWindow(view.id)
    this.#broadcastWindowEvent('window.created', view)
    this.scheduleMenuRebuild()
    this.scheduleSave()
    return { id, created: true }
  }

  #restoreWorkspace(snapshot: WorkspaceSnapshot | null): boolean {
    if (!snapshot || snapshot.windows.length === 0) return false
    const desktop = this.desktop()
    const sorted = [...snapshot.windows].sort((a, b) => a.z - b.z)
    let restored = 0
    for (const persisted of sorted) {
      const type = this.#typeMap.get(persisted.typeId)
      if (!type || type.pluginId !== persisted.pluginId) {
        this.toast('info', `跳过未安装的窗口：${persisted.typeId}`)
        continue
      }
      if (!this.#pluginEnabled(persisted.pluginId)) continue
      const minSize = type.minSize ?? MIN_WINDOW_SIZE
      const maximized = persisted.displayState === 'maximized'
      const base = persisted.geometry
      const geometry = maximized ? maximizedRect(desktop, MAXIMIZE_INSET) : clampRect(base, desktop, minSize)
      this.#insertWindow({
        id: persisted.id,
        typeId: type.id,
        pluginId: persisted.pluginId,
        title: persisted.title || type.title,
        geometry,
        displayState: maximized ? 'maximized' : 'normal',
        z: persisted.z,
        dedupeKey: persisted.dedupeKey ?? undefined,
        sessionState: persisted.sessionState ?? null,
        restoreGeometry: maximized ? persisted.restoreGeometry ?? base : undefined,
        minSize,
        resizable: type.resizable !== false,
        context: {},
      })
      const suffix = Number.parseInt(persisted.id.replace(/^w/, ''), 10)
      if (Number.isFinite(suffix)) this.#seq = Math.max(this.#seq, suffix)
      this.#z = Math.max(this.#z, persisted.z)
      restored += 1
    }
    if (restored === 0) return false
    this.#z = Math.max(this.#z, snapshot.zCounter)
    this.store.setState({ zCounter: this.#z })
    const target = snapshot.focusedId ? this.store.getState().windows[snapshot.focusedId] : null
    if (target) this.focusWindow(target.id)
    this.#mirrorWindows()
    return true
  }

  focusWindow(id: string, options: { raise?: boolean; silent?: boolean } = {}): void {
    const view = this.getWindowView(id)
    if (!view) return
    const raise = options.raise !== false
    const z = raise ? ++this.#z : view.z
    this.store.setState((state) => {
      const windows: Record<string, WindowView> = {}
      for (const [key, value] of Object.entries(state.windows)) {
        windows[key] = { ...value, focused: key === id, z: key === id ? z : value.z }
      }
      return { windows, focusedId: id, zCounter: this.#z }
    })
    if (!options.silent) {
      const next = this.getWindowView(id)
      if (next) this.#broadcastWindowEvent('window.focused', next)
    }
    this.postToWindow(id, { type: 'sm:focus', focused: true })
    this.scheduleMenuRebuild()
    this.scheduleSave()
    this.#mirrorWindows()
  }

  clearFocus(): void {
    this.store.setState((state) => {
      const windows: Record<string, WindowView> = {}
      for (const [key, value] of Object.entries(state.windows)) windows[key] = { ...value, focused: false }
      return { windows, focusedId: null }
    })
    this.scheduleMenuRebuild()
    this.scheduleSave()
    this.#mirrorWindows()
  }

  async closeWindow(id: string, force = false): Promise<void> {
    const view = this.getWindowView(id)
    if (!view) return
    if (!force) {
      try {
        const result = await this.hub.request<{ allow?: boolean }>(
          'main',
          `win:${id}`,
          'window.before-close',
          {},
          { timeoutMs: BEFORE_CLOSE_TIMEOUT_MS + 200 },
        )
        if (!result || result.allow === false) return
      } catch {
        // 超时/未就绪按允许关闭处理：卡死的窗口不能把应用拖住。
      }
    }
    const current = this.getWindowView(id)
    if (!current) return
    this.hub.unregisterEndpoint(`win:${id}`)
    this.#frames.delete(id)
    this.#initSent.delete(id)
    this.store.setState((state) => {
      const windows = { ...state.windows }
      delete windows[id]
      const remaining = Object.values(windows)
      let focusedId = state.focusedId === id ? null : state.focusedId
      if (!focusedId && remaining.length > 0) {
        focusedId = remaining.sort((a, b) => b.z - a.z)[0]?.id ?? null
        for (const key of Object.keys(windows)) {
          windows[key] = { ...windows[key]!, focused: key === focusedId }
        }
      }
      return { windows, focusedId }
    })
    this.#broadcastWindowEvent('window.closed', current)
    this.scheduleMenuRebuild()
    this.scheduleSave()
    this.#mirrorWindows()
  }

  patchWindow(id: string, patch: Partial<WindowView>): void {
    const view = this.getWindowView(id)
    if (!view) return
    this.store.setState((state) => ({
      windows: { ...state.windows, [id]: { ...state.windows[id]!, ...patch } },
    }))
  }

  setTitle(id: string, title: string): void {
    if (!title) return
    this.patchWindow(id, { title })
    this.scheduleSave()
  }

  updateContext(id: string, patch: Record<string, unknown>): void {
    const view = this.getWindowView(id)
    if (!view) return
    this.patchWindow(id, { context: { ...view.context, ...patch } })
    this.scheduleMenuRebuild()
    this.scheduleSave()
  }

  maximizeWindow(id: string | null): void {
    if (!id) return
    const view = this.getWindowView(id)
    if (!view || view.displayState === 'maximized') return
    this.patchWindow(id, {
      displayState: 'maximized',
      restoreGeometry: view.geometry,
      geometry: maximizedRect(this.desktop(), MAXIMIZE_INSET),
    })
    const next = this.getWindowView(id)
    if (next) this.#broadcastWindowEvent('window.geometry', next)
    this.scheduleMenuRebuild()
    this.scheduleSave()
  }

  restoreWindow(id: string | null): void {
    if (!id) return
    const view = this.getWindowView(id)
    if (!view || view.displayState !== 'maximized') return
    const geometry = clampRect(
      view.restoreGeometry ?? { ...view.geometry, x: 48, y: 48 },
      this.desktop(),
      view.minSize,
    )
    this.patchWindow(id, { displayState: 'normal', geometry, restoreGeometry: undefined })
    const next = this.getWindowView(id)
    if (next) this.#broadcastWindowEvent('window.geometry', next)
    this.scheduleMenuRebuild()
    this.scheduleSave()
  }

  toggleMaximize(id: string | null): void {
    if (!id) return
    const view = this.getWindowView(id)
    if (!view) return
    if (view.displayState === 'maximized') this.restoreWindow(id)
    else this.maximizeWindow(id)
  }

  /** 最大化窗口被拖动时：先还原，返回跟随指针的矩形。 */
  beginMove(id: string, pointerX: number, pointerY: number): Rect | null {
    const view = this.getWindowView(id)
    if (!view) return null
    if (view.displayState !== 'maximized') return view.geometry
    const size = view.restoreGeometry ?? {
      width: Math.min(760, this.desktop().width - 80),
      height: Math.min(520, this.desktop().height - 80),
      x: 0,
      y: 0,
    }
    const rect = clampRect(
      {
        x: pointerX - size.width / 2,
        y: pointerY - 8,
        width: size.width,
        height: size.height,
      },
      this.desktop(),
      view.minSize,
    )
    this.patchWindow(id, { displayState: 'normal', geometry: rect, restoreGeometry: undefined })
    return rect
  }

  otherRects(id: string): Rect[] {
    return Object.values(this.store.getState().windows)
      .filter((view) => view.id !== id)
      .map((view) => view.geometry)
  }

  snapMoveRect(id: string, rect: Rect): SnapResult {
    return snapMove(rect, this.desktop(), this.otherRects(id))
  }

  snapResizeRect(id: string, rect: Rect, handle: ResizeHandle): SnapResult {
    const view = this.getWindowView(id)
    return snapResize(rect, handle, this.desktop(), this.otherRects(id), view?.minSize ?? MIN_WINDOW_SIZE)
  }

  applyRect(id: string, rect: Rect, guides: Guide[] = []): void {
    this.patchWindow(id, { geometry: clampRect(rect, this.desktop(), this.getWindowView(id)?.minSize) })
    this.store.setState({ guides })
  }

  commitInteraction(id: string): void {
    this.store.setState({ guides: [], drag: null })
    const view = this.getWindowView(id)
    if (view) this.#broadcastWindowEvent('window.geometry', view)
    this.scheduleSave()
    this.#mirrorWindows()
  }

  setDrag(drag: DragState | null): void {
    this.store.setState({ drag })
  }

  desktop(): { width: number; height: number } {
    return this.store.getState().desktop
  }

  /* ------------------------------ iframe 桥 ------------------------------ */

  attachFrame(id: string, frame: HTMLIFrameElement): void {
    this.#frames.set(id, frame)
  }

  detachFrame(id: string, frame: HTMLIFrameElement): void {
    if (this.#frames.get(id) === frame) this.#frames.delete(id)
  }

  frameLoaded(id: string): void {
    this.#initSent.delete(id)
    this.patchWindow(id, { iframeReady: false })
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
    const view = this.getWindowView(id)
    const frame = this.#frames.get(id)
    if (!view || !frame || !frame.contentWindow) return
    frame.contentWindow.postMessage(
      {
        type: 'sm:init',
        init: {
          bootstrap: this.bootstrap,
          state: view.sessionState ?? null,
          context: view.context,
          focused: this.store.getState().focusedId === id,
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
        const expected = this.getWindowView(id)?.nonce
        if (message.nonce && expected && message.nonce !== expected) return
        this.#markReady(id)
        break
      }
      case 'sm:activate': {
        if (this.store.getState().focusedId !== id) this.focusWindow(id)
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
        this.patchWindow(id, { sessionState: check.value })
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
        const view = this.getWindowView(id)
        if (!view) return
        const x = view.geometry.x + Number(message.x ?? 0)
        const y = view.geometry.y + TITLEBAR_HEIGHT + Number(message.y ?? 0)
        this.openContextMenu(view, String(message.scope ?? 'window'), x, y)
        break
      }
      case 'sm:log': {
        const level = message.level === 'error' ? 'error' : message.level === 'warn' ? 'warn' : 'info'
        console[level](`[${this.getWindowView(id)?.pluginId ?? 'plugin'}]`, message.message)
        break
      }
      default:
        break
    }
  }

  #markReady(id: string): void {
    const view = this.getWindowView(id)
    if (!view) return
    if (!this.#initSent.has(id)) this.#postInit(id)
    if (view.iframeReady) return
    this.patchWindow(id, { iframeReady: true, ready: true })
    this.hub.setReady(`win:${id}`, true)
    this.focusWindow(id, { raise: false })
  }

  /* ------------------------------ 右键菜单 ------------------------------ */

  openContextMenu(
    view: WindowView | null,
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

  facts(view?: WindowView | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const focused = view ?? this.focusedWindow()
    return {
      'focus.type': focused?.typeId ?? null,
      'focus.pluginId': focused?.pluginId ?? null,
      'focus.dirty': focused?.context['focus.dirty'] === true,
      'window.maximized': focused?.displayState === 'maximized',
      'desktop.width': this.desktop().width,
      'desktop.height': this.desktop().height,
      ...(focused?.context ?? {}),
      ...extra,
    }
  }

  rebuildMenu(): void {
    try {
      const items = buildNativeMenu(this.registry, this.facts(), {
        platform: this.bootstrap.platform,
        appName: 'StoryMaker',
        isPackaged: this.bootstrap.isPackaged,
      })
      window.host.setMenu(items)
    } catch (error) {
      console.error('构建菜单失败', error)
    }
  }

  scheduleMenuRebuild(): void {
    if (this.#menuTimer) return
    this.#menuTimer = setTimeout(() => {
      this.#menuTimer = null
      this.rebuildMenu()
    }, MENU_DEBOUNCE_MS)
  }

  async dispatchCommand(commandId: string, args?: Record<string, unknown>): Promise<void> {
    this.closeContextMenu()
    const builtin = new Set([
      'app.quit',
      'app.closeFocusedWindow',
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
        await this.hub.request('main', `plugin:${command.pluginId}`, 'command.execute', payload)
        return
      }
      if (command.target === 'focused-ui') {
        if (!focused) {
          this.toast('info', '先选择一个窗口')
          return
        }
        await this.hub.request('main', `win:${focused.id}`, 'window.command', payload)
        return
      }
      this.toast('error', `命令 target 不支持执行：${command.target ?? '空'}`)
    } catch (error) {
      this.toast('error', messageOf(error))
    }
  }

  async #runBuiltin(commandId: string): Promise<void> {
    const focused = this.focusedWindow()
    switch (commandId) {
      case 'app.quit':
        window.host.quit()
        return
      case 'app.closeFocusedWindow':
        if (focused) await this.closeWindow(focused.id)
        return
      case 'app.openFolderWindow': {
        const existing = Object.values(this.store.getState().windows).find(
          (view) => view.typeId === 'folder',
        )
        if (existing) this.focusWindow(existing.id)
        else {
          const { id } = await this.createWindow({ typeId: 'folder' })
          this.focusWindow(id)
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

  snapshot(): WorkspaceSnapshot {
    const { windows, focusedId } = this.store.getState()
    const records: WindowRecord[] = Object.values(windows)
      .sort((a, b) => a.z - b.z)
      .map((view) => ({ ...view }))
    return buildWorkspace(records, focusedId, this.#z)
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
    const info = Object.values(this.store.getState().windows)
      .sort((a, b) => a.z - b.z)
      .map((view) => this.#windowInfo(view))
    try {
      window.host.updateWindows(info)
    } catch {
      // preload 缺失时忽略。
    }
  }

  /* -------------------------------- 事件 -------------------------------- */

  #broadcastWindowEvent(
    topic: 'window.created' | 'window.closed' | 'window.focused' | 'window.geometry',
    view: WindowView,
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
    const desktop = initialDesktop()
    this.store.setState({ desktop })
    const state = this.store.getState()
    const windows: Record<string, WindowView> = {}
    for (const [id, view] of Object.entries(state.windows)) {
      const geometry =
        view.displayState === 'maximized'
          ? maximizedRect(desktop, MAXIMIZE_INSET)
          : clampRect(view.geometry, desktop, view.minSize)
      windows[id] = { ...view, geometry }
    }
    this.store.setState({ windows })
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

  /* ------------------------------ 冒烟测试 ------------------------------ */

  async #runSmoke(): Promise<void> {
    const report = (line: string): void => window.host.reportSmoke(line)
    try {
      const folderType = this.#typeMap.get('folder')
      if (!folderType) throw new Error('folder 窗口类型未注册')
      const folder = await this.createWindow({ typeId: 'folder' }, { silent: true })
      await waitUntil(
        () => this.store.getState().windows[folder.id]?.iframeReady === true,
        READY_WAIT_MS,
        'folder 窗口就绪',
      )
      this.focusWindow(folder.id)

      const repoRoot = this.bootstrap.paths.repoPlugins.replace(/\/plugins$/, '')
      const entries = await this.hub.request<unknown[]>(
        'main',
        'plugin:folder',
        'folder.readDir',
        { path: repoRoot },
      )
      if (!Array.isArray(entries)) throw new Error('folder.readDir 未返回数组')

      const filePath = `${repoRoot}/README.md`
      const editor = await this.createWindow({
        typeId: 'editor',
        params: { filePath },
        dedupeKey: `file:${filePath}`,
      })
      const deduped = await this.createWindow({
        typeId: 'editor',
        params: { filePath },
        dedupeKey: `file:${filePath}`,
      })
      if (deduped.id !== editor.id || deduped.created) throw new Error('同一文件打开了两个编辑窗口')

      const file = await this.hub.request<{ content: string }>(
        'main',
        'plugin:editor',
        'editor.readFile',
        { path: filePath },
      )
      if (typeof file?.content !== 'string' || file.content.length === 0) {
        throw new Error('editor.readFile 未返回内容')
      }

      const saved = await this.saveNow()
      if (!saved) throw new Error('布局保存失败')

      const state = this.store.getState()
      report(
        `SMOKE_OK windows=${Object.keys(state.windows).length} folder=${folder.id} editor=${editor.id} entries=${entries.length} bytes=${file.content.length}`,
      )
    } catch (error) {
      report(`SMOKE_FAIL ${messageOf(error)}`)
    } finally {
      window.host.reportSmokeDone()
    }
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
