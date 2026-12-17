import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, protocol, shell, type MenuItemConstructorOptions } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  FRAMEWORK_VERSION,
  type AppLocale,
  type DialogConfirmOptions,
  type Envelope,
  type NativeMenuItem,
  type WindowInfo,
  type WorkspaceSnapshot,
} from '@storymaker/manifest'
import { toMenuTemplate } from '../shared/menu-template'
import { CHANNELS, type BootstrapResult, type MessageOptions, type SaveImageInput, type SavedImage } from '../shared/protocol'
import { PluginHost } from './plugins'
import { WorkspaceStore } from './workspace-store'
import { releaseDate } from '../../package.json'

const TEST = process.env.STORYMAKER_TEST === '1'
// 品牌化的开发版可执行文件也可能返回 isPackaged=true，传入源码目录时仍走开发路径。
const isPackaged = app.isPackaged && !process.defaultApp
const userDataPath = app.getPath('userData')
app.setName('StoryMaker')

/**
 * 测试用户目录必须在任何 path / cookie 读取之前落地：WorkspaceStore、PluginHost、
 * Electron session 都从这里取根目录，晚一步就会写到真实用户目录里。
 */
const testUserData = process.env.STORYMAKER_USER_DATA
app.setPath('userData', testUserData ? path.resolve(testUserData) : userDataPath)
if (TEST) app.disableHardwareAcceleration()

/**
 * 测试模式默认在后台跑，不抢 macOS 前台：
 * - `accessory` 激活策略让 app 不进 Dock、不激活、不切 Space；
 * - 主窗口不 show（渲染照常进行，CDP 输入与 rAF 都不受影响）。
 * 需要盯着窗口看时设 `STORYMAKER_TEST_SHOW=1`。
 */
const testBackground = TEST && process.env.STORYMAKER_TEST_SHOW !== '1'
if (testBackground && process.platform === 'darwin') app.setActivationPolicy('accessory')

/**
 * 测试模式下原生目录选择器的替代输入：`STORYMAKER_TEST_FOLDERS` 用 path.delimiter 分隔，
 * 每次「添加文件夹」按顺序取一个（用完后回到第一个）。只认测试模式，不影响真实运行。
 */
const testDialogDelayMs = Number(process.env.STORYMAKER_TEST_DIALOG_DELAY_MS ?? '0')
const testFolders = (process.env.STORYMAKER_TEST_FOLDERS ?? '')
  .split(path.delimiter)
  .filter(Boolean)
let testFolderCursor = 0

/**
 * 测试模式下原生图片选择器的替代输入：`STORYMAKER_TEST_IMAGE` 指向一张真实存在的图片。
 */
const testImages = (process.env.STORYMAKER_TEST_IMAGE ?? '').split(path.delimiter).filter(Boolean)
const testOpenFiles = (process.env.STORYMAKER_TEST_OPEN_FILE ?? '').split(path.delimiter).filter(Boolean)
let testOpenFileCursor = 0
let testImageCursor = 0

const fontFile = () => path.join(app.getPath('userData'), 'font.json')
const isFont = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value)
const themeFile = () => path.join(app.getPath('userData'), 'theme.json')
const localeFile = () => path.join(app.getPath('userData'), 'locale.json')
const isLocale = (value: unknown): value is AppLocale => value === 'zh-CN' || value === 'en'
let locale: AppLocale = 'en'

