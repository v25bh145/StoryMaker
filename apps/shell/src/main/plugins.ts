import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import {
  busError,
  FRAMEWORK_VERSION,
  MAX_SESSION_STATE_BYTES,
  REQUEST_TIMEOUT_MS,
  type Address,
  type BusError,
  type BusErrorCode,
  type Envelope,
  type PluginManifest,
  type PluginStatus,
  type RegistrySnapshot,
  type WindowInfo,
} from '@storymaker/manifest'
import { buildRegistry, type RegistryEntry } from '@storymaker/framework'
import { validateManifest } from '@storymaker/manifest'
import type {
  PluginMainBus,
  PluginMainContext,
  PluginMainModule,
  PluginMainStorage,
  PluginMainWindows,
} from '@storymaker/plugin-sdk'

const requirePlugin = createRequire(__filename)

export interface PluginHostOptions {
  devPluginDirs: string[]
  userDataDir: string
  sendToRenderer: (envelope: Envelope) => void
  log: (...args: unknown[]) => void
}

export interface PluginHostResult {
  registry: RegistrySnapshot
  plugins: PluginStatus[]
  warnings: string[]
}

type Handler = (payload: unknown, from: string) => unknown | Promise<unknown>
type Listener = (payload: unknown, from: string) => void

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: BusError) => void
  timer: ReturnType<typeof setTimeout>
}

interface LoadedPlugin {
  id: string
  dir: string
  entry: RegistryEntry
  manifest?: PluginManifest
  status: PluginStatus
  module?: PluginMainModule
  storage?: JsonStorage
  handlers: Map<string, Handler>
  listeners: Map<string, Set<Listener>>
  createdListeners: Set<(info: WindowInfo) => void>
  closedListeners: Set<(info: WindowInfo) => void>
  pending: Map<string, PendingRequest>
  disposers: Array<() => void | Promise<void>>
}

/** 简单 JSON KV：防抖落盘，退出时 flush。 */
class JsonStorage implements PluginMainStorage {
  readonly #file: string
  readonly #log: (...args: unknown[]) => void
  #data: Record<string, unknown> = {}
  #timer: ReturnType<typeof setTimeout> | null = null

