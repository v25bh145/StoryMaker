import { defaultFonts, type FontSettings, USER_INTERACTION_TIMEOUT_MS } from '@storymaker/manifest'
import type { Address, AppLocale, BootstrapPayload, BusError, Envelope, SettingsSection, ThemeSource } from '@storymaker/manifest'

export { USER_INTERACTION_TIMEOUT_MS }
export type { AppLocale, SettingsSection }

/* --------------------------- iframe ↔ shell 协议 --------------------------- */

export function applyFont({ ui, editor }: FontSettings = defaultFonts) {
  const style = document.documentElement.style
  style.setProperty('--sm-font', ui.family ? JSON.stringify(ui.family) : '')
  style.setProperty('--sm-ui-size', ui.size ? ui.size + 'px' : '')
  style.setProperty('--sm-editor-font', editor.family ? JSON.stringify(editor.family) : '')
  style.setProperty('--sm-editor-size', editor.size ? editor.size + 'px' : '')
}

export interface WindowInit {
  font?: FontSettings
  bootstrap: BootstrapPayload
  state: unknown
  context: Record<string, unknown>
  focused: boolean
  theme?: ThemeSource
  settingsSection?: SettingsSection
  settingsPanel?: boolean
}

export type HostToWindowMessage =
  | { type: 'sm:init'; init: WindowInit }
  | { type: 'sm:bus'; envelope: Envelope }
  | { type: 'sm:focus'; focused: boolean }
  | { type: 'sm:font'; font: FontSettings }
  | { type: 'sm:theme'; theme: ThemeSource }
  | { type: 'sm:locale'; locale: AppLocale }
  | { type: 'sm:settings-section'; section: SettingsSection }

export type WindowToHostMessage =
  | { type: 'sm:ready'; windowId: string; nonce: string }
  | { type: 'sm:activate' }
  | { type: 'sm:content-height'; height: number }
  | { type: 'sm:bus'; envelope: Envelope }
  | { type: 'sm:state'; state: unknown }
  | { type: 'sm:title'; title: string }
  | { type: 'sm:context'; patch: Record<string, unknown> }
  | { type: 'sm:contextmenu'; scope: string; x: number; y: number; extra?: Record<string, unknown> }
  | { type: 'sm:log'; level: 'info' | 'warn' | 'error'; message: string }

/* ------------------------------ 插件主进程 ------------------------------ */

export interface RequestOptions {
  /** 需要用户操作的请求可以用 USER_INTERACTION_TIMEOUT_MS，别让 5 秒默认值打断用户。 */
  timeoutMs?: number
}

/** 拖拽载荷里的一条：一个文件或一个文件夹。 */
export interface DragEntry {
  path: string
  name: string
  kind: 'file' | 'dir'
}

/** shell 问「这个坐标下面是你的哪个投放区」。 */
export interface DropHitQuery {
  /** 相对本窗口左上角的坐标。 */
  x: number
  y: number
  /** 正在拖的东西；外部拖入（Finder）时为空，只知道类型未知。 */
  entries: DragEntry[]
}

/**
 * 插件对命中的回答。
 *
 * `zone` 是投放区的形状，不是具体动作：`entries` 表示「指针落在这棵树的某个
 * 文件夹上」，`plugin` 表示插件自行接收。答不上来时返回 null，shell 会
 * 把它当成死区。
 */
export interface DropHitReply {
  zone: 'entries' | 'plugin'
  targetId?: string
  /** zone 为 entries 时必填：松手会把东西放进这个目录。 */
  targetPath?: string
  /** 这里收不收；false 时 shell 只显示 hint，不执行。 */
  accept?: boolean
  hint?: string
}

export interface SaveFileOptions {
  title?: string
  /** 推荐目录。 */
  defaultPath?: string
  /** 推荐文件名；和 defaultPath 拼成完整路径。 */
  defaultName?: string
}

export interface PluginMainBus {
  request<T = unknown>(to: string, topic: string, payload?: unknown, options?: RequestOptions): Promise<T>
  emit(to: string, topic: string, payload?: unknown): void
  onRequest(topic: string, handler: (payload: unknown, from: string) => unknown): () => void
}