function writePreference(target: string, value: unknown): void {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temporary = `${target}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(value))
  fs.renameSync(temporary, target)
}

const isTheme = (value: unknown): value is 'light' | 'dark' | 'system' =>
  value === 'light' || value === 'dark' || value === 'system'

/** 图片资源目录：插件文档里写绝对路径，渲染时再换成 asset:// 交给协议层读盘。 */
const resourceImageDir = (): string => path.join(app.getPath('userData'), 'resource', 'image')

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

const assetUrl = (abs: string): string => `asset://image?path=${encodeURIComponent(abs)}`

/**
 * 测试模式下原生确认框的替代输入：`STORYMAKER_TEST_CONFIRM` 是逗号分隔的按钮下标，
 * 每弹一次按顺序取一个（用完后循环）。点不到的原生弹窗靠它驱动。
 */
/**
 * 测试模式下「另存为」的替代输入：`STORYMAKER_TEST_SAVE_FILE` 是 path.delimiter 分隔的路径，
 * 每弹一次按顺序取一个（用完后循环）。
 */
const testSaveFiles = (process.env.STORYMAKER_TEST_SAVE_FILE ?? '').split(path.delimiter).filter(Boolean)
let testSaveCursor = 0

const testTrashDir = process.env.STORYMAKER_TEST_TRASH ?? ''
const scriptedConfirms = (process.env.STORYMAKER_TEST_CONFIRM ?? '')
  .split(',')
  .map((item) => Number(item.trim()))
  .filter((value) => Number.isInteger(value) && value >= 0)
let confirmCursor = 0

let mainWindow: BrowserWindow | null = null
let pluginHost: PluginHost | null = null
let workspaceStore: WorkspaceStore | null = null
let bootstrapResult: BootstrapResult | null = null
let latestSnapshot: WorkspaceSnapshot | null = null
let quitting = false

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'plugin',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: 'asset',
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
])

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
}

const PLUGIN_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: asset:",
  "font-src 'self'",
  "connect-src 'none'",
].join('; ')

const log = (...args: unknown[]): void => {
  console.log('[storymaker]', ...args)
}

const builtInPlugins = () => path.resolve(app.getAppPath(), ...(isPackaged ? [] : ['..', '..']), 'plugins')

const pluginDirs = (): string[] => {
  const dirs = [builtInPlugins()]
  for (const arg of process.argv) {
    if (arg.startsWith('--plugin-dir=')) dirs.push(path.resolve(arg.slice('--plugin-dir='.length)))
  }
  const fromEnv = process.env.STORYMAKER_PLUGIN_DIR
  if (fromEnv) {
    for (const part of fromEnv.split(path.delimiter)) {
      if (part.trim()) dirs.push(path.resolve(part))
    }
  }
  return dirs
}

const readBootstrap = (): BootstrapResult => {
  if (bootstrapResult) return bootstrapResult
  const store = workspaceStore!
  const read = store.read()
  const plugins = pluginHost!.result
  bootstrapResult = {
    bootstrap: {
      frameworkVersion: FRAMEWORK_VERSION,
      locale,
      appVersion: app.getVersion(),
      releaseDate,
      registry: plugins.registry,
      workspace: read.workspace,
      plugins: plugins.plugins,
      paths: {
        userData: app.getPath('userData'),
        plugins: path.join(app.getPath('userData'), 'plugins'),
        repoPlugins: builtInPlugins(),
      },
      platform: process.platform,
      isPackaged,
    },
    warnings: [...plugins.warnings, ...read.warnings],
  }
  return bootstrapResult
}

const registerPluginProtocol = (): void => {
  protocol.handle('plugin', async (request) => {
    const url = new URL(request.url)
    const pluginId = url.hostname
    const dir = pluginHost?.dirOf(pluginId)
    if (!dir) return new Response(`plugin ${pluginId} 不存在`, { status: 404 })

    let relative = decodeURIComponent(url.pathname)
    if (!relative || relative === '/') {
      const types = pluginHost?.result.registry.windowTypes.filter((type) => type.pluginId === pluginId) ?? []
      relative = `/${types[0]?.entry ?? 'index.html'}`
    }

    const root = path.resolve(dir)
    const abs = path.resolve(root, `.${relative}`)
    if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) {
      return new Response('路径越界', { status: 403 })
    }

    try {
      const data = await fs.promises.readFile(abs)
      const headers: Record<string, string> = {
        'content-type': MIME[path.extname(abs).toLowerCase()] ?? 'application/octet-stream',
        'content-security-policy': PLUGIN_CSP,
        'cache-control': 'no-cache',
      }
      return new Response(data, { status: 200, headers })
    } catch {
      return new Response(`找不到 ${relative}`, { status: 404 })
    }
  })
}