  constructor(file: string, log: (...args: unknown[]) => void) {
    this.#file = file
    this.#log = log
    try {
      const raw = fs.readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.#data = parsed as Record<string, unknown>
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log(`读取插件存储失败：${(error as Error).message}`)
      }
    }
  }

  get(key: string): unknown {
    return this.#data[key]
  }

  set(key: string, value: unknown): void {
    this.#data[key] = value
    this.#schedule()
  }

  delete(key: string): void {
    delete this.#data[key]
    this.#schedule()
  }

  keys(): string[] {
    return Object.keys(this.#data)
  }

  #schedule(): void {
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.flush(), 200)
  }

  flush(): void {
    if (this.#timer) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true })
      const tmp = `${this.#file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(this.#data, null, 2), 'utf8')
      fs.renameSync(tmp, this.#file)
    } catch (error) {
      this.#log(`写入插件存储失败：${(error as Error).message}`)
    }
  }
}

const resolveInside = (dir: string, relative: string): string => {
  const abs = path.resolve(dir, relative)
  const root = path.resolve(dir)
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) {
    throw new Error(`路径越界：${relative}`)
  }
  return abs
}

/**
 * 插件装载器：扫描目录 → 校验 manifest → 合成注册表 → 按需 require 主模块。
 *
 * 主模块运行在 Electron 主进程，拥有完整 Node 权限（ADR-0005）。
 */
export class PluginHost {
  readonly #options: PluginHostOptions
  readonly #plugins = new Map<string, LoadedPlugin>()
  readonly #dirs = new Map<string, string>()
  #entries: RegistryEntry[] = []
  #loaded: PluginHostResult = { registry: emptyRegistry(), plugins: [], warnings: [] }
  #windows: WindowInfo[] = []
  #seq = 0
  // Keep the initiating tab across file pickers and concurrent plugin requests.
  #opener = new AsyncLocalStorage<string | undefined>()
  #flushers: Array<() => void> = []

  constructor(options: PluginHostOptions) {
    this.#options = options
  }

  get result(): PluginHostResult {
    return this.#loaded
  }

  /** 扫描插件目录并合成初始注册表（此时主模块尚未激活）。 */
  load(): PluginHostResult {
    const warnings: string[] = []
    const dirs = new Set<string>()
    for (const base of [...this.#options.devPluginDirs, path.join(this.#options.userDataDir, 'plugins')]) {
      let names: string[]
      try {
        names = fs.readdirSync(base).sort((a, b) => a.localeCompare(b))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          warnings.push(`无法读取插件目录 ${base}：${(error as Error).message}`)
        }
        continue
      }
      for (const name of names) {
        if (name.startsWith('.')) continue
        const dir = path.join(base, name)
        try {
          if (!fs.statSync(dir).isDirectory()) continue
          if (!fs.existsSync(path.join(dir, 'manifest.json'))) continue
          dirs.add(dir)
        } catch {
          // 读取失败的目录跳过，不影响其它插件。
        }
      }
    }

    const entries: RegistryEntry[] = []
    for (const dir of dirs) {
      entries.push(this.#readEntry(dir))
    }
    this.#entries = entries

    const built = buildRegistry(entries, { frameworkVersion: FRAMEWORK_VERSION })
    this.#ingest(built.registry, built.plugins, [...warnings, ...built.warnings])
    return this.#loaded
  }

  /** 逐个激活主模块。失败者整体禁用并重建注册表（SPEC §5.5 / §11）。 */
  async activate(): Promise<PluginHostResult> {
    const failures = new Map<string, string>()
    const warnings: string[] = []

    for (const plugin of this.#plugins.values()) {
      if (!plugin.status.enabled || !plugin.manifest) continue
      const relative = plugin.manifest.main
      if (!relative) continue
      try {
        const abs = resolveInside(plugin.dir, relative)
        if (!fs.existsSync(abs)) throw new Error(`主模块不存在：${relative}`)
        const module = requirePlugin(abs) as PluginMainModule
        const context = this.#createContext(plugin)
        await module.activate?.(context)
        plugin.module = module
        plugin.status.mainLoaded = true
        this.#options.log(`插件 ${plugin.id} 主模块已激活`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failures.set(plugin.id, message)
        warnings.push(`插件 ${plugin.id} 主模块激活失败：${message}`)
      }
    }

    if (failures.size > 0) {
      for (const [id, message] of failures) {
        const entry = this.#entries.find((item) => item.id === id)
        if (entry) entry.error = `主模块激活失败：${message}`
      }
      const rebuilt = buildRegistry(this.#entries, { frameworkVersion: FRAMEWORK_VERSION })
      this.#ingest(rebuilt.registry, rebuilt.plugins, [...warnings, ...rebuilt.warnings])
      for (const [id] of failures) {
        const plugin = this.#plugins.get(id)
        if (plugin) {
          plugin.handlers.clear()
          plugin.listeners.clear()
        }
      }
    }

    return this.#loaded
  }

  dirOf(pluginId: string): string | undefined {
    return this.#dirs.get(pluginId) ?? this.#plugins.get(pluginId)?.dir
  }

  entryOf(pluginId: string, typeId: string): string | undefined {
    const plugin = this.#plugins.get(pluginId)
    return plugin?.manifest?.windowTypes?.find((type) => type.id === typeId)?.entry
  }

  /** renderer 每次窗口变化后镜像窗口表，供主模块同步查询。 */
  setWindows(windows: WindowInfo[]): void {
    this.#windows = windows
    // 关闭回调由 renderer 广播的 window.closed 事件驱动，这里只更新缓存。
  }

  /** 处理来自 renderer 的信封：请求转给插件处理器，回复清掉 pending。 */
  handleFromRenderer(envelope: Envelope): void {
    if (!envelope || typeof envelope !== 'object') return
    if (envelope.kind === 'reply') {
      this.#settle(envelope)
      return
    }
    const pluginId = addressPluginId(envelope.to)
    if (!pluginId) return
    const plugin = this.#plugins.get(pluginId)
    if (!plugin || !plugin.status.enabled) {
      if (envelope.kind === 'request') {
        this.#reply(envelope, undefined, busError('E_PLUGIN_DISABLED', `插件 ${pluginId} 未启用`))
      }
      return
    }

    if (envelope.kind === 'event') {
      this.#deliverEvent(plugin, envelope)
      return
    }

    const handler = plugin.handlers.get(envelope.topic)
    if (!handler) {
      this.#reply(envelope, undefined, busError('E_UNKNOWN_TOPIC', `插件 ${pluginId} 没有处理 ${envelope.topic}`))
      return
    }
    const opener = envelope.from.startsWith('win:') ? envelope.from.slice(4)
      : envelope.from === 'main' && envelope.topic === 'command.execute'
        ? (envelope.payload as { windowId?: string } | null)?.windowId : undefined
    Promise.resolve()
      .then(() => this.#opener.run(opener, () => handler(envelope.payload, envelope.from)))
      .then(
        (payload) => this.#reply(envelope, payload, undefined),
        (error: unknown) => this.#reply(envelope, undefined, asBusError(error)),
      )
  }

  async dispose(): Promise<void> {
    for (const plugin of this.#plugins.values()) {
      try {
        await plugin.module?.deactivate?.()
      } catch (error) {
        this.#options.log(`插件 ${plugin.id} deactivate 失败：${(error as Error).message}`)
      }
      for (const disposer of plugin.disposers) {
        try {
          await disposer()
        } catch {
          // 清理失败不影响退出。
        }
      }
      plugin.storage?.flush()
      for (const pending of plugin.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(busError('E_NO_TARGET', '应用正在退出'))
      }
      plugin.pending.clear()
    }
    for (const flush of this.#flushers) flush()
  }

  /* ------------------------------- 内部 ------------------------------- */

  #readEntry(dir: string): RegistryEntry {
    const fallbackId = path.basename(dir)
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    } catch (error) {
      return { id: fallbackId, dir, error: `manifest.json 读取失败：${(error as Error).message}` }
    }
    const check = validateManifest(raw)
    if (!check.ok || !check.manifest) {
      return { id: fallbackId, dir, error: `manifest 校验失败：${check.errors.join('；')}` }
    }
    return { id: check.manifest.id, dir, manifest: check.manifest }
  }

  #ingest(registry: RegistrySnapshot, statuses: PluginStatus[], warnings: string[]): void {
    const next = new Map<string, LoadedPlugin>()
    for (const status of statuses) {
      const entry = this.#entries.find((item) => item.id === status.id)
      if (!entry) continue
      const previous = this.#plugins.get(status.id)
      const plugin: LoadedPlugin =
        previous ?? {
          id: status.id,
          dir: entry.dir,
          entry,
          manifest: entry.manifest,
          status,
          handlers: new Map(),
          listeners: new Map(),
          createdListeners: new Set(),
          closedListeners: new Set(),
          pending: new Map(),
          disposers: [],
        }
      plugin.status = status
      plugin.manifest = entry.manifest
      plugin.entry = entry
      next.set(status.id, plugin)
      this.#dirs.set(status.id, entry.dir)
    }
    for (const id of [...this.#plugins.keys()]) {
      if (!next.has(id)) this.#plugins.delete(id)
    }
    for (const [id, plugin] of next) this.#plugins.set(id, plugin)
    this.#loaded = { registry, plugins: statuses, warnings }
  }

  #createContext(plugin: LoadedPlugin): PluginMainContext {
    const host = this
    const storage = plugin.storage ?? new JsonStorage(
      path.join(this.#options.userDataDir, 'plugin-data', `${plugin.id}.json`),
      this.#options.log,
    )
    plugin.storage = storage
    this.#flushers.push(() => storage.flush())

    const request = (
      to: string,
      topic: string,
      payload?: unknown,
      options?: { timeoutMs?: number },
    ): Promise<unknown> => host.#requestFromPlugin(plugin, to, topic, payload, options?.timeoutMs)

    const bus: PluginMainBus = {
      request: <T = unknown>(
        to: string,
        topic: string,
        payload?: unknown,
        options?: { timeoutMs?: number },
      ): Promise<T> => request(to, topic, payload, options) as Promise<T>,
      emit: (to, topic, payload) => host.#emitFromPlugin(plugin, to, topic, payload),
      onRequest: (topic, handler) => {
        plugin.handlers.set(topic, handler)
        return () => {
          if (plugin.handlers.get(topic) === handler) plugin.handlers.delete(topic)
        }
      },
    }

    const windows: Omit<PluginMainWindows, 'onCreated' | 'onClosed'> = {
      list: () =>
        host.#windows
          .filter((window) => window.pluginId === plugin.id)
          .map((window) => ({
            id: window.id,
            typeId: window.typeId,
            title: window.title,
            focused: window.focused,
          })),
      focused: () => host.#windows.find((window) => window.focused && window.pluginId === plugin.id)?.id ?? null,
      open: async (typeId, options) => {
        const result = (await request('main', 'window.create', {
          typeId,
          params: options?.state,
          title: options?.title,
        })) as { tabId: string }
        return result.tabId
      },
      close: async (windowId) => {
        await request('main', 'window.close', { id: windowId })
      },
      focus: async (windowId) => {
        await request('main', 'window.focus', { id: windowId })
      },
      setTitle: (windowId, title) => {
        void request('main', 'window.setTitle', { id: windowId, title }).catch((error: unknown) => {
          host.#options.log(`设置窗口标题失败：${error instanceof Error ? error.message : String(error)}`)
        })
      },
      send: (windowId, topic, payload) => {
        host.#emitFromPlugin(plugin, `win:${windowId}`, topic, payload)
      },
    }

    const onCreated = (callback: (info: WindowInfo) => void): (() => void) => {
      plugin.createdListeners.add(callback)
      return () => plugin.createdListeners.delete(callback)
    }
    const onClosed = (callback: (info: WindowInfo) => void): (() => void) => {
      plugin.closedListeners.add(callback)
      return () => plugin.closedListeners.delete(callback)
    }

    return {
      pluginId: plugin.id,
      pluginDir: plugin.dir,
      log: (...args: unknown[]) => this.#options.log(`[${plugin.id}]`, ...args),
      bus,
      windows: Object.assign(windows, { onCreated, onClosed }),
      storage,
      onDispose: (callback) => {
        plugin.disposers.push(callback)
      },
    }
  }

  #requestFromPlugin(
    plugin: LoadedPlugin,
    to: string,
    topic: string,
    payload?: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const openerTabId = this.#opener.getStore()
    if (openerTabId && to === 'main' && (topic === 'window.create' || topic === 'settings.open')) {
      payload = { ...(payload as object), openerTabId }
    }
    const id = `plugin:${plugin.id}#${++this.#seq}`
    const envelope: Envelope = {
      id,
      ts: Date.now(),
      from: `plugin:${plugin.id}`,
      to: to as Address,
      kind: 'request',
      topic,
      payload: payload ?? null,
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        plugin.pending.delete(id)
        reject(busError('E_TIMEOUT', `插件请求 ${topic} → ${to} 超时`))
      }, timeoutMs)
      plugin.pending.set(id, { resolve, reject, timer })
      this.#options.sendToRenderer(envelope)
    })
  }

  #emitFromPlugin(plugin: LoadedPlugin, to: string, topic: string, payload?: unknown): void {
    this.#options.sendToRenderer({
      id: `plugin:${plugin.id}#${++this.#seq}`,
      ts: Date.now(),
      from: `plugin:${plugin.id}`,
      to: to as Address,
      kind: 'event',
      topic,
      payload: payload ?? null,
    })
  }

  #settle(envelope: Envelope): void {
    const pluginId = addressPluginId(envelope.to)
    if (!pluginId) return
    const plugin = this.#plugins.get(pluginId)
    const id = envelope.correlationId
    if (!plugin || !id) return
    const pending = plugin.pending.get(id)
    if (!pending) return
    plugin.pending.delete(id)
    clearTimeout(pending.timer)
    if (envelope.error) pending.reject(envelope.error)
    else pending.resolve(envelope.payload)
  }

  #deliverEvent(plugin: LoadedPlugin, envelope: Envelope): void {
    for (const listener of plugin.listeners.get(envelope.topic) ?? []) {
      try {
        listener(envelope.payload, envelope.from)
      } catch (error) {
        this.#options.log(`插件 ${plugin.id} 事件处理器错误：${(error as Error).message}`)
      }
    }
    if (envelope.topic === 'window.created') {
      const info = envelope.payload as WindowInfo
      if (info?.pluginId !== plugin.id) return
      for (const listener of plugin.createdListeners) listener(info)
    }
    if (envelope.topic === 'window.closed') {
      const info = envelope.payload as WindowInfo
      if (info?.pluginId !== plugin.id) return
      for (const listener of plugin.closedListeners) listener(info)
    }
  }

  #reply(request: Envelope, payload: unknown, error: BusError | undefined): void {
    const envelope: Envelope = {
      id: `${request.to}#reply-${++this.#seq}`,
      ts: Date.now(),
      from: request.to,
      to: request.from,
      kind: 'reply',
      topic: request.topic,
      payload: error ? null : (payload ?? null),
      correlationId: request.id,
    }
    if (error) envelope.error = error
    this.#options.sendToRenderer(envelope)
  }
}