export interface PluginMainWindows {
  list(): { id: string; typeId: string; title: string; focused: boolean }[]
  focused(): string | null
  open(typeId: string, options?: { state?: unknown; title?: string }): Promise<string>
  close(windowId: string): Promise<void>
  focus(windowId: string): Promise<void>
  setTitle(windowId: string, title: string): void
  send(windowId: string, topic: string, payload?: unknown): void
  onCreated(callback: (window: { id: string; typeId: string; title: string }) => void): () => void
  onClosed(callback: (window: { id: string; typeId: string; title: string }) => void): () => void
}

export interface PluginMainStorage {
  get(key: string): unknown
  set(key: string, value: unknown): void
  delete(key: string): void
  keys(): string[]
}

export interface PluginMainContext {
  pluginId: string
  pluginDir: string
  log(...args: unknown[]): void
  bus: PluginMainBus
  windows: PluginMainWindows
  storage: PluginMainStorage
  onDispose(callback: () => void | Promise<void>): void
}

export interface PluginMainModule {
  activate?(context: PluginMainContext): void | Promise<void>
  deactivate?(): void | Promise<void>
}

/* ------------------------------- iframe SDK ------------------------------ */

const REQUEST_TIMEOUT_MS = 5_000

const normalizeError = (error: unknown): BusError => {
  if (error && typeof error === 'object' && 'code' in error && 'message' in error) {
    return error as BusError
  }
  return { code: 'E_HANDLER', message: error instanceof Error ? error.message : String(error) }
}

export class WindowBridge {
  readonly windowId: string
  readonly pluginId: string
  readonly typeId: string
  readonly nonce: string
  readonly address: `win:${string}`

  #seq = 0
  #pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: BusError) => void; timer: ReturnType<typeof setTimeout> }
  >()
  #events = new Map<string, Set<(payload: unknown, from: string) => void>>()
  #requests = new Map<string, Set<(payload: unknown, from: string) => unknown>>()
  #beforeClose: Array<() => boolean | Promise<boolean>> = []
  #initResolve!: (init: WindowInit) => void
  #initReject!: (error: Error) => void
  readonly whenReady: Promise<WindowInit>
  #init: WindowInit | null = null
  #locale: AppLocale = 'zh-CN'
  #settingsSection: SettingsSection = 'system'
  #localeListeners = new Set<() => void>()
  #sectionListeners = new Set<() => void>()
  #heightObserver?: ResizeObserver
  #announced = false

  getLocale = (): AppLocale => this.#locale
  onLocaleChanged = (listener: () => void): (() => void) => {
    this.#localeListeners.add(listener)
    return () => this.#localeListeners.delete(listener)
  }

  getSettingsSection = (): SettingsSection => this.#settingsSection
  onSettingsSectionChanged = (listener: () => void): (() => void) => {
    this.#sectionListeners.add(listener)
    return () => this.#sectionListeners.delete(listener)
  }

  #applyLocale(locale: AppLocale): void {
    document.documentElement.lang = locale
    this.#locale = locale
    for (const listener of this.#localeListeners) listener()
  }

  #applySettingsSection(section: SettingsSection): void {
    this.#settingsSection = section
    for (const listener of this.#sectionListeners) listener()
  }