const registerAssetProtocol = (): void => {
  protocol.handle('asset', async (request) => {
    const url = new URL(request.url)
    if (url.hostname !== 'image') return new Response('未知资源类型', { status: 404 })
    const target = url.searchParams.get('path')
    if (!target) return new Response('缺少 path', { status: 400 })

    const root = resourceImageDir()
    const abs = path.resolve(target)
    if (!abs.startsWith(`${root}${path.sep}`)) return new Response('路径越界', { status: 403 })

    const mime = IMAGE_MIME[path.extname(abs).toLowerCase()]
    if (!mime) return new Response('不是图片', { status: 415 })

    try {
      const data = await fs.promises.readFile(abs)
      return new Response(data, {
        status: 200,
        headers: { 'content-type': mime, 'cache-control': 'no-cache' },
      })
    } catch {
      return new Response('找不到图片', { status: 404 })
    }
  })
}

const applyMenu = (items: NativeMenuItem[]): void => {
  const template = toMenuTemplate(items, (commandId) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(CHANNELS.menuCommand, commandId)
    }
  })
  const bindDevTools = (items: typeof template): void => {
    for (const item of items) {
      if (item.id === 'app.devTools') {
        item.click = () => {
          const contents = mainWindow?.webContents
          if (!contents) return
          if (contents.isDevToolsOpened()) contents.closeDevTools()
          else contents.openDevTools({ mode: 'detach' })
        }
      }
      if (item.submenu) bindDevTools(item.submenu)
    }
  }
  bindDevTools(template)
  Menu.setApplicationMenu(
    template.length > 0
      ? Menu.buildFromTemplate(template as MenuItemConstructorOptions[])
      : null,
  )
}

const appIconPath = () => isPackaged
  ? path.join(process.resourcesPath, 'storymaker-icon.png')
  : path.resolve(app.getAppPath(), '..', '..', 'build', 'storymaker-icon.png')

const createMainWindow = (): BrowserWindow => {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: 'StoryMaker',
    icon: appIconPath(),
    backgroundColor: '#e9edf3',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      // 后台模式下窗口一直不 show；关掉节流，保证 timer / rAF 仍是前台节奏。
      backgroundThrottling: !testBackground,
    },
  })

  window.once('ready-to-show', () => {
    if (!testBackground) window.show()
  })
  window.on('close', (event) => {
    if (finished) return
    event.preventDefault()
    app.quit()
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    const current = window.webContents.getURL()
    if (url !== current) event.preventDefault()
  })
  window.webContents.on('console-message', (_event, level, message, line, source) => {
    if (level >= 2) log(`renderer[${level}] ${message} (${source}:${line})`)
  })
  window.webContents.on('did-fail-load', (_event, code, description, url) => {
    log(`页面加载失败 ${code} ${description} ${url}`)
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    log(`渲染进程退出：${details.reason} (${details.exitCode})`)
  })
  window.webContents.on('preload-error', (_event, preloadPath, error) => {
    log(`preload 失败 ${preloadPath}: ${error.message}`)
  })

  const target = path.join(__dirname, '..', 'renderer', 'index.html')
  const query: Record<string, string> = {}
  if (TEST) query.test = '1'
  void window
    .loadFile(target, Object.keys(query).length > 0 ? { query } : undefined)
    .catch((error) => log('渲染层加载失败', error))
  return window
}

const showMessageBox = (
  parent: BrowserWindow | undefined,
  options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> =>
  parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)

