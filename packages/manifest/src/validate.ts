import type {
  CommandManifest,
  KeybindingManifest,
  MenuContextContribution,
  MenuTopContribution,
  PluginManifest,
  Size,
  WindowTypeManifest,
} from './types'
import { parseVersion } from './semver'

export interface ManifestValidationResult {
  ok: boolean
  errors: string[]
  manifest?: PluginManifest
}

export const BUILTIN_COMMAND_IDS = [
  'app.quit',
  'app.closeFocusedWindow',
  'app.maximizeFocusedWindow',
  'app.plugins',
  'app.about',
] as const

const PLUGIN_ID_RE = /^[a-z0-9-]{2,32}$/
const WINDOW_TYPE_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/
const COMMAND_ID_RE = /^[A-Za-z0-9_.-]{1,96}$/
const MENU_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/
const SCOPE_RE = /^[A-Za-z0-9_.-]{1,96}$/

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isSafeRelativePath = (p: string): boolean => {
  if (!p || p.length > 256) return false
  if (p.startsWith('/') || p.startsWith('\\')) return false
  if (/^[A-Za-z]:/.test(p)) return false
  if (p.includes('..')) return false
  if (p.includes('\\')) return false
  if (p.includes('\0')) return false
  return true
}

const isPositive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0

function readSize(raw: unknown, field: string, errors: string[]): Size | undefined {
  if (!isObject(raw)) {
    errors.push(`${field} 必须是 { width, height }`)
    return undefined
  }
  if (!isPositive(raw.width) || !isPositive(raw.height)) {
    errors.push(`${field}.width / ${field}.height 必须是正数`)
    return undefined
  }
  if (raw.width > 10000 || raw.height > 10000) {
    errors.push(`${field} 超出合理范围`)
    return undefined
  }
  return { width: Math.round(raw.width), height: Math.round(raw.height) }
}

function readWindowType(raw: unknown, index: number, errors: string[]): WindowTypeManifest | undefined {
  if (!isObject(raw)) {
    errors.push(`windowTypes[${index}] 必须是对象`)
    return undefined
  }
  if (typeof raw.id !== 'string' || !WINDOW_TYPE_ID_RE.test(raw.id)) {
    errors.push(`windowTypes[${index}].id 不合法`)
    return undefined
  }
  if (typeof raw.title !== 'string' || !raw.title.trim()) {
    errors.push(`windowTypes[${index}].title 必须非空`)
    return undefined
  }
  if (typeof raw.entry !== 'string' || !isSafeRelativePath(raw.entry)) {
    errors.push(`windowTypes[${index}].entry 必须是插件内的相对路径`)
    return undefined
  }
  const defaultSize = readSize(raw.defaultSize, `windowTypes[${index}].defaultSize`, errors)
  const minSize = raw.minSize === undefined ? undefined : readSize(raw.minSize, `windowTypes[${index}].minSize`, errors)
  if (!defaultSize) return undefined
  if (minSize && (minSize.width > defaultSize.width || minSize.height > defaultSize.height)) {
    errors.push(`windowTypes[${index}].minSize 不能大于 defaultSize`)
    return undefined
  }
  // 声明「建窗参数里哪些键是文件路径」：shell 建窗时按它把参数解析成标签携带的文件。
  let files: string[] | undefined
  if (raw.files !== undefined) {
    if (Array.isArray(raw.files) && raw.files.every((key) => typeof key === 'string' && key.length > 0)) {
      files = raw.files as string[]
    } else {
      errors.push(`windowTypes[${index}].files 必须是字符串数组`)
      return undefined
    }
  }
  return {
    id: raw.id,
    title: raw.title,
    entry: raw.entry,
    singleton: raw.singleton === true,
    launchable: raw.launchable === true,
    ...(raw.settingsPage === true ? {
      settingsPage: true,
      singleton: true,
      ...(raw.settingsSection === 'appearance' || raw.settingsSection === 'system' ? { settingsSection: raw.settingsSection } : {}),
      ...(typeof raw.settingsOrder === 'number' && Number.isFinite(raw.settingsOrder) ? { settingsOrder: raw.settingsOrder } : {}),
    } : {}),
    ...(raw.standalone === true ? { standalone: true } : {}),
    resizable: raw.resizable !== false,
    defaultSize,
    minSize,
    ...(files ? { files } : {}),
  }
}

