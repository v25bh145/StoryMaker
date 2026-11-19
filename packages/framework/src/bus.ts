import {
  MAX_PLUGIN_MESSAGE_QUEUE,
  READY_TTL_MS,
  REQUEST_TIMEOUT_MS,
  busError,
  type Address,
  type BusError,
  type Envelope,
} from '@storymaker/manifest'

export interface BusHandlerContext {
  from: Address
  envelope: Envelope | null
}

export type BusHandler = (payload: unknown, ctx: BusHandlerContext) => unknown | Promise<unknown>
export type EventListener = (payload: unknown, ctx: BusHandlerContext) => void
export type Transport = (envelope: Envelope) => void

export interface BusOptions {
  /** 单次请求的等待上限（含排队时间）。默认 5s。 */
  requestTimeoutMs?: number
  /** 目标未就绪时消息在队列里的存活时间。默认 10s。 */
  readyTtlMs?: number
  /** 每个目标地址的队列上限。默认 1000。 */
  queueLimit?: number
  now?: () => number
  /** 广播目标解析：'*' 或 'type:xxx' → 具体地址列表。 */
  broadcastTargets?: (to: Address) => Address[]
  /** 诊断钩子：每一条被发送/接收/排队/丢弃的信封。 */
  onEnvelope?: (envelope: Envelope, phase: 'send' | 'recv' | 'queue' | 'drop') => void
}

interface Endpoint {
  send: Transport
  ready: boolean
}

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (error: BusError) => void
  timer: ReturnType<typeof setTimeout>
  to: Address
  topic: string
}

interface QueuedEntry {
  envelope: Envelope
  timer: ReturnType<typeof setTimeout>
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : 'handler failed'

export class BusHub {
  readonly #endpoints = new Map<Address, Endpoint>()
  readonly #handlers = new Map<Address, Map<string, BusHandler>>()
  readonly #listeners = new Map<Address, Map<string, Set<EventListener>>>()
  readonly #pending = new Map<string, PendingEntry>()
  readonly #queues = new Map<Address, QueuedEntry[]>()
  readonly #options: Required<Pick<BusOptions, 'requestTimeoutMs' | 'readyTtlMs' | 'queueLimit' | 'now'>>
  readonly #broadcastTargets?: (to: Address) => Address[]
  readonly #onEnvelope?: BusOptions['onEnvelope']
  #seq = 0
  #disposed = false

  constructor(options: BusOptions = {}) {
    this.#options = {
      requestTimeoutMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
      readyTtlMs: options.readyTtlMs ?? READY_TTL_MS,
      queueLimit: options.queueLimit ?? MAX_PLUGIN_MESSAGE_QUEUE,
      now: options.now ?? Date.now,
    }
    this.#broadcastTargets = options.broadcastTargets
    this.#onEnvelope = options.onEnvelope
  }

  /* ------------------------------ endpoints ------------------------------ */

  registerEndpoint(address: Address, send: Transport, options: { ready?: boolean } = {}): void {
    this.#endpoints.set(address, { send, ready: options.ready ?? false })
    if (options.ready) this.#flush(address)
  }

  hasEndpoint(address: Address): boolean {
    return this.#endpoints.has(address)
  }

  setReady(address: Address, ready: boolean): void {
    const endpoint = this.#endpoints.get(address)
    if (!endpoint) return
    endpoint.ready = ready
    if (ready) this.#flush(address)
  }

  unregisterEndpoint(address: Address): void {
    this.#endpoints.delete(address)
    this.#rejectPendingFor(address, busError('E_NO_TARGET', `endpoint ${address} 已注销`))
    this.#clearQueue(address, busError('E_NO_TARGET', `endpoint ${address} 已注销`))
  }

  /* ------------------------------- handlers ------------------------------ */

