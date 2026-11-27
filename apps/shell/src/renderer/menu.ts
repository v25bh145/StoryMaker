import { evaluateWhen } from '@storymaker/framework'
import type { NativeMenuItem, RegistrySnapshot } from '@storymaker/manifest'

/**
 * 顶部菜单完全由注册表合成。shell 只补三类东西：
 * 系统角色（复制/粘贴/退出）、框架自带的窗口命令、没有出现在菜单里的快捷键。
 */

export interface NativeMenuContext {
  platform: string
  appName: string
  isPackaged: boolean
}

export interface WindowMenuEntry {
  typeId: string
  label: string
}

/** 「窗口 → 新建窗口」的两组候选：开着的单例（打勾、点了提到前面）与能无参新开的类型。 */
export interface WindowMenuActions {
  /** 已经打开的全局单例窗口的类型 id。 */
  open: string[]
  /** 已经打开的实例化窗口，一个标签一条。 */
  instances: { tabId: string; title: string }[]
}

export interface WindowPresetEntry {
  id: string
  label: string
}

interface Contribution {
  command: string
  label: string
  group: string
  order: number
  accelerator?: string
  enabled: boolean
}

const KNOWN_MENUS = ['app', 'file', 'edit', 'view', 'window', 'help']
const LABELS: Record<string, string> = {
  app: 'StoryMaker',
  file: '文件',
  edit: '编辑',
  view: '视图',
  window: '窗口',
  help: '帮助',
}