function readCommand(raw: unknown, index: number, errors: string[]): CommandManifest | undefined {
  if (!isObject(raw)) {
    errors.push(`commands[${index}] 必须是对象`)
    return undefined
  }
  if (typeof raw.id !== 'string' || !COMMAND_ID_RE.test(raw.id)) {
    errors.push(`commands[${index}].id 不合法`)
    return undefined
  }
  if (typeof raw.title !== 'string' || !raw.title.trim()) {
    errors.push(`commands[${index}].title 必须非空`)
    return undefined
  }
  const target = raw.target ?? 'plugin'
  if (target !== 'main' && target !== 'plugin' && target !== 'focused-ui') {
    errors.push(`commands[${index}].target 只能是 main / plugin / focused-ui`)
    return undefined
  }
  if (raw.when !== undefined && typeof raw.when !== 'string') {
    errors.push(`commands[${index}].when 必须是字符串`)
    return undefined
  }
  return { id: raw.id, title: raw.title, target, ...(raw.when ? { when: raw.when } : {}) }
}

function readTopMenu(raw: unknown, index: number, errors: string[]): MenuTopContribution | undefined {
  if (!isObject(raw)) {
    errors.push(`menus.top[${index}] 必须是对象`)
    return undefined
  }
  if (typeof raw.menu !== 'string' || !MENU_NAME_RE.test(raw.menu)) {
    errors.push(`menus.top[${index}].menu 不合法`)
    return undefined
  }
  if (typeof raw.command !== 'string' || !COMMAND_ID_RE.test(raw.command)) {
    errors.push(`menus.top[${index}].command 不合法`)
    return undefined
  }
  if (raw.group !== undefined && typeof raw.group !== 'string') {
    errors.push(`menus.top[${index}].group 必须是字符串`)
    return undefined
  }
  if (raw.order !== undefined && !Number.isFinite(raw.order)) {
    errors.push(`menus.top[${index}].order 必须是数字`)
    return undefined
  }
  if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label.trim() === '')) {
    errors.push(`menus.top[${index}].label 必须是非空字符串`)
    return undefined
  }
  return {
    menu: raw.menu,
    command: raw.command,
    ...(typeof raw.group === 'string' ? { group: raw.group } : {}),
    ...(typeof raw.order === 'number' ? { order: raw.order } : {}),
    ...(typeof raw.when === 'string' ? { when: raw.when } : {}),
    ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
  }
}

function readContextMenu(raw: unknown, index: number, errors: string[]): MenuContextContribution | undefined {
  if (!isObject(raw)) {
    errors.push(`menus.context[${index}] 必须是对象`)
    return undefined
  }
  if (typeof raw.scope !== 'string' || !SCOPE_RE.test(raw.scope)) {
    errors.push(`menus.context[${index}].scope 不合法`)
    return undefined
  }
  if (typeof raw.command !== 'string' || !COMMAND_ID_RE.test(raw.command)) {
    errors.push(`menus.context[${index}].command 不合法`)
    return undefined
  }
  return {
    scope: raw.scope,
    command: raw.command,
    ...(typeof raw.group === 'string' ? { group: raw.group } : {}),
    ...(typeof raw.order === 'number' ? { order: raw.order } : {}),
    ...(typeof raw.when === 'string' ? { when: raw.when } : {}),
    ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
  }
}

function readKeybinding(raw: unknown, index: number, errors: string[]): KeybindingManifest | undefined {
  if (!isObject(raw)) {
    errors.push(`keybindings[${index}] 必须是对象`)
    return undefined
  }
  if (typeof raw.command !== 'string' || !COMMAND_ID_RE.test(raw.command)) {
    errors.push(`keybindings[${index}].command 不合法`)
    return undefined
  }
  if (typeof raw.accelerator !== 'string' || !raw.accelerator.trim()) {
    errors.push(`keybindings[${index}].accelerator 必须非空`)
    return undefined
  }
  return {
    command: raw.command,
    accelerator: raw.accelerator,
    ...(typeof raw.when === 'string' ? { when: raw.when } : {}),
  }
}

