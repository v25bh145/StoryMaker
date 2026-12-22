import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { DialogConfirmOptions, Envelope, NativeMenuItem, WindowInfo, WorkspaceSnapshot } from '@storymaker/manifest'
import {
  CHANNELS,
  type BootstrapResult,
  type ExternalDropPayload,
  type HostApi,
  type MessageOptions,
  type QuitRequest,
  type QuitResponse,
  type SavedImage,
  type StatResult,
} from '../shared/protocol'

const subscribe = <T>(channel: string, listener: (payload: T) => void): (() => void) => {
  const wrapped = (_event: IpcRendererEvent, payload: T): void => listener(payload)
  ipcRenderer.on(channel, wrapped)
  return () => ipcRenderer.removeListener(channel, wrapped)
}

/**
 * 外部拖入（Finder → 窗口）。
 *
 * 路径只有 preload 里拿得到：Electron 32 起 File.path 没了，得走
 * `webUtils.getPathForFile`。文件对象也不可能穿过 contextBridge，所以事件在
 * preload 里接，只把路径与坐标递过去。
 */
let externalArmed = false
let externalDropListener: ((payload: ExternalDropPayload) => void) | null = null

window.addEventListener(
  'dragover',
  (event) => {
    if (!externalArmed) return
    // 不 preventDefault 就没有 drop：浏览器默认会拒绝接住这些文件。
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  },
  true,
)

window.addEventListener(
  'drop',
  (event) => {
    if (!externalArmed) return
    event.preventDefault()
    const files = Array.from(event.dataTransfer?.files ?? [])
    const paths: string[] = []
    for (const file of files) {
      try {
        const target = webUtils.getPathForFile(file)
        if (target) paths.push(target)
      } catch {
        // 拿不到就算了，界面会把空列表当成一次无效拖放。
      }
    }
    externalDropListener?.({
      paths,
      x: event.clientX,
      y: event.clientY,
      altKey: event.altKey === true,
    })
  },
  true,
)

const api: HostApi = {
  bootstrap: () => ipcRenderer.invoke(CHANNELS.bootstrap) as Promise<BootstrapResult>,
  setLocale: (locale) => ipcRenderer.invoke(CHANNELS.localeSet, locale),
  getFont: () => ipcRenderer.invoke(CHANNELS.fontGet),
  setFont: (font) => ipcRenderer.invoke(CHANNELS.fontSet, font),
  getTheme: () => ipcRenderer.invoke(CHANNELS.themeGet),
  setTheme: (theme) => ipcRenderer.invoke(CHANNELS.themeSet, theme),
  saveWorkspace: (snapshot: WorkspaceSnapshot) =>
    ipcRenderer.invoke(CHANNELS.workspaceSave, snapshot) as Promise<{ ok: boolean; error?: string }>,
  setMenu: (items: NativeMenuItem[]) => ipcRenderer.send(CHANNELS.menuSet, items),
  onMenuCommand: (listener) => subscribe<string>(CHANNELS.menuCommand, listener),
  onPluginBus: (listener) => subscribe<Envelope>(CHANNELS.pluginBus, listener),
  onPluginGone: (listener) => subscribe<Envelope>(CHANNELS.pluginBus, (envelope) => {
    if (envelope.topic === 'plugin.gone') listener(envelope.payload as string)
  }),
  sendPluginBus: (envelope: Envelope) => ipcRenderer.send(CHANNELS.pluginBus, envelope),
  confirm: (options: DialogConfirmOptions) => ipcRenderer.invoke(CHANNELS.dialogConfirm, options) as Promise<number>,
  message: (options: MessageOptions) => ipcRenderer.invoke(CHANNELS.dialogMessage, options) as Promise<void>,
  openFolder: (options) => ipcRenderer.invoke(CHANNELS.openFolder, options) as Promise<string[]>,
  openImage: (options) => ipcRenderer.invoke(CHANNELS.openImage, options) as Promise<string | null>,
  openFile: (options) => ipcRenderer.invoke(CHANNELS.openFile, options) as Promise<string[]>,
  saveFile: (options) => ipcRenderer.invoke(CHANNELS.saveFile, options) as Promise<string | null>,
  saveImage: (input) => ipcRenderer.invoke(CHANNELS.saveImage, input) as Promise<SavedImage | null>,
  reveal: (targetPath: string) => ipcRenderer.invoke(CHANNELS.reveal, targetPath) as Promise<void>,
  stat: (paths: string[]) => ipcRenderer.invoke(CHANNELS.stat, paths) as Promise<StatResult[]>,
  armExternalDrop: (armed: boolean) => {
    externalArmed = armed
  },
  onExternalDrop: (listener) => {
    externalDropListener = listener
    return () => {
      if (externalDropListener === listener) externalDropListener = null
    }
  },
  trash: (targetPath: string) => ipcRenderer.invoke(CHANNELS.fsTrash, targetPath) as Promise<void>,
  quit: () => ipcRenderer.send(CHANNELS.quit),
  onQuitRequest: (listener: (payload: QuitRequest) => void) => subscribe<QuitRequest>(CHANNELS.quitRequest, listener),
  quitResponse: (payload: QuitResponse) => ipcRenderer.send(CHANNELS.quitResponse, payload),
  onBeforeQuit: (listener) => subscribe<void>(CHANNELS.flush, listener),
  beforeQuitDone: () => ipcRenderer.send(CHANNELS.flushDone),
  updateWindows: (windows: WindowInfo[]) => ipcRenderer.send(CHANNELS.windowsUpdate, windows),
}

contextBridge.exposeInMainWorld('host', api)