  handle(address: Address, topic: string, handler: BusHandler): () => void {
    const topics = this.#handlers.get(address) ?? new Map<string, BusHandler>()
    topics.set(topic, handler)
    this.#handlers.set(address, topics)
    return () => {
      const current = this.#handlers.get(address)
      if (current?.get(topic) === handler) current.delete(topic)
    }
  }

  subscribe(address: Address, topic: string, listener: EventListener): () => void {
    const topics = this.#listeners.get(address) ?? new Map<string, Set<EventListener>>()
    const set = topics.get(topic) ?? new Set<EventListener>()
    set.add(listener)
    topics.set(topic, set)
    this.#listeners.set(address, topics)
    return () => set.delete(listener)
  }

  /* ------------------------------- sending ------------------------------- */

  request<T = unknown>(
    from: Address,
    to: Address,
    topic: string,
    payload?: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.#disposed) return Promise.reject(busError('E_NO_TARGET', '总线已销毁'))
    if (to === '*' || to.startsWith('type:')) {
      return Promise.reject(busError('E_BROADCAST_REQUEST', '请求必须有具体目标地址'))
    }
    if (!topic) return Promise.reject(busError('E_INVALID', 'topic 不能为空'))

    const localHandler = this.#handlers.get(to)?.get(topic)
    if (localHandler) {
      return Promise.resolve()
        .then(() => localHandler(payload, { from, envelope: null }))
        .catch((error) => {
          throw error && typeof error === 'object' && 'code' in error
            ? (error as BusError)
            : busError('E_HANDLER', messageOf(error))
        }) as Promise<T>
    }

    const envelope = this.#makeEnvelope('request', from, to, topic, payload)
    const timeoutMs = options.timeoutMs ?? this.#options.requestTimeoutMs
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(envelope.id)
        this.#removeQueued(envelope.id)
        reject(busError('E_TIMEOUT', `请求 ${topic} → ${to} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this.#pending.set(envelope.id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        to,
        topic,
      })
      this.#route(envelope)
    })
  }

  emit(from: Address, to: Address, topic: string, payload?: unknown): void {
    if (this.#disposed) return
    const envelope = this.#makeEnvelope('event', from, to, topic, payload)
    if (to === '*' || to.startsWith('type:')) {
      this.#broadcast(envelope)
      return
    }
    this.#deliverEvent(envelope)
  }

  /** 远端端点（iframe / 插件桥）把信封交给总线。 */
  receive(envelope: Envelope): void {
    if (this.#disposed) return
    if (
      !envelope ||
      typeof envelope !== 'object' ||
      typeof envelope.id !== 'string' ||
      typeof envelope.from !== 'string' ||
      typeof envelope.to !== 'string' ||
      typeof envelope.topic !== 'string' ||
      typeof envelope.kind !== 'string'
    ) {
      if (envelope && typeof envelope === 'object') this.#log(envelope, 'drop')
      return
    }
    this.#log(envelope, 'recv')

    if (envelope.kind === 'reply') {
      // 本中枢发起的请求由 #pending 结算；其余回复属于某个远端端点（iframe / 插件桥），
      // 必须继续路由过去，否则窗口发出的请求永远等不到回复。
      const correlationId = envelope.correlationId
      if (correlationId && this.#pending.has(correlationId)) {
        this.#settle(envelope)
        return
      }
      this.#route(envelope)
      return
    }
    if (envelope.kind === 'event') {
      if (envelope.to === '*' || envelope.to.startsWith('type:')) {
        this.#broadcast(envelope)
      } else {
        this.#deliverEvent(envelope)
      }
      return
    }
    this.#deliverRequest(envelope)
  }

  /* ------------------------------- internals ----------------------------- */

  #makeEnvelope(
    kind: Envelope['kind'],
    from: Address,
    to: Address,
    topic: string,
    payload: unknown,
  ): Envelope {
    this.#seq += 1
    return {
      id: `${from}#${this.#seq}`,
      ts: this.#options.now(),
      from,
      to,
      kind,
      topic,
      payload,
    }
  }

  #replyEnvelope(request: Envelope, payload: unknown, error?: BusError): Envelope {
    this.#seq += 1
    const envelope: Envelope = {
      id: `${request.to}#${this.#seq}`,
      ts: this.#options.now(),
      from: request.to,
      to: request.from,
      kind: 'reply',
      topic: request.topic,
      payload: error ? null : (payload ?? null),
      correlationId: request.id,
    }
    if (error) envelope.error = error
    return envelope
  }