/** 校验一份 manifest。只接受声明式数据，不做任何求值或副作用。 */
export function validateManifest(raw: unknown): ManifestValidationResult {
  const errors: string[] = []
  if (!isObject(raw)) return { ok: false, errors: ['manifest 必须是 JSON 对象'] }

  if (typeof raw.id !== 'string' || !PLUGIN_ID_RE.test(raw.id)) {
    errors.push('id 必须匹配 [a-z0-9-]{2,32}')
  }
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 64) {
    errors.push('name 必须是非空字符串（≤64 字符）')
  }
  if (typeof raw.version !== 'string' || !parseVersion(raw.version)) {
    errors.push('version 必须是 semver')
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    errors.push('description 必须是字符串')
  }
  if (raw.engines !== undefined) {
    if (!isObject(raw.engines)) errors.push('engines 必须是对象')
    else if (raw.engines.framework !== undefined && typeof raw.engines.framework !== 'string') {
      errors.push('engines.framework 必须是字符串')
    }
  }
  if (raw.main !== undefined && (typeof raw.main !== 'string' || !isSafeRelativePath(raw.main))) {
    errors.push('main 必须是插件内的相对路径')
  }
  if (raw.icon !== undefined && (typeof raw.icon !== 'string' || !isSafeRelativePath(raw.icon))) {
    errors.push('icon 必须是插件内的相对路径')
  }

  const windowTypes: WindowTypeManifest[] = []
  if (raw.windowTypes !== undefined) {
    if (!Array.isArray(raw.windowTypes)) errors.push('windowTypes 必须是数组')
    else {
      const seen = new Set<string>()
      raw.windowTypes.forEach((item, i) => {
        const wt = readWindowType(item, i, errors)
        if (!wt) return
        if (seen.has(wt.id)) errors.push(`windowTypes 重复的 id: ${wt.id}`)
        seen.add(wt.id)
        windowTypes.push(wt)
      })
    }
  }

  const commands: CommandManifest[] = []
  if (raw.commands !== undefined) {
    if (!Array.isArray(raw.commands)) errors.push('commands 必须是数组')
    else {
      const seen = new Set<string>()
      raw.commands.forEach((item, i) => {
        const cmd = readCommand(item, i, errors)
        if (!cmd) return
        if (seen.has(cmd.id)) errors.push(`commands 重复的 id: ${cmd.id}`)
        seen.add(cmd.id)
        commands.push(cmd)
      })
    }
  }

  const manifest: PluginManifest = {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    version: String(raw.version ?? ''),
    windowTypes,
    commands,
    menus: { top: [], context: [] },
    keybindings: [],
  }
  if (typeof raw.description === 'string') manifest.description = raw.description
  if (isObject(raw.engines) && typeof raw.engines.framework === 'string') {
    manifest.engines = { framework: raw.engines.framework }
  }
  if (typeof raw.main === 'string') manifest.main = raw.main
  if (typeof raw.icon === 'string') manifest.icon = raw.icon

  if (raw.menus !== undefined) {
    if (!isObject(raw.menus)) errors.push('menus 必须是对象')
    else {
      const topRaw = raw.menus.top
      if (topRaw !== undefined) {
        if (!Array.isArray(topRaw)) errors.push('menus.top 必须是数组')
        else {
          topRaw.forEach((item, i) => {
            const entry = readTopMenu(item, i, errors)
            if (entry) manifest.menus!.top!.push(entry)
          })
        }
      }
      const ctxRaw = raw.menus.context
      if (ctxRaw !== undefined) {
        if (!Array.isArray(ctxRaw)) errors.push('menus.context 必须是数组')
        else {
          ctxRaw.forEach((item, i) => {
            const entry = readContextMenu(item, i, errors)
            if (entry) manifest.menus!.context!.push(entry)
          })
        }
      }
    }
  }

  if (raw.keybindings !== undefined) {
    if (!Array.isArray(raw.keybindings)) errors.push('keybindings 必须是数组')
    else {
      const seen = new Set<string>()
      raw.keybindings.forEach((item, i) => {
        const kb = readKeybinding(item, i, errors)
        if (!kb) return
        const key = kb.accelerator.toLowerCase().replace(/\s+/g, '')
        if (seen.has(key)) errors.push(`keybindings 重复的快捷键: ${kb.accelerator}`)
        seen.add(key)
        manifest.keybindings!.push(kb)
      })
    }
  }

  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities) || raw.capabilities.some((c) => typeof c !== 'string')) {
      errors.push('capabilities 必须是字符串数组')
    } else {
      manifest.capabilities = raw.capabilities as string[]
    }
  }

  const ownCommands = new Set(commands.map((c) => c.id))
  const knownCommands = new Set<string>([...ownCommands, ...BUILTIN_COMMAND_IDS])
  for (const m of manifest.menus?.top ?? []) {
    if (!ownCommands.has(m.command) && !(BUILTIN_COMMAND_IDS as readonly string[]).includes(m.command)) {
      errors.push(`menus.top 引用了未声明的命令: ${m.command}`)
    }
  }
  for (const m of manifest.menus?.context ?? []) {
    if (!knownCommands.has(m.command)) errors.push(`menus.context 引用了未声明的命令: ${m.command}`)
  }
  for (const kb of manifest.keybindings ?? []) {
    if (!knownCommands.has(kb.command)) errors.push(`keybindings 引用了未声明的命令: ${kb.command}`)
  }

  return errors.length ? { ok: false, errors } : { ok: true, errors: [], manifest }
}