const registerIpc = (): void => {
  ipcMain.handle(CHANNELS.bootstrap, () => readBootstrap())

  ipcMain.handle(CHANNELS.workspaceSave, (_event, snapshot: WorkspaceSnapshot) => {
    latestSnapshot = snapshot
    return workspaceStore!.write(snapshot)
  })

  ipcMain.handle(CHANNELS.dialogConfirm, async (_event, options: DialogConfirmOptions) => {
    if (TEST && scriptedConfirms.length > 0) {
      const response = scriptedConfirms[confirmCursor % scriptedConfirms.length]!
      confirmCursor += 1
      console.log(`[test] dialog.confirm -> ${response}（${options.buttons.join(' / ')}）`)
      return response
    }
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    const result = await showMessageBox(parent, {
      type: 'question',
      title: options.title,
      message: options.message,
      detail: options.detail,
      buttons: options.buttons,
      cancelId: options.cancelId,
      defaultId: options.defaultId,
      noLink: true,
    })
    return result.response
  })

  ipcMain.handle(CHANNELS.saveFile, async (_event, options?: { title?: string; defaultPath?: string; defaultName?: string }) => {
    if (TEST && testSaveFiles.length > 0) {
      const picked = testSaveFiles[testSaveCursor % testSaveFiles.length]!
      testSaveCursor += 1
      console.log(`[test] dialog.saveFile -> ${picked}（${options?.title ?? '保存'}）`)
      return picked
    }
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    const suggested =
      options?.defaultPath && options?.defaultName
        ? path.join(options.defaultPath, options.defaultName)
        : options?.defaultPath
    const saveOptions: Electron.SaveDialogOptions = {
      title: options?.title ?? '另存为',
      defaultPath: suggested,
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    }
    const result = parent
      ? await dialog.showSaveDialog(parent, saveOptions)
      : await dialog.showSaveDialog(saveOptions)
    if (result.canceled || !result.filePath) return null
    return result.filePath
  })

  ipcMain.handle(CHANNELS.openImage, async (_event, options?: { defaultPath?: string }) => {
    if (TEST && testImages.length > 0) {
      const picked = testImages[testImageCursor % testImages.length]!
      testImageCursor += 1
      return picked
    }
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    const openOptions = {
      title: '插入图片',
      properties: ['openFile'] as const,
      defaultPath: options?.defaultPath,
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }],
    }
    const result = parent
      ? await dialog.showOpenDialog(parent, openOptions as never)
      : await dialog.showOpenDialog(openOptions as never)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  ipcMain.handle(CHANNELS.openFile, async (_event, options?: { defaultPath?: string; title?: string }) => {
    if (TEST && testOpenFiles.length > 0) {
      const picked = testOpenFiles[testOpenFileCursor % testOpenFiles.length]!
      testOpenFileCursor += 1
      return [picked]
    }
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    const openOptions = {
      title: options?.title ?? '选择附件',
      properties: ['openFile', 'multiSelections'] as const,
      defaultPath: options?.defaultPath,
    }
    const result = parent
      ? await dialog.showOpenDialog(parent, openOptions as never)
      : await dialog.showOpenDialog(openOptions as never)
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle(CHANNELS.saveImage, async (_event, input: SaveImageInput): Promise<SavedImage | null> => {
    let bytes: Buffer
    let extension: string
    if (input.sourcePath) {
      extension = path.extname(input.sourcePath).toLowerCase()
      if (!IMAGE_MIME[extension]) return null
      bytes = await fs.promises.readFile(input.sourcePath)
    } else {
      extension = `.${(input.extension ?? 'png').replace(/^\./, '').toLowerCase()}`
      if (!IMAGE_MIME[extension]) return null
      bytes = Buffer.from(input.data ?? '', 'base64')
    }
    if (bytes.length === 0 || bytes.length > 20 * 1024 * 1024) return null

    const dir = resourceImageDir()
    await fs.promises.mkdir(dir, { recursive: true })
    const name = `img-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}${extension}`
    const abs = path.join(dir, name)
    await fs.promises.writeFile(abs, bytes)
    return { path: abs, url: assetUrl(abs) }
  })

  ipcMain.handle(CHANNELS.dialogMessage, async (_event, options: MessageOptions) => {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    await showMessageBox(parent, {
      type: options.type ?? 'info',
      title: options.title,
      message: options.message,
      buttons: [locale === 'en' ? 'OK' : '好'],
      noLink: true,
    })
  })

  ipcMain.handle(CHANNELS.openFolder, async (_event, options?: { defaultPath?: string; title?: string; single?: boolean }) => {
    // 测试模式：e2e 没办法操作系统目录选择器，用环境变量给的路径序列顶替，循环取用。
    // 延迟用于回归「用户在原生对话框里挑很久，请求被 5 秒超时打断」这条路径。
    if (TEST && testFolders.length > 0) {
      const picked = testFolders[testFolderCursor % testFolders.length]!
      testFolderCursor += 1
      if (testDialogDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, testDialogDelayMs))
      }
      return [picked]
    }
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    const dialogOptions: Electron.OpenDialogOptions = {
      title: options?.title || '添加文件夹',
      properties: options?.single ? ['openDirectory', 'createDirectory'] : ['openDirectory', 'multiSelections'],
      defaultPath: options?.defaultPath,
    }
    const result = parent ? await dialog.showOpenDialog(parent, dialogOptions) : await dialog.showOpenDialog(dialogOptions)
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle(CHANNELS.fontGet, () => {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(fontFile(), 'utf8'))
      return isFont(value) ? value : ''
    } catch {
      return ''
    }
  })
  ipcMain.handle(CHANNELS.fontSet, (_event, value: unknown) => {
    if (!isFont(value)) throw new Error('Invalid font name')
    writePreference(fontFile(), value.trim())
    return value.trim()
  })

  ipcMain.handle(CHANNELS.themeGet, () => nativeTheme.themeSource)
  ipcMain.handle(CHANNELS.themeSet, (_event, theme: unknown) => {
    if (!isTheme(theme)) throw new Error('未知主题')
    writePreference(themeFile(), theme)
    nativeTheme.themeSource = theme
    return theme
  })

  ipcMain.handle(CHANNELS.localeSet, (_event, value: unknown) => {
    if (!isLocale(value)) throw new Error('Unsupported language')
    writePreference(localeFile(), value)
    locale = value
    if (bootstrapResult) bootstrapResult.bootstrap.locale = value
    return value
  })

  ipcMain.handle(CHANNELS.reveal, (_event, targetPath: string) => {
    shell.showItemInFolder(targetPath)
  })

  ipcMain.handle(CHANNELS.fsTrash, async (_event, targetPath: string) => {
    // 测试里没有真的废纸篓：挪进一个目录，测试据此断言「东西还在、可恢复」。
    if (TEST && testTrashDir) {
      await fs.promises.mkdir(testTrashDir, { recursive: true })
      const name = path.basename(targetPath)
      let next = path.join(testTrashDir, name)
      let index = 2
      while (fs.existsSync(next)) next = path.join(testTrashDir, `${name} ${index++}`)
      await fs.promises.rename(targetPath, next)
      return
    }
    await shell.trashItem(targetPath)
  })

  ipcMain.handle(CHANNELS.stat, async (_event, paths: string[]) => {
    const list = Array.isArray(paths) ? paths : []
    return Promise.all(
      list.map(async (target) => {
        try {
          const info = await fs.promises.stat(target)
          return { path: target, kind: info.isDirectory() ? 'dir' : 'file' }
        } catch {
          return { path: target, kind: 'missing' }
        }
      }),
    )
  })

  ipcMain.on(CHANNELS.menuSet, (_event, items: NativeMenuItem[]) => {
    console.log('[menu] ipc received=', Array.isArray(items) ? items.length : typeof items)
    if (Array.isArray(items)) applyMenu(items)
  })

  ipcMain.on(CHANNELS.pluginBus, (_event, envelope: Envelope) => {
    pluginHost?.handleFromRenderer(envelope)
  })

  ipcMain.on(CHANNELS.windowsUpdate, (_event, windows: WindowInfo[]) => {
    if (Array.isArray(windows)) pluginHost?.setWindows(windows)
  })

  ipcMain.on(CHANNELS.quit, () => app.quit())

  ipcMain.on(CHANNELS.flushDone, () => {
    // 保留旧通道的兼容；退出已改走 quit-request/quit-response。
  })

  ipcMain.on(CHANNELS.quitResponse, (_event, payload: { requestId?: string; ok?: boolean; reason?: string; tab?: string }) => {
    if (!quitting || !quitRequestId || payload?.requestId !== quitRequestId) return
    clearQuitTimer()
    if (payload.ok) {
      void shutdown()
      return
    }
    if (payload.reason === 'save-failed') {
      resetQuit()
      void showMessageBox(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
        type: 'error',
        title: '无法退出',
        message: `「${payload.tab ?? '窗口'}」保存失败`,
        detail: '应用没有退出。请处理该窗口后重试。',
        buttons: [locale === 'en' ? 'OK' : '好'],
      })
      return
    }
    resetQuit()
  })
}