  #route(envelope: Envelope): void {
    const endpoint = this.#endpoints.get(envelope.to)
    if (endpoint) {
      if (endpoint.ready) this.#send(endpoint, envelope)
      else this.#enqueue(envelope)
      return
    }
    // 目标还没注册：按「就绪缓冲」处理，等待它出现或 TTL 到期。
    this.#enqueue(envelope)
  }

  #send(endpoint: Endpoint, envelope: Envelope): void {
    this.#log(envelope, 'send')
    try {
      endpoint.send(envelope)
    } catch (error) {
      if (envelope.kind === 'request') {
        this.#rejectPending(envelope.id, busError('E_HANDLER', messageOf(error)))
      }
    }
  }

  #deliverRequest(envelope: Envelope): void {
    const handler = this.#handlers.get(envelope.to)?.get(envelope.topic)
    if (handler) {
      Promise.resolve()
        .then(() => handler(envelope.payload, { from: envelope.from, envelope }))
        .then((result) => this.#sendReply(envelope, result, undefined))
        .catch((error: unknown) => this.#sendReply(envelope, undefined, this.#asBusError(error)))
      return
    }
    const endpoint = this.#endpoints.get(envelope.to)
    if (endpoint) {
      if (endpoint.ready) this.#send(endpoint, envelope)
      else this.#enqueue(envelope)
      return
    }
    const knownAddress = envelope.to === 'main'
    this.#sendReply(
      envelope,
      undefined,
      busError(
        knownAddress ? 'E_UNKNOWN_TOPIC' : 'E_NO_TARGET',
        knownAddress ? `没有处理 ${envelope.topic} 的处理器` : `目标 ${envelope.to} 不存在`,
      ),
    )
  }

  #deliverEvent(envelope: Envelope): void {
    const listeners = this.#listeners.get(envelope.to)?.get(envelope.topic)
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener(envelope.payload, { from: envelope.from, envelope })
        } catch {
          // 事件监听者自己的错误不应影响总线。
        }
      }
    }
    if (this.#endpoints.has(envelope.to)) this.#route(envelope)
  }

  #broadcast(envelope: Envelope): void {
    const targets = this.#broadcastTargets?.(envelope.to) ?? []
    const seen = new Set<Address>()
    for (const target of targets) {
      if (target === envelope.from || seen.has(target)) continue
      seen.add(target)
      const copy: Envelope = { ...envelope, to: target }
      if (this.#endpoints.has(target)) this.#route(copy)
      else this.#enqueue(copy)
    }
  }

  #sendReply(request: Envelope, payload: unknown, error: BusError | undefined): void {
    const reply = this.#replyEnvelope(request, payload, error)
    const endpoint = this.#endpoints.get(reply.to)
    if (endpoint) this.#send(endpoint, reply)
    else this.#log(reply, 'drop')
  }

  #settle(envelope: Envelope): void {
    const correlationId = envelope.correlationId
    if (!correlationId) return
    const pending = this.#pending.get(correlationId)
    if (!pending) return
    this.#pending.delete(correlationId)
    clearTimeout(pending.timer)
    if (envelope.error) pending.reject(envelope.error)
    else pending.resolve(envelope.payload)
  }

  #enqueue(envelope: Envelope): void {
    const queue = this.#queues.get(envelope.to) ?? []
    if (queue.length >= this.#options.queueLimit) {
      this.#log(envelope, 'drop')
      if (envelope.kind === 'request') {
        this.#rejectPending(
          envelope.id,
          busError('E_QUEUE_OVERFLOW', `目标 ${envelope.to} 的消息队列已满`),
        )
      }
      return
    }
    const timer = setTimeout(() => {
      this.#removeQueued(envelope.id)
      if (envelope.kind === 'request') {
        this.#rejectPending(
          envelope.id,
          busError('E_TARGET_NOT_READY', `目标 ${envelope.to} 在 ${this.#options.readyTtlMs}ms 内未就绪`),
        )
      } else {
        this.#log(envelope, 'drop')
      }
    }, this.#options.readyTtlMs)
    queue.push({ envelope, timer })
    this.#queues.set(envelope.to, queue)
    this.#log(envelope, 'queue')
  }

  #flush(address: Address): void {
    const queue = this.#queues.get(address)
    if (!queue || queue.length === 0) return
    this.#queues.delete(address)
    const endpoint = this.#endpoints.get(address)
    if (!endpoint?.ready) return
    for (const entry of queue) {
      clearTimeout(entry.timer)
      if (entry.envelope.kind === 'request' && !this.#pending.has(entry.envelope.id)) continue
      this.#send(endpoint, entry.envelope)
    }
  }

  #removeQueued(id: string): void {
    for (const [address, queue] of this.#queues) {
      const index = queue.findIndex((entry) => entry.envelope.id === id)
      if (index === -1) continue
      const [entry] = queue.splice(index, 1)
      clearTimeout(entry.timer)
      if (queue.length === 0) this.#queues.delete(address)
      return
    }
  }

  #rejectPending(id: string, error: BusError): void {
    const pending = this.#pending.get(id)
    if (!pending) return
    this.#pending.delete(id)
    clearTimeout(pending.timer)
    pending.reject(error)
  }

  #rejectPendingFor(address: Address, error: BusError): void {
    for (const [id, pending] of this.#pending) {
      if (pending.to !== address) continue
      this.#pending.delete(id)
      clearTimeout(pending.timer)
      pending.reject(error)
      this.#removeQueued(id)
    }
  }

  #clearQueue(address: Address, error: BusError): void {
    const queue = this.#queues.get(address)
    if (!queue) return
    this.#queues.delete(address)
    for (const entry of queue) {
      clearTimeout(entry.timer)
      if (entry.envelope.kind === 'request') this.#rejectPending(entry.envelope.id, error)
    }
  }

  #asBusError(error: unknown): BusError {
    if (error && typeof error === 'object' && 'code' in error && 'message' in error) {
      return error as BusError
    }
    return busError('E_HANDLER', messageOf(error))
  }

  #log(envelope: Envelope, phase: 'send' | 'recv' | 'queue' | 'drop'): void {
    try {
      this.#onEnvelope?.(envelope, phase)
    } catch {
      // 诊断钩子不能影响总线。
    }
  }

  /* -------------------------------- debug -------------------------------- */

  stats(): {
    endpoints: { address: string; ready: boolean }[]
    pending: number
    queued: Record<string, number>
    handled: string[]
  } {
    return {
      endpoints: [...this.#endpoints.entries()].map(([address, endpoint]) => ({
        address,
        ready: endpoint.ready,
      })),
      pending: this.#pending.size,
      queued: Object.fromEntries([...this.#queues.entries()].map(([address, queue]) => [address, queue.length])),
      handled: [...this.#handlers.entries()].flatMap(([address, topics]) =>
        [...topics.keys()].map((topic) => `${address}:${topic}`),
      ),
    }
  }

  dispose(): void {
    this.#disposed = true
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(busError('E_NO_TARGET', '总线已销毁'))
    }
    this.#pending.clear()
    for (const queue of this.#queues.values()) {
      for (const entry of queue) clearTimeout(entry.timer)
    }
    this.#queues.clear()
    this.#endpoints.clear()
  }
}
