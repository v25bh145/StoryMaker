import { _electron as electron, type ElectronApplication, type FrameLocator, type Page } from '@playwright/test'
import type {
  Address,
  Rect,
  WindowGroupInfo,
  WindowInfo,
  NativeMenuItem,
  WindowTabInfo,
  WorkspaceSnapshot,
} from '@storymaker/manifest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface DragDropView {
  kind: string
  targetPath?: string
  accept?: boolean
  hint?: string
  groupId?: string
  reason?: string
}

/** 拖拽会话在控制面上的投影：e2e 只看这里，不读组件内部状态。 */
export interface DragView {
  mode: 'move' | 'resize' | 'tab' | 'entries'
  external: boolean
  entries: Array<{ path: string; kind: string }>
  drop: DragDropView | null
  merge: { groupId: string; index: number } | null
  point: { x: number; y: number } | null
}

export type { Rect, WindowGroupInfo, WindowInfo, WindowTabInfo, WorkspaceSnapshot }

/** 总线请求失败时抛这个，保留 `code` 以便断言错误码。 */
export class BusRequestError extends Error {
  readonly code: string | undefined

  constructor(code: string | undefined, message: string) {
    super(code ? `[${code}] ${message}` : message)
    this.name = 'BusRequestError'
    this.code = code
  }
}

/**
 * 从 `start` 向上找仓库根（有 `apps/shell/package.json` 的那层）。
 * 仓库是 `"type": "module"`，所以不用 `__dirname`。
 */
