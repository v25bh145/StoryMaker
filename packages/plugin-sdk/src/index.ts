import { USER_INTERACTION_TIMEOUT_MS } from '@storymaker/manifest'
import type { Address, BootstrapPayload, BusError, Envelope } from '@storymaker/manifest'

export { USER_INTERACTION_TIMEOUT_MS }

/* --------------------------- iframe ↔ shell 协议 --------------------------- */

export interface WindowInit {
  bootstrap: BootstrapPayload
  state: unknown
  context: Record<string, unknown>
  focused: boolean
}

export type HostToWindowMessage =
  | { type: 'sm:init'; init: WindowInit }
  | { type: 'sm:bus'; envelope: Envelope }
  | { type: 'sm:focus'; focused: boolean }

export type WindowToHostMessage =
  | { type: 'sm:ready'; windowId: string; nonce: string }
  | { type: 'sm:activate' }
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
  #announced = false
  #pointer = { x: 0, y: 0 }

  constructor() {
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
    if (message.type === 'sm:init') {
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