app.whenReady().then(async () => {
  const systemLocale = (TEST && process.env.STORYMAKER_TEST_LOCALE) || app.getPreferredSystemLanguages()[0] || app.getLocale()
  locale = /^zh(?:[-_]|$)/i.test(systemLocale) ? 'zh-CN' : 'en'
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(localeFile(), 'utf8'))
    if (isLocale(saved)) locale = saved
  } catch {
    // 首次启动采用系统语言。
  }
  try {
    const theme: unknown = JSON.parse(fs.readFileSync(themeFile(), 'utf8'))
    if (isTheme(theme)) nativeTheme.themeSource = theme
  } catch {
    // 首次启动采用系统主题。
  }
  workspaceStore = new WorkspaceStore(app.getPath('userData'))
  pluginHost = new PluginHost({
    devPluginDirs: pluginDirs(),
    userDataDir: app.getPath('userData'),
    sendToRenderer: (envelope) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(CHANNELS.pluginBus, envelope)
    },
    log,
  })

  pluginHost.load()
  await pluginHost.activate()
  registerPluginProtocol()
  registerAssetProtocol()
  registerIpc()
  if (app.dock && !testBackground && !isPackaged) app.dock.setIcon(appIconPath())
  mainWindow = createMainWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createMainWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})

let finished = false
let quittingStarted = false
let quitRequestId: string | null = null
let quitTimer: ReturnType<typeof setTimeout> | null = null

