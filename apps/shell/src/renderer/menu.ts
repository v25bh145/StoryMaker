import { evaluateWhen } from '@storymaker/framework'
import type { AppLocale, NativeMenuItem, RegistrySnapshot } from '@storymaker/manifest'

export const windowKeys = { close: 'CmdOrCtrl+W', maximize: 'CmdOrCtrl+Alt+M' }

export function shortcutLabel(accelerator: string) {
  return accelerator.replace('CmdOrCtrl', navigator.platform.includes('Mac') ? '⌘' : 'Ctrl')
}

/**
 * 顶部菜单完全由注册表合成。shell 只补三类东西：
 * 系统角色（复制/粘贴/退出）、框架自带的窗口命令、没有出现在菜单里的快捷键。
 */

export interface NativeMenuContext {
  platform: string
  appName: string
  isPackaged: boolean
  locale?: AppLocale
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

const ENGLISH_MENU: Record<string, string> = {
  文件: 'File', 编辑: 'Edit', 视图: 'View', 窗口: 'Window', 帮助: 'Help',
  '关于 StoryMaker': 'About StoryMaker', '设置…': 'Settings…', 设置: 'Settings',
  隐藏: 'Hide', 隐藏其他: 'Hide Others', 显示全部: 'Show All', '退出 StoryMaker': 'Quit StoryMaker', 退出: 'Quit',
  撤销: 'Undo', 重做: 'Redo', 剪切: 'Cut', 复制: 'Copy', 粘贴: 'Paste', 全选: 'Select All', 保存: 'Save',
  关闭窗口: 'Close Window', 还原窗口: 'Restore Window', 最大化窗口: 'Maximize Window', 全屏: 'Full Screen',
  预设: 'Presets', 进入预设: 'Apply Preset', 用当前布局覆盖: 'Replace with Current Layout',
  '删除预设…': 'Delete Preset…', '保存为新预设…': 'Save as New Preset…',
  '插件…': 'Plugins…', 快捷键: 'Shortcuts', 开发者工具: 'Developer Tools', 重新加载: 'Reload',
  故事: 'Story', 故事图谱: 'Story Graph', 故事详情: 'Story Details', 新建故事库: 'New Story Library',
  '新建故事库…': 'New Story Library…', '故事设置…': 'Story Settings…', 打开故事: 'Open Story',
  打开故事图谱: 'Open Story Graph', 打开故事详情: 'Open Story Details', 创作助手: 'Writing Assistant',
  任务管理: 'Task Manager', 搜索任务: 'Search Tasks', 刷新: 'Refresh',
  教程: 'User Guide',
  文件夹: 'Folders', 添加文件夹: 'Add Folder', '添加文件夹…': 'Add Folder…',
  编辑器: 'Editor', 文本编辑器: 'Text Editor', '查找…': 'Find…', 查找: 'Find',
  新建文件: 'New File', 新建文件夹: 'New Folder', '重命名…': 'Rename…',
  移到废纸篓: 'Move to Trash', '在 Finder 中显示': 'Show in Finder', 复制路径: 'Copy Path', 显示隐藏文件: 'Show Hidden Files',
  关闭当前: 'Close Current Tab', 关闭右侧: 'Close Tabs to the Right', 关闭左侧: 'Close Tabs to the Left', 关闭其他: 'Close Other Tabs',
}

export function menuLabel(label: string, locale?: AppLocale): string {
  return locale === 'en' && Object.hasOwn(ENGLISH_MENU, label) ? ENGLISH_MENU[label]! : label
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
      builtin('app.about', '关于 StoryMaker'),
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
    builtin('app.undo', '撤销', 'CmdOrCtrl+Z'),
    builtin('app.redo', '重做', 'CmdOrCtrl+Shift+Z'),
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
    builtin('app.closeFocusedWindow', '关闭窗口', windowKeys.close, focused),
    builtin(
      'app.maximizeFocusedWindow',
      maximized ? '还原窗口' : '最大化窗口',
      windowKeys.maximize,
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

  const localize = (items: NativeMenuItem[]): NativeMenuItem[] => items.map((item) => ({
    ...item,
    ...(item.label && !item.id?.startsWith('window.focus-tab:') &&
      !item.submenu?.some((child) => child.id?.startsWith('preset.apply:')) ? { label: menuLabel(item.label, context.locale) } : {}),
    ...(item.submenu ? { submenu: localize(item.submenu) } : {}),
  }))
  return context.locale === 'en' ? localize(output) : output
}