const addressPluginId = (address: string): string | null => {
  if (!address.startsWith('plugin:')) return null
  const id = address.slice('plugin:'.length)
  return id.length > 0 ? id : null
}

/**
 * 把插件抛出的错误归一成能跨 IPC 的 `BusError`。
 *
 * 插件习惯抛 `Object.assign(new Error(message), { code })`。`webContents.send` 用
 * 结构化克隆，Error 只保留 name/message，自定义的 `code` 会被丢掉——归一成普通对象，
 * 错误码才能原样到达渲染层（UI 和 e2e 都靠 code 判断 E_CONFLICT 之类的情况）。
 */
const asBusError = (error: unknown): BusError => {
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; message?: unknown; details?: unknown }
    if (typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      const code = candidate.code as BusErrorCode
      return candidate.details === undefined
        ? { code, message: candidate.message }
        : { code, message: candidate.message, details: candidate.details }
    }
  }
  return busError('E_HANDLER', error instanceof Error ? error.message : String(error))
}

const emptyRegistry = (): RegistrySnapshot => ({
  frameworkVersion: FRAMEWORK_VERSION,
  windowTypes: [],
  commands: [],
  topMenus: [],
  contextMenus: [],
  keybindings: [],
  plugins: [],
})

export { MAX_SESSION_STATE_BYTES }