function findRepoRoot(start: string): string {
  let dir = path.resolve(start)
  for (let depth = 0; depth < 8; depth += 1) {
    if (fs.existsSync(path.join(dir, 'apps', 'shell', 'package.json'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`从 ${start} 向上找不到仓库根（缺 apps/shell/package.json）`)
}

export const repoRoot = findRepoRoot(process.cwd())

/** 驱动在总线里的身份；BusHub 的 `from` 只做类型约束，运行时可以是非保留地址。 */
const TEST_FROM = 'test' as Address


/**
 * 子进程环境。
 *
 * 从桌面端 / Electron 里起的终端常常带着 `ELECTRON_RUN_AS_NODE=1`，继承下去会让
 * Electron 退化成纯 Node（`require('electron').app` 是 undefined，进程立刻崩），
 * 表现成 Playwright 的 "Process failed to launch!"。这里显式剔掉。
 */
function launchEnv(userDataDir: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key === 'ELECTRON_RUN_AS_NODE') continue
    env[key] = value
  }
  return { ...env, STORYMAKER_TEST: '1', STORYMAKER_TEST_LOCALE: 'zh-CN', STORYMAKER_USER_DATA: userDataDir, ...extra }
}

export interface LaunchOptions {
  firstRunTutorial?: boolean
  /** 不传就自己建一个临时目录，`dispose()` 时删掉。 */
  userDataDir?: string
  env?: Record<string, string>
  args?: string[]
  /** 在应用启动前写种子文件（例如预置 workspace.json）。 */
  prepare?: (userDataDir: string) => void
}

export interface CreateWindowInput {
  typeId: string
  params?: unknown
  dedupeKey?: string
  geometry?: Rect
  title?: string
  /** 指定并入哪个组；不传时按「去重 → 同类型归并 → 新组」解析。 */
  groupId?: string
}

export interface WindowQuery {
  typeId?: string
  pluginId?: string
  dedupeKey?: string
}

export interface SeedFolderOptions {
  roots: string[]
  expanded?: Record<string, boolean>
  selected?: string | null
  showHidden?: boolean
  geometry?: Rect
}

/**
 * v2 的种子工作区：一个组、一个 folder 标签。
 *
 * 组 id 用 `g1`、标签 id 用 `w1`，和运行时新开窗口的命名一致。
 */
export function folderWorkspace(options: SeedFolderOptions): WorkspaceSnapshot {
  const root = options.roots[0] ?? '/'
  return {
    version: 2,
    zCounter: 1,
    focusedId: 'g1',
    presets: [],
    groups: [
      {
        id: 'g1',
        geometry: options.geometry ?? { x: 40, y: 40, width: 420, height: 640 },
        displayState: 'normal',
        z: 1,
        activeTabId: 'w1',
        tabs: [
          {
            id: 'w1',
            typeId: 'folder',
            pluginId: 'folder',
            title: '文件夹',
            dedupeKey: null,
            sessionState: {
              stateVersion: 1,
              roots: options.roots,
              expanded: options.expanded ?? { [root]: true },
              selected: options.selected ?? null,
              showHidden: options.showHidden ?? false,
            },
          },
        ],
      },
    ],
  }
}

/**
 * 真实 Electron 应用的测试驱动。
 *
 * 纪律（见 CONTEXT.md 的「测试驱动」）：
 * - 行为一律走总线：`hub.request('test', 'main', topic, payload)`，保证真的经过 main 端点；
 * - 读数直读：快照、窗口上下文、workspace.json 都从驱动这一侧直接拿。
 */
export class StoryMakerApp {
  readonly userDataDir: string
  #app: ElectronApplication | null = null
  #page: Page | null = null
  #ownsUserData = false

  private constructor(userDataDir: string) {
    this.userDataDir = userDataDir
  }

  /** 拉起一个真实实例并等到 `phase === 'ready'`。 */
  static async launch(options: LaunchOptions = {}): Promise<StoryMakerApp> {
    const owned = !options.userDataDir
    const userDataDir = options.userDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-e2e-user-'))
    const instance = new StoryMakerApp(userDataDir)
    instance.#ownsUserData = owned
    if (!options.firstRunTutorial) {
      const pluginDir = path.join(userDataDir, 'plugin-data')
      const tutorialState = path.join(pluginDir, 'tutorial.json')
      fs.mkdirSync(pluginDir, { recursive: true })
      if (!fs.existsSync(tutorialState)) fs.writeFileSync(tutorialState, JSON.stringify({ firstRunShown: true }))
    }
    options.prepare?.(userDataDir)
    await instance.#start(options)
    return instance
  }

  get app(): ElectronApplication {
    if (!this.#app) throw new Error('应用未启动')
    return this.#app
  }

  get page(): Page {
    if (!this.#page) throw new Error('应用未启动')
    return this.#page
  }

  async #start(options: LaunchOptions): Promise<void> {
    fs.mkdirSync(this.userDataDir, { recursive: true })
    const app = await electron.launch({
      cwd: repoRoot,
      args: [path.join(repoRoot, 'apps', 'shell'), ...(options.args ?? [])],
      env: launchEnv(this.userDataDir, options.env),
      timeout: 60_000,
    })
    this.#app = app
    const page = await app.firstWindow()
    this.#page = page
    page.setDefaultTimeout(15_000)
    if (process.env.E2E_DEBUG) {
      page.on('console', (message) => console.log(`  [renderer:${message.type()}] ${message.text()}`))
      page.on('pageerror', (error) => console.log(`  [renderer:pageerror] ${error.message}`))
    }

    await page.waitForFunction(
      () => {
        const sm = window.__sm
        if (!sm) return false
        return sm.store.getState().phase !== 'loading'
      },
      undefined,
      { timeout: 30_000 },
    )

    const status = await page.evaluate(() => {
      const state = window.__sm!.store.getState()
      return { phase: state.phase, error: state.error }
    })
    if (status.phase !== 'ready') {
      throw new Error(`应用启动失败（phase=${status.phase}）：${status.error ?? '未知错误'}`)
    }
  }

  /** 关掉应用；可以重复调用。 */
  /** 改主窗口内容尺寸（用来验证换桌面尺寸时窗口还贴着边）。 */
  async resizeMainWindow(width: number, height: number): Promise<void> {
    await this.app.evaluate(({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0]
      win?.setContentSize(Math.round(size.width), Math.round(size.height))
    }, { width, height })
  }

  async close(): Promise<void> {
    const app = this.#app
    this.#app = null
    this.#page = null
    if (!app) return
    try {
      // 退出守卫会让 app.close() 走原生确认框；测试收尾直接退出，不等守卫。
      await app.evaluate(({ app: electronApp }) => electronApp.exit(0))
    } catch {
      // 应用可能已经关了。
    }
    try {
      await app.close()
    } catch {
      // 应用可能已经被用例 quit 掉了；关闭失败不应该盖住真正的断言失败。
    }
  }

  /** 关掉应用，并删掉自己建的临时 userData。 */
  async dispose(): Promise<void> {
    const dir = this.userDataDir
    const owned = this.#ownsUserData
    await this.close()
    if (owned) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }

  /** 保存会话 → 关掉应用 → 用同一个 userData 重新拉起。 */
  async restart(): Promise<void> {
    await this.saveNow()
    await this.close()
    await this.#start({})
  }

  /* -------------------------------- 行为 -------------------------------- */

  /** 从渲染层发一个总线请求（`from: 'test'`）。 */
  async request<T = unknown>(to: string, topic: string, payload?: unknown): Promise<T> {
    const outcome = await this.page.evaluate(
      async (input) => {
        try {
          const value = await window.__sm!.hub.request(input.from as Address, input.to as Address, input.topic, input.payload)
          return { ok: true as const, value }
        } catch (error) {
          const failure = error as { code?: unknown; message?: unknown }
          return {
            ok: false as const,
            code: typeof failure.code === 'string' ? failure.code : undefined,
            message: typeof failure.message === 'string' ? failure.message : String(error),
          }
        }
      },
      { from: TEST_FROM, to, topic, payload },
    )
    if (!outcome.ok) throw new BusRequestError(outcome.code, outcome.message)
    return outcome.value as T
  }

  createWindow(input: CreateWindowInput): Promise<{ id: string; tabId: string; created: boolean }> {
    return this.request('main', 'window.create', input)
  }

  async closeWindow(id: string, force = false): Promise<void> {
    await this.request('main', 'window.close', { id, force })
  }

  async focusWindow(id: string): Promise<void> {
    await this.request('main', 'window.focus', { id })
  }

  /** 执行一条命令（走 `command.execute` → `dispatchCommand`）。 */
  async command(commandId: string, args?: Record<string, unknown>): Promise<void> {
    await this.request('main', 'command.execute', { commandId, args })
  }

  /* -------------------------------- 读数 -------------------------------- */

  /** 控制面看到的是组：几何、叠放、焦点与组内标签顺序。 */
  windows(query: WindowQuery = {}): Promise<WindowGroupInfo[]> {
    return this.request('main', 'window.query', query)
  }

  windowById(id: string): Promise<WindowGroupInfo | null> {
    return this.request('main', 'window.get', { id })
  }

  /** 组里的活跃标签。 */
  async activeTab(id: string): Promise<WindowTabInfo | null> {
    const group = await this.windowById(id)
    return group?.tabs.find((tab) => tab.id === group.activeTabId) ?? null
  }

  snapshot(): Promise<WorkspaceSnapshot> {
    return this.request('main', 'layout.snapshot')
  }

  saveNow(): Promise<boolean> {
    return this.page.evaluate(async () => await window.__sm!.saveNow())
  }

  /** 最后一次重建出来的原生菜单模板；e2e 用它断言菜单结构与 command id。 */
  menuTemplate(): Promise<NativeMenuItem[]> {
    return this.page.evaluate(() => window.__sm!.menuTemplate ?? [])
  }

  /** 直接读 `<userData>/workspace.json`；没写过就是 null。 */
  readWorkspace(): WorkspaceSnapshot | null {
    const file = path.join(this.userDataDir, 'workspace.json')
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8')) as WorkspaceSnapshot
  }

  /** 窗口自己声明的上下文（插件通过 `setContext` 写进来的）。传组 id 取活跃标签的。 */
  contextOf(id: string): Promise<Record<string, unknown>> {
    return this.page.evaluate((windowId) => {
      const state = window.__sm!.store.getState()
      const tab = state.tabs[windowId] ?? state.tabs[state.groups[windowId]?.activeTabId ?? '']
      return tab ? tab.context : {}
    }, id)
  }

  desktop(): Promise<{ width: number; height: number }> {
    return this.page.evaluate(() => window.__sm!.store.getState().desktop)
  }

  /* -------------------------------- 便利 -------------------------------- */

  /** 开一个 editor 窗口并等到它的 iframe 就绪。 */
  async openEditor(filePath: string): Promise<WindowGroupInfo> {
    // dedupeKey 用 realpath：插件（比如文件夹窗口的 drag-drop）也是这么拼的，
    // 否则 /var 与 /private/var 两个写法会让「同一个文件」被当成两个。
    const real = fs.realpathSync(filePath)
    const { id } = await this.createWindow({
      typeId: 'editor',
      params: { filePath },
      dedupeKey: `file:${real}`,
    })
    return this.waitForReady(id)
  }

  async waitForReady(id: string, timeoutMs = 20_000): Promise<WindowGroupInfo> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const info = await this.windowById(id)
      const active = info?.tabs.find((tab) => tab.id === info.activeTabId)
      if (active?.ready) return info!
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`窗口 ${id} 在 ${timeoutMs}ms 内没有就绪`)
  }

  /** 进到某个组的活跃标签 iframe 里找元素（`plugin://` 的跨 origin 帧）。 */
  frame(id: string): FrameLocator {
    return this.page.frameLocator(`[data-window-id="${id}"] iframe[data-active-tab="true"]`)
  }

  /**
   * 按住标题栏不松手，供测试检查拖动中的投放反馈。
   * 配合 `moveWindowDrag` + `endWindowDrag` 使用。
   */
  async beginWindowDrag(id: string): Promise<void> {
    const titlebar = this.page.locator(`[data-window-id="${id}"] .window-titlebar`)
    const box = await titlebar.boundingBox()
    if (!box) throw new Error(`窗口 ${id} 的标题栏不可见`)
    const startX = box.x + Math.min(60, box.width / 2)
    const startY = box.y + box.height / 2
    await this.page.mouse.move(startX, startY)
    await this.page.mouse.down()
  }

  /* ------------------------------ 文件拖拽 ------------------------------ */

  /** 文件树里某一行的中心点（组内坐标换算到整个页面的坐标）。 */
  async rowCenter(groupId: string, target: string): Promise<{ x: number; y: number }> {
    const row = this.frame(groupId).locator(`.tree-row[data-path="${escapeAttribute(target)}"]`)
    await row.scrollIntoViewIfNeeded()
    const box = await row.boundingBox()
    if (!box) throw new Error(`看不到 ${target} 这一行`)
    return { x: box.x + Math.min(90, box.width / 2), y: box.y + box.height / 2 }
  }

  /** 按住某个文件/文件夹行开始拖：先按下指针，再挪过 4px 的阈值。 */
  async beginFileDrag(groupId: string, target: string): Promise<void> {
    // 源窗口可能被别的窗口盖住；先抬起来，指针才真的落在它里面。
    await this.focusWindow(groupId)
    const point = await this.rowCenter(groupId, target)
    await this.page.mouse.move(point.x, point.y)
    await this.page.mouse.down()
    // 拖拽要过 4px 阈值才会真正开始。
    await this.page.mouse.move(point.x + 8, point.y, { steps: 2 })
  }

  /** 拖动中把指针挪到某个坐标（松手由 `dropDrag` / `cancelDrag` 决定）。 */
  async moveDragTo(x: number, y: number): Promise<void> {
    await this.page.mouse.move(x, y, { steps: 6 })
  }

  /** 松手，结束这次拖拽。 */
  async dropDrag(): Promise<void> {
    await this.page.mouse.up()
  }

  /** 按 Esc 取消拖拽（松手不产生任何动作）。 */
  async cancelDrag(): Promise<void> {
    await this.page.keyboard.press('Escape')
    await this.page.mouse.up()
  }

  /** 把一行拖到某个坐标并松手。 */
  async dragFileTo(groupId: string, target: string, x: number, y: number): Promise<void> {
    await this.beginFileDrag(groupId, target)
    await this.moveDragTo(x, y)
    await this.dropDrag()
  }

  /** 拖影上的文案；没有拖影时返回 null。 */
  dragGhost(): Promise<string | null> {
    return this.page.evaluate(() => {
      const ghost = document.querySelector('.drag-ghost')
      return ghost ? (ghost.textContent ?? '') : null
    })
  }

  /** 拖拽会话的实时状态（payload / 当前落点）。 */
  dragState(): Promise<DragView | null> {
    return this.page.evaluate(() => {
      const drag = window.__sm?.store.getState().drag
      if (!drag) return null
      return {
        mode: drag.mode,
        external: drag.external === true,
        entries: (drag.entries ?? []).map((entry) => ({ path: entry.path, kind: entry.kind })),
        drop: drag.drop ?? null,
        merge: drag.merge ?? null,
        point: drag.point ?? null,
      }
    })
  }

  /** 树里空白区域的一个点（最后一行下面）。 */
  async treeEmptyPoint(groupId: string): Promise<{ x: number; y: number }> {
    const tree = this.frame(groupId).locator('.tree')
    const box = await tree.boundingBox()
    if (!box) throw new Error(`组 ${groupId} 的树不可见`)
    return { x: box.x + 40, y: box.y + box.height - 12 }
  }

  /** 组的标题栏中心（拖到组里 = 在这个组打开）。 */
  async titlebarPoint(groupId: string): Promise<{ x: number; y: number }> {
    const box = await this.page.locator(`[data-window-id="${groupId}"] .window-titlebar`).boundingBox()
    if (!box) throw new Error(`组 ${groupId} 的标题栏不可见`)
    return { x: box.x + box.width - 30, y: box.y + box.height / 2 }
  }

  /**
   * 模拟一次从 Finder 拖进来。
   *
   * 真实拖入的路径来自 `webUtils.getPathForFile`，测试里造不出带真实路径的 File，
   * 所以这里直接走 shell 处理外部拖入的那一段；「插件举手 → 遮罩接管」那一跳由
   * `arm` 开关单独覆盖。
   */
  async simulateExternalDrop(
    paths: string[],
    x: number,
    y: number,
    options: { altKey?: boolean; arm?: boolean } = {},
  ): Promise<void> {
    await this.page.evaluate(
      async ({ paths: list, x: pointX, y: pointY, altKey, arm }) => {
        const shell = window.__sm
        if (!shell) throw new Error('没有 __sm')
        if (arm !== false) shell.beginExternalDrag()
        await shell.simulateExternalDrop(list, pointX, pointY, altKey === true)
      },
      { paths, x, y, altKey: options.altKey === true, arm: options.arm },
    )
  }

  /** 按住某个缩放手柄拖动，结束再松手——用于验证贴合边的联动拉伸。 */
  async resizeWindowBy(id: string, handle: string, dx: number, dy: number): Promise<void> {
    const grip = this.page.locator(`[data-window-id="${id}"] .resize-handle.resize-${handle}`)
    const box = await grip.boundingBox()
    if (!box) throw new Error(`窗口 ${id} 的缩放手柄 ${handle} 不可见`)
    // 手柄压在两窗边界上时，边界点可能被判给邻居的同类手柄；
    // 往窗口内侧挪 2px，确保按下的是这个窗口自己的手柄。
    const layer = await this.page.locator(`[data-window-id="${id}"]`).boundingBox()
    let startX = box.x + box.width / 2
    let startY = box.y + box.height / 2
    if (layer) {
      const centerX = layer.x + layer.width / 2
      const centerY = layer.y + layer.height / 2
      startX += startX > centerX ? -2 : 2
      startY += startY > centerY ? -2 : 2
    }
    await this.page.mouse.move(startX, startY)
    await this.page.mouse.down()
    await this.page.mouse.move(startX + dx, startY + dy, { steps: 8 })
    await this.page.mouse.up()
  }

  /** 按住某个标签不松手，用于拆出/迁移。 */
  async beginTabDrag(groupId: string, tabId: string): Promise<void> {
    // 先抬到最上面：被别的窗口压住时，mouse.down 落在别人身上，拖拽压根不会开始。
    await this.focusWindow(groupId)
    const locator = this.page.locator(
      `[data-window-id="${groupId}"] .window-tab[data-tab-id="${tabId}"]`,
    )
    const box = await locator.boundingBox()
    if (!box) throw new Error(`标签 ${tabId} 不可见`)
    await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await this.page.mouse.down()
  }

  /**
   * 直接调运行时把标签移到目标组。
   *
   * 标签条在只剩一个标签时收起，所以「最后一个标签」没法用指针拖，
   * 这条路径只能从控制面触发。
   */
  async moveTab(tabId: string, groupId: string, index: number): Promise<boolean> {
    return this.page.evaluate(
      ([tabId, targetId, at]) => {
        const sm = window.__sm as unknown as {
          moveTab: (tab: string, group: string, index: number) => boolean
        }
        return sm.moveTab(tabId, targetId, at)
      },
      [tabId, groupId, index] as [string, string, number],
    )
  }

  /** 拖动中把指针移到目标坐标。 */
  async moveWindowDrag(x: number, y: number): Promise<void> {
    await this.page.mouse.move(x, y, { steps: 8 })
  }

  /** 松手，结束拖动。 */
  async endWindowDrag(): Promise<void> {
    await this.page.mouse.up()
  }

  /** 把 `id` 的标题栏拖到屏幕坐标 `(x, y)` 并松手。 */
  async dragWindowTo(id: string, x: number, y: number): Promise<void> {
    await this.beginWindowDrag(id)
    await this.moveWindowDrag(x, y)
    await this.endWindowDrag()
  }

  /** 按住标题栏拖 `dx, dy` 像素。 */
  async dragWindow(id: string, dx: number, dy: number): Promise<void> {
    const titlebar = this.page.locator(`[data-window-id="${id}"] .window-titlebar`)
    const box = await titlebar.boundingBox()
    if (!box) throw new Error(`窗口 ${id} 的标题栏不可见`)
    const startX = box.x + Math.min(60, box.width / 2)
    const startY = box.y + box.height / 2
    await this.page.mouse.move(startX, startY)
    await this.page.mouse.down()
    await this.page.mouse.move(startX + dx, startY + dy, { steps: 8 })
    await this.page.mouse.up()
  }
}

/** 把路径塞进 CSS 属性选择器。 */
const escapeAttribute = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
