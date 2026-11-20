import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { DialogConfirmOptions, Envelope, NativeMenuItem, WindowInfo, WorkspaceSnapshot } from '@storymaker/manifest'
import { CHANNELS, type BootstrapResult, type HostApi, type MessageOptions, type SavedImage } from '../shared/protocol'

const subscribe = <T>(channel: string, listener: (payload: T) => void): (() => void) => {
  const wrapped = (_event: IpcRendererEvent, payload: T): void => listener(payload)
  ipcRenderer.on(channel, wrapped)
  return () => ipcRenderer.removeListener(channel, wrapped)
}

const api: HostApi = {
  bootstrap: () => ipcRenderer.invoke(CHANNELS.bootstrap) as Promise<BootstrapResult>,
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
  saveImage: (input) => ipcRenderer.invoke(CHANNELS.saveImage, input) as Promise<SavedImage | null>,
  reveal: (targetPath: string) => ipcRenderer.invoke(CHANNELS.reveal, targetPath) as Promise<void>,
  trash: (targetPath: string) => ipcRenderer.invoke(CHANNELS.fsTrash, targetPath) as Promise<void>,
  quit: () => ipcRenderer.send(CHANNELS.quit),
  onBeforeQuit: (listener) => subscribe<void>(CHANNELS.flush, listener),
  beforeQuitDone: () => ipcRenderer.send(CHANNELS.flushDone),
  updateWindows: (windows: WindowInfo[]) => ipcRenderer.send(CHANNELS.windowsUpdate, windows),
}

contextBridge.exposeInMainWorld('host', api)