  #observeSettingsHeight(): void {
    // Settings panels lay out at their natural height inside the host's scroll area.
    const content = document.getElementById('root') ?? document.body
    document.documentElement.dataset.settingsPanel = ''
    this.#heightObserver = new ResizeObserver(() => {
      const height = Math.ceil(content.getBoundingClientRect().height)
      if (height > 0) this.#post({ type: 'sm:content-height', height })
    })
    this.#heightObserver.observe(content)
  }
  #pointer = { x: 0, y: 0 }

  constructor() {
    window.addEventListener('pointerover', (event) => {
      const button = event.target instanceof Element ? event.target.closest('button[aria-label]') : null
      if (!button || (button.hasAttribute('title') && !button.hasAttribute('data-auto-title'))) return
      const label = button.getAttribute('aria-label')
      if (label) {
        button.setAttribute('data-auto-title', '')
        button.setAttribute('title', [label, button.getAttribute('aria-keyshortcuts')].filter(Boolean).join(' '))
      }
    })
    const params = new URLSearchParams(window.location.search)
    this.windowId = params.get('windowId') ?? ''
    this.pluginId = params.get('pluginId') ?? ''
    this.typeId = params.get('typeId') ?? ''
    this.nonce = params.get('nonce') ?? ''
    this.address = `win:${this.windowId}`

    this.whenReady = new Promise<WindowInit>((resolve, reject) => {
      this.#initResolve = resolve
      this.#initReject = reject
    })

    window.addEventListener('message', (event: MessageEvent) => {
      if (event.source !== window.parent) return
      const message = event.data as HostToWindowMessage | null
      if (!message || typeof message !== 'object' || typeof message.type !== 'string') return
      this.#onHostMessage(message)
    })

    window.addEventListener(
      'pointerdown',
      (event: PointerEvent) => {
        this.#pointer = { x: event.clientX, y: event.clientY }
        this.#post({ type: 'sm:activate' })
      },
      true,
    )

    window.addEventListener('contextmenu', (event: MouseEvent) => {
      // 插件自己处理过（为了带上点中了哪一行）就不再补发。
      if (event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      const scopeElement = target?.closest?.('[data-context-scope]') as HTMLElement | null
      const scope = scopeElement?.dataset.contextScope ?? 'window'
      event.preventDefault()
      this.#post({ type: 'sm:contextmenu', scope, x: event.clientX, y: event.clientY })
    })

    window.addEventListener('error', (event) => {
      this.#post({
        type: 'sm:log',
        level: 'error',
        message: `${event.message} (${event.filename}:${event.lineno})`,
      })
    })

    this.#requests.set('window.before-close', new Set([() => this.#askBeforeClose()]))
  }

  /**
   * 收到 init 之后才宣布就绪。shell 只在 iframe load 之后（以及 attach 时）发 init，
   * 所以 ready 永远晚于 load，不会出现「ready 先到、随即被 load 复位成未就绪」的竞态。
   */
  #announceReady(): void {
    if (this.#announced) return
    this.#announced = true
    this.#post({ type: 'sm:ready', windowId: this.windowId, nonce: this.nonce })
  }

  #post(message: WindowToHostMessage): void {
    window.parent.postMessage(message, '*')
  }

  #onHostMessage(message: HostToWindowMessage): void {
    if (message.type === 'sm:locale') {
      this.#applyLocale(message.locale)
      return
    }
    if (message.type === 'sm:settings-section') {
      this.#applySettingsSection(message.section)
      return
    }
    if (message.type === 'sm:font') {
      applyFont(message.font)
      return
    }
    if (message.type === 'sm:theme') {
      document.documentElement.style.colorScheme = message.theme === 'system' ? '' : message.theme
      return
    }
    if (message.type === 'sm:init') {
      applyFont(message.init.font)
      document.documentElement.style.colorScheme = message.init.theme === 'system' ? '' : message.init.theme ?? ''
      this.#applyLocale(message.init.bootstrap.locale ?? 'zh-CN')
      if (message.init.settingsSection) this.#applySettingsSection(message.init.settingsSection)
      if (message.init.settingsPanel && !this.#heightObserver) this.#observeSettingsHeight()
      this.#init = message.init
      this.#initResolve(message.init)
      this.#announceReady()
      return
    }
    if (message.type === 'sm:bus') {
      this.#onEnvelope(message.envelope)
    }
  }

  #onEnvelope(envelope: Envelope): void {
    if (envelope.kind === 'reply') {
      const pending = envelope.correlationId ? this.#pending.get(envelope.correlationId) : undefined
      if (!pending) return
      this.#pending.delete(envelope.correlationId!)
      clearTimeout(pending.timer)
      if (envelope.error) pending.reject(envelope.error)
      else pending.resolve(envelope.payload)
      return
    }
    if (envelope.kind === 'event') {
      for (const listener of this.#events.get(envelope.topic) ?? []) {
        try {
          listener(envelope.payload, envelope.from)
        } catch {
          // 订阅者自己的异常不影响总线上其它订阅者。
        }
      }
      for (const listener of this.#events.get('*') ?? []) {
        try {
          listener(envelope.payload, envelope.from)
        } catch {
          // 同上。
        }
      }
      return
    }

    const handlers = this.#requests.get(envelope.topic)
    if (!handlers || handlers.size === 0) {
      this.#post({
        type: 'sm:bus',
        envelope: {
          id: `${this.address}#reply-${++this.#seq}`,
          ts: Date.now(),
          from: this.address,
          to: envelope.from,
          kind: 'reply',
          topic: envelope.topic,
          payload: null,
          correlationId: envelope.id,
          error: { code: 'E_UNKNOWN_TOPIC', message: `窗口没有处理 ${envelope.topic}` },
        },
      })
      return
    }

    Promise.resolve()
      .then(async () => {
        const results = await Promise.all(
          [...handlers].map((handler) => handler(envelope.payload, envelope.from)),
        )
        const first = results.find((value) => value !== undefined)
        return first === undefined ? null : first
      })
      .then(
        (payload) => {
          this.#post({
            type: 'sm:bus',
            envelope: {
              id: `${this.address}#reply-${++this.#seq}`,
              ts: Date.now(),
              from: this.address,
              to: envelope.from,
              kind: 'reply',
              topic: envelope.topic,
              payload,
              correlationId: envelope.id,
            },
          })
        },
        (error: unknown) => {
          this.#post({
            type: 'sm:bus',
            envelope: {
              id: `${this.address}#reply-${++this.#seq}`,
              ts: Date.now(),
              from: this.address,
              to: envelope.from,
              kind: 'reply',
              topic: envelope.topic,
              payload: null,
              correlationId: envelope.id,
              error: normalizeError(error),
            },
          })
        },
      )
  }

  async #askBeforeClose(): Promise<{ allow: boolean }> {
    for (const callback of this.#beforeClose) {
      try {
        if ((await callback()) === false) return { allow: false }
      } catch {
        return { allow: false }
      }
    }
    return { allow: true }
  }

  /** 请求某个地址，等回复。 */
  request<T = unknown>(
    to: string,
    topic: string,
    payload?: unknown,
    options?: RequestOptions,
  ): Promise<T> {
    if (!this.windowId) return Promise.reject({ code: 'E_INVALID', message: '窗口缺少 windowId' })
    const id = `${this.address}#${++this.#seq}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject({ code: 'E_TIMEOUT', message: `请求 ${topic} → ${to} 超时` })
      }, options?.timeoutMs ?? REQUEST_TIMEOUT_MS)
      this.#pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      this.#post({
        type: 'sm:bus',
        envelope: {
          id,
          ts: Date.now(),
          from: this.address,
          to: to as Address,
          kind: 'request',
          topic,
          payload: payload ?? null,
        },
      })
    })
  }

  /** 发事件，不等回复。 */
  emit(to: string, topic: string, payload?: unknown): void {
    this.#post({
      type: 'sm:bus',
      envelope: {
        id: `${this.address}#${++this.#seq}`,
        ts: Date.now(),
        from: this.address,
        to: to as Address,
        kind: 'event',
        topic,
        payload: payload ?? null,
      },
    })
  }

  onEvent(topic: string, listener: (payload: unknown, from: string) => void): () => void {
    const set = this.#events.get(topic) ?? new Set()
    set.add(listener)
    this.#events.set(topic, set)
    return () => set.delete(listener)
  }

  /** 处理发到本窗口的请求（例如 command.invoke）。 */
  onRequest(topic: string, handler: (payload: unknown, from: string) => unknown): () => void {
    const set = this.#requests.get(topic) ?? new Set()
    set.add(handler)
    this.#requests.set(topic, set)
    return () => set.delete(handler)
  }

  /**
   * 主动打开 context menu，并把「点中的是哪一项」一起带过去（自动右键没有这个信息）。
   * 调用后 shell 会把 extra 合并进 when 求值的 facts，并在点击命令时作为 args 传回。
   */
  openContextMenu(
    scope: string,
    extra: Record<string, unknown> = {},
    point?: { x: number; y: number },
  ): void {
    this.#post({
      type: 'sm:contextmenu',
      scope,
      x: point?.x ?? this.#pointer.x,
      y: point?.y ?? this.#pointer.y,
      extra,
    })
  }

  recordHistory(label: string, scope: string, before: unknown, after: unknown, group?: string): void {
    this.emit('main', 'history.window', { label, scope, before, after, group })
  }

  readHistory<T>(scope: string): Promise<T | null> {
    return this.request<T | null>('main', 'history.read', { scope })
  }

  /** Clear recovery data after saving. Reset the edit stack when discarding a draft. */
  clearHistoryDraft(scope: string, reset = false): void {
    void this.request('main', 'history.clearDraft', { scope, reset }).catch(() => undefined)
  }

  onHistoryApply<T>(scope: string, apply: (value: T, previous: T) => T | void): () => void {
    const offScope = this.onRequest('window.history.scope', () => scope)
    const offApply = this.onRequest('window.history.apply', (payload) => {
      const entry = payload as { scope: string; value: T; previous: T }
      if (entry.scope !== scope) return undefined
      const draft = apply(entry.value, entry.previous)
      return { applied: true, draft }
    })
    return () => { offScope(); offApply() }
  }

  enableHistoryShortcuts(editableScope?: string, exclude?: string): () => void {
    const keydown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase()
      const redo = (key === 'z' && event.shiftKey) || (key === 'y' && event.ctrlKey && !event.metaKey)
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.isComposing || (key !== 'z' && !redo)) return
      const target = event.target
      if (exclude && target instanceof Element && target.closest(exclude)) return
      if (target instanceof Element && target.closest('input, textarea, [contenteditable="true"]')
        && editableScope && !target.closest(editableScope)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      void this.request('main', 'command.execute', { commandId: redo ? 'app.redo' : 'app.undo' }).catch(() => undefined)
    }
    window.addEventListener('keydown', keydown, true)
    return () => window.removeEventListener('keydown', keydown, true)
  }

  onBeforeClose(callback: () => boolean | Promise<boolean>): () => void {
    this.#beforeClose.push(callback)
    return () => {
      this.#beforeClose = this.#beforeClose.filter((item) => item !== callback)
    }
  }

  /** 把本窗口的会话状态交给 shell（由 shell 防抖落盘）。 */
  saveState(state: unknown): void {
    this.#post({ type: 'sm:state', state })
  }

  setTitle(title: string): void {
    this.#post({ type: 'sm:title', title })
  }

  /** 更新 when 求值用的上下文 fact（以 window. 之外的键暴露）。 */
  setContext(patch: Record<string, unknown>): void {
    this.#post({ type: 'sm:context', patch })
  }

  async confirm(options: {
    title: string
    message: string
    detail?: string
    buttons: string[]
    cancelId?: number
    defaultId?: number
  }): Promise<number> {
    return this.request<number>('main', 'dialog.confirm', options)
  }

  /* ------------------------------- 拖拽 ------------------------------- */

  /**
   * 开始拖这几个条目。
   *
   * 载荷交给 shell：它画拖影、算命中、弹确认框，插件只在松手时收指令。
   * `point` 是本窗口里的坐标（通常是 pointerdown 的位置）。
   */
  beginDrag(entries: DragEntry[], point: { x: number; y: number }): void {
    void this.request(
      'main',
      'drag.begin',
      { tabId: this.windowId, entries, x: point.x, y: point.y },
      { timeoutMs: 4000 },
    ).catch(() => {})
  }

  /** 拖动中：指针还在本窗口里时用这个报位置。 */
  moveDrag(point: { x: number; y: number }): void {
    void this.request(
      'main',
      'drag.move',
      { tabId: this.windowId, x: point.x, y: point.y },
      { timeoutMs: 4000 },
    ).catch(() => {})
  }

  /** 松手：告诉 shell 松在哪儿，接下来由它决定是移动还是打开。 */
  endDrag(point: { x: number; y: number }): void {
    void this.request(
      'main',
      'drag.end',
      { tabId: this.windowId, x: point.x, y: point.y },
      { timeoutMs: 4000 },
    ).catch(() => {})
  }

  /** 放弃这次拖动（按了 Esc、指针出了窗口又回来等等）。 */
  cancelDrag(): void {
    void this.request('main', 'drag.cancel', { tabId: this.windowId }, { timeoutMs: 4000 }).catch(
      () => {},
    )
  }

  /**
   * 接管「指针落在我身上」的问询。
   *
   * 回答见 DropHitReply；同一个窗口里只有最后一个注册的生效。
   */
  onDropHit(handler: (query: DropHitQuery) => DropHitReply | null): () => void {
    return this.onRequest('window.drop.hit', (payload) => {
      const query = (payload ?? {}) as DropHitQuery
      return handler({
        x: Number(query.x ?? 0),
        y: Number(query.y ?? 0),
        entries: Array.isArray(query.entries) ? query.entries : [],
      })
    })
  }

  /** 指针离开了：把高亮收回去。 */
  onDropLeave(handler: () => void): () => void {
    return this.onEvent('window.drop.leave', () => handler())
  }

  /**
   * shell 要把这批文件放进来了。
   *
   * 插件自定义区域使用 window.drop.accept。
   */
  onDropOpen(
    handler: (payload: { entries: DragEntry[]; groupId?: string; geometry?: { x: number; y: number } }) => void,
  ): () => void {
    return this.onRequest('window.drop.open', (payload) => {
      const input = (payload ?? {}) as {
        entries?: DragEntry[]
        groupId?: string
        geometry?: { x: number; y: number }
      }
      handler({
        entries: Array.isArray(input.entries) ? input.entries : [],
        ...(typeof input.groupId === 'string' ? { groupId: input.groupId } : {}),
        ...(input.geometry && typeof input.geometry.x === 'number'
          ? { geometry: { x: input.geometry.x, y: input.geometry.y } }
          : {}),
      })
      return { ok: true }
    })
  }

  /**
   * shell 要把这批文件交给本窗口的自定义区域。
   *
   * 返回 `{ok:false, reason}` 时 shell 会把它当成一次被拒绝的投放，给用户看
   * reason。
   */
  onDropAccept(
    handler: (payload: { entries: DragEntry[]; external: boolean; targetId?: string }) => { ok: boolean; reason?: string },
  ): () => void {
    return this.onRequest('window.drop.accept', (payload) => {
      const input = (payload ?? {}) as { entries?: DragEntry[]; external?: boolean; targetId?: string }
      return handler({
        entries: Array.isArray(input.entries) ? input.entries : [],
        external: input.external === true,
        targetId: input.targetId,
      })
    })
  }

  /**
   * 窗口外有东西被拖进来了（Finder）。
   *
   * 插件窗口自己的 drop 事件 shell 收不到，所以由插件先举手：从这一刻起 shell
   * 会把整屏盖起来接住后面的拖动。
   */
  beginExternalDrag(): void {
    void this.request('main', 'window.drop.external-enter', {}, { timeoutMs: 4000 }).catch(() => {})
  }

  /** 告诉 shell 本窗口引用的文件还在不在（不在了标题会划掉）。 */
  setMissing(missing: boolean): void {
    void this.request('main', 'window.missing', { missing }, { timeoutMs: 4000 }).catch(() => {})
  }

  /** 另存为之后改指新路径：去重键跟着换，免得再开同一个文件时变成两个窗口。 */
  retarget(dedupeKey: string): void {
    void this.request('main', 'window.retarget', { dedupeKey }, { timeoutMs: 4000 }).catch(() => {})
  }

  /** 问用户「另存到哪儿」，取消时返回 null。 */
  async saveFile(options: SaveFileOptions = {}): Promise<string | null> {
    return this.request<string | null>('main', 'dialog.saveFile', options, {
      timeoutMs: USER_INTERACTION_TIMEOUT_MS,
    })
  }

  async message(options: { type?: 'info' | 'error'; title: string; message: string }): Promise<void> {
    await this.request('main', 'dialog.message', options)
  }

  get init(): WindowInit | null {
    return this.#init
  }
}

let singleton: WindowBridge | null = null

export function createBridge(): WindowBridge {
  if (!singleton) singleton = new WindowBridge()
  return singleton
}

/** 插件 UI 直接 import 这个实例即可。 */
export function bridge(): WindowBridge {
  return createBridge()
}

export { parentDir, resolveTreeDropTarget } from './drop'
export type { TreeRowRect } from './drop'