export function buildNativeMenu(
  registry: RegistrySnapshot,
  facts: Record<string, unknown>,
  context: NativeMenuContext,
  windows: WindowMenuActions = { open: [], instances: [] },
  presets: WindowPresetEntry[] = [],
): NativeMenuItem[] {
  const isMac = context.platform === 'darwin'
  const commands = new Map(registry.commands.map((command) => [command.id, command]))

  const shortcuts = new Map<string, string>()
  for (const binding of registry.keybindings) {
    if (shortcuts.has(binding.command)) continue
    if (!evaluateWhen(binding.when, facts)) continue
    shortcuts.set(binding.command, binding.accelerator)
  }

  const usedCommands = new Set<string>()
  const usedAccelerators = new Set<string>()

  const take = (commandId: string, accelerator?: string): string | undefined => {
    if (usedCommands.has(commandId)) return undefined
    usedCommands.add(commandId)
    if (!accelerator || usedAccelerators.has(accelerator)) return undefined
    usedAccelerators.add(accelerator)
    return accelerator
  }

  const contributions = (menu: string): Contribution[] => {
    const raw = registry.topMenus
      .filter((item) => item.menu === menu)
      .filter((item) => evaluateWhen(item.when, facts))
      .sort(
        (a, b) =>
          (a.group ?? '').localeCompare(b.group ?? '') || (a.order ?? 0) - (b.order ?? 0),
      )
    const result: Contribution[] = []
    for (const item of raw) {
      const command = commands.get(item.command)
      if (!command) continue
      if (usedCommands.has(command.id)) continue
      const accelerator = take(command.id, shortcuts.get(command.id))
      result.push({
        command: command.id,
        label: command.title,
        group: item.group ?? '',
        order: item.order ?? 0,
        accelerator,
        enabled: evaluateWhen(command.when, facts),
      })
    }
    return result.sort(
      (a, b) => a.group.localeCompare(b.group) || a.order - b.order,
    )
  }

  const toItems = (entries: Contribution[]): NativeMenuItem[] => {
    const items: NativeMenuItem[] = []
    let group: string | null = null
    for (const entry of entries) {
      if (group !== null && entry.group !== group) items.push({ type: 'separator' })
      group = entry.group
      items.push({
        id: entry.command,
        label: entry.label,
        accelerator: entry.accelerator,
        enabled: entry.enabled,
      })
    }
    return items
  }

  const builtin = (
    id: string,
    label: string,
    accelerator?: string,
    enabled = true,
  ): NativeMenuItem => ({
    id,
    label,
    accelerator: take(id, accelerator),
    enabled,
  })

  const output: NativeMenuItem[] = []
  const add = (label: string, submenu: NativeMenuItem[]): void => {
    if (submenu.length > 0) output.push({ label, submenu })
  }

  const focused = Boolean(facts['focus.type'])
  const maximized = facts['window.maximized'] === true

  if (isMac) {
    const items = toItems(contributions('app'))
    const appMenu: NativeMenuItem[] = [
      { role: 'about', label: `关于 ${context.appName}` },
      { type: 'separator' },
      builtin('app.settings', '设置…', 'CmdOrCtrl+,'),
      ...items,
    ]
    if (items.length > 0) appMenu.push({ type: 'separator' })
    appMenu.push(
      { role: 'hide', label: '隐藏' },
      { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '显示全部' },
      { type: 'separator' },
      { role: 'quit', label: `退出 ${context.appName}`, accelerator: 'CmdOrCtrl+Q' },
    )
    add(context.appName, appMenu)
  }

  const fileItems = toItems(contributions('file'))
  if (!isMac) {
    if (fileItems.length > 0) fileItems.push({ type: 'separator' })
    fileItems.push(builtin('app.settings', '设置…', 'CmdOrCtrl+,'), builtin('app.quit', '退出', 'CmdOrCtrl+Q'))
  }
  add('文件', fileItems)

  add('编辑', [
    // 不用 role: 'undo'：原生编辑命令只作用于主文档，进不到插件 iframe。
    builtin('app.undo', '撤销', 'CmdOrCtrl+Z', focused),
    builtin('app.redo', '重做', 'CmdOrCtrl+Shift+Z', focused),
    { type: 'separator' },
    { role: 'cut', label: '剪切' },
    { role: 'copy', label: '复制' },
    { role: 'paste', label: '粘贴' },
    { type: 'separator' },
    { role: 'selectAll', label: '全选' },
    { type: 'separator' },
    builtin('app.saveActiveTab', '保存', 'CmdOrCtrl+S', focused),
  ])

  const windowItems = toItems(contributions('window'))
  const pluginWindowItems = windowItems.filter(
    (item) =>
      item.id !== 'app.closeFocusedWindow' &&
      item.id !== 'app.maximizeFocusedWindow' &&
      item.id !== 'app.openFolderWindow' &&
      item.id !== 'app.plugins',
  )

  // 窗口菜单的窗口清单分两段：先按类型（a），再用一条分隔线隔开已打开的实例（b）。
  // 只在启动区列出可以无参数打开的窗口。
  const typeItems: NativeMenuItem[] = []
  for (const type of [...registry.windowTypes].sort((a, b) =>
    a.title.localeCompare(b.title, 'zh-Hans-CN'),
  )) {
    if (!type.launchable) continue
    if (type.singleton) {
      typeItems.push({
        id: `window.show:${type.id}`,
        label: type.title,
        type: 'checkbox',
        checked: windows.open.includes(type.id),
      })
    } else {
      typeItems.push({
        id: `window.new:${type.id}`,
        label: type.title,
      })
    }
  }
  const instanceItems: NativeMenuItem[] = windows.instances.map((instance) => ({
    id: `window.focus-tab:${instance.tabId}`,
    label: instance.title,
    type: 'checkbox',
    checked: true,
  }))

  // 预设：每份预设直接在「预设」下面占一条，二级菜单里进入 / 覆盖 / 删除；
  // 末尾固定一条「保存为新预设…」。进入、覆盖、删除都会在 shell 里各弹一次确认。
  const presetItems: NativeMenuItem[] = presets.map((preset) => ({
    label: preset.label,
    submenu: [
      { id: `preset.apply:${preset.id}`, label: '进入预设' },
      { id: `preset.overwrite:${preset.id}`, label: '用当前布局覆盖' },
      { type: 'separator' },
      { id: `preset.delete:${preset.id}`, label: '删除预设…' },
    ],
  }))
  if (presets.length > 0) presetItems.push({ type: 'separator' })
  presetItems.push({ id: 'preset.save', label: '保存为新预设…' })

  const windowMenu: NativeMenuItem[] = []
  if (typeItems.length > 0) windowMenu.push(...typeItems)
  if (typeItems.length > 0 && instanceItems.length > 0) windowMenu.push({ type: 'separator' })
  if (instanceItems.length > 0) windowMenu.push(...instanceItems)
  if (typeItems.length > 0 || instanceItems.length > 0) windowMenu.push({ type: 'separator' })
  windowMenu.push(
    builtin('app.closeFocusedWindow', '关闭窗口', 'CmdOrCtrl+W', focused),
    builtin(
      'app.maximizeFocusedWindow',
      maximized ? '还原窗口' : '最大化窗口',
      'CmdOrCtrl+Alt+M',
      focused,
    ),
  )
  if (pluginWindowItems.length > 0) {
    windowMenu.push({ type: 'separator' }, ...pluginWindowItems)
  }
  windowMenu.push({ type: 'separator' }, { label: '预设', submenu: presetItems })
  if (isMac) {
    windowMenu.push({ type: 'separator' }, builtin('app.plugins', '插件…'))
  }
  windowMenu.push({ type: 'separator' }, { role: 'togglefullscreen', label: '全屏' })
  add('窗口', windowMenu)

  const customMenus = [...new Set(registry.topMenus.map((item) => item.menu))]
    .filter((menu) => !KNOWN_MENUS.includes(menu))
    .sort()
  for (const menu of customMenus) {
    // 插件可以给自定义顶层菜单起显示名；同一 menu 取第一条带 label 的贡献。
    const customLabel = registry.topMenus.find((item) => item.menu === menu && item.label)?.label
    add(customLabel ?? LABELS[menu] ?? menu, toItems(contributions(menu)))
  }

  const leftoverShortcuts = [...shortcuts.entries()].filter(
    ([commandId]) => !usedCommands.has(commandId) && commands.has(commandId),
  )
  if (leftoverShortcuts.length > 0) {
    add(
      '快捷键',
      leftoverShortcuts.map(([commandId, accelerator]) => ({
        id: commandId,
        label: commands.get(commandId)?.title ?? commandId,
        accelerator: usedAccelerators.has(accelerator) ? undefined : accelerator,
        enabled: evaluateWhen(commands.get(commandId)?.when, facts),
      })),
    )
  }

  const helpItems = toItems(contributions('help'))
  // 没有「视图」页了：开发期的两个动作挂在帮助里，打包后不出现。
  if (!context.isPackaged) {
    if (helpItems.length > 0) helpItems.push({ type: 'separator' })
    helpItems.push(
      builtin('app.devTools', '开发者工具', isMac ? 'CmdOrCtrl+Alt+I' : 'CmdOrCtrl+Shift+I'),
      { role: 'reload', label: '重新加载' },
    )
  }
  if (!isMac) {
    if (helpItems.length > 0) helpItems.push({ type: 'separator' })
    helpItems.push(builtin('app.plugins', '插件…'), builtin('app.about', '关于 StoryMaker'))
  }
  add('帮助', helpItems)

  return output
}