const clearQuitTimer = (): void => {
  if (quitTimer) clearTimeout(quitTimer)
  quitTimer = null
}

const resetQuit = (): void => {
  clearQuitTimer()
  quitting = false
  quittingStarted = false
  quitRequestId = null
}

/** 退出前必须等插件把 watcher 关干净，FSEvents 在 Node 析构中回调会直接 abort。 */
const shutdown = async (): Promise<void> => {
  if (finished) return
  finished = true
  clearQuitTimer()
  quitRequestId = null
  try {
    await pluginHost?.dispose()
  } catch (error) {
    log('插件清理失败', error)
  }
  app.exit(0)
}

const promptUnresponsive = async (requestId: string): Promise<void> => {
  if (!quitting || quitRequestId !== requestId) return
  const result = await showMessageBox(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
    type: 'warning',
    title: '窗口未响应',
    message: '界面还没有回应退出请求',
    detail: '可以继续等待，或取消这次退出。应用不会自动结束进程。',
    buttons: ['继续等待', '取消退出'],
    cancelId: 1,
    defaultId: 0,
  })
  if (!quitting || quitRequestId !== requestId) return
  if (result.response === 1) resetQuit()
  else quitTimer = setTimeout(() => void promptUnresponsive(requestId), 5000)
}

app.on('before-quit', (event) => {
  event.preventDefault()
  if (quitting || quittingStarted) return
  quitting = true
  quittingStarted = true

  const win = mainWindow
  if (!win || win.isDestroyed()) {
    void shutdown()
    return
  }

  quitRequestId = randomUUID()
  win.webContents.send(CHANNELS.quitRequest, { requestId: quitRequestId })
  quitTimer = setTimeout(() => void promptUnresponsive(quitRequestId!), 5000)
})

process.on('uncaughtException', (error) => {
  log('未捕获异常：', error)
})

export { latestSnapshot }
