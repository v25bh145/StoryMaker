import {
  BUILTIN_COMMAND_IDS,
  FRAMEWORK_VERSION,
  satisfies,
  type PluginManifest,
  type PluginStatus,
  type RegistryCommand,
  type RegistryContextMenu,
  type RegistryKeybinding,
  type RegistrySnapshot,
  type RegistryTopMenu,
  type RegistryWindowType,
} from '@storymaker/manifest'
import { checkWhen } from './when'

export interface RegistryEntry {
  id: string
  dir: string
  manifest?: PluginManifest
  /** manifest 校验失败时的原因。 */
  error?: string
}

export interface RegistryBuildOptions {
  frameworkVersion?: string
}

export interface RegistryBuildResult {
  registry: RegistrySnapshot
  plugins: PluginStatus[]
  warnings: string[]
}

interface WorkingPlugin {
  entry: RegistryEntry
  status: PluginStatus
  manifest?: PluginManifest
}

const normalizeAccelerator = (accelerator: string): string =>
  accelerator.toLowerCase().replace(/\s+/g, '').split('+').sort().join('+')

/**
 * 把若干份 manifest 合成只读注册表。
 *
 * 冲突策略（SPEC §5.3）：窗口类型或命令与已激活插件冲突时，后注册的插件整体禁用；
 * 快捷键冲突只丢弃后注册的那一条。
 */
export function buildRegistry(
  entries: RegistryEntry[],
  options: RegistryBuildOptions = {},
): RegistryBuildResult {
  const frameworkVersion = options.frameworkVersion ?? FRAMEWORK_VERSION
  const warnings: string[] = []
  const working: WorkingPlugin[] = []
  const seenIds = new Set<string>()

  for (const entry of entries) {
    const base: PluginStatus = {
      id: entry.id,
      name: entry.manifest?.name ?? entry.id,
      version: entry.manifest?.version ?? '0.0.0',
      dir: entry.dir,
      state: 'active',
      enabled: true,
      hasMain: Boolean(entry.manifest?.main),
      capabilities: entry.manifest?.capabilities ?? [],
    }

    if (entry.error) {
      working.push({ entry, status: { ...base, state: 'error', enabled: false, error: entry.error } })
      continue
    }
    if (!entry.manifest) {
      working.push({ entry, status: { ...base, state: 'error', enabled: false, error: 'manifest 缺失' } })
      continue
    }
    if (seenIds.has(entry.id)) {
      working.push({
        entry,
        manifest: entry.manifest,
        status: { ...base, state: 'conflict', enabled: false, error: `插件 id 重复：${entry.id}` },
      })
      warnings.push(`插件 ${entry.id} 的 id 重复，已禁用。`)
      continue
    }
    seenIds.add(entry.id)

    const range = entry.manifest.engines?.framework
    if (range && !satisfies(frameworkVersion, range)) {
      working.push({
        entry,
        manifest: entry.manifest,
        status: {
          ...base,
          state: 'incompatible',
          enabled: false,
          error: `需要框架 ${range}，当前 ${frameworkVersion}`,
        },
      })
      warnings.push(`插件 ${entry.id} 需要框架 ${range}，当前 ${frameworkVersion}，已跳过。`)
      continue
    }

    working.push({ entry, manifest: entry.manifest, status: base })
  }

  const active = working.filter((plugin) => plugin.status.state === 'active' && plugin.manifest)
  const windowTypeOwner = new Map<string, string>()
  const commandOwner = new Map<string, string>()
  for (const builtin of BUILTIN_COMMAND_IDS) commandOwner.set(builtin, 'framework')

  for (const plugin of active) {
    const manifest = plugin.manifest!
    let conflict: string | null = null
    for (const windowType of manifest.windowTypes ?? []) {
      const owner = windowTypeOwner.get(windowType.id)
      if (owner) {
        conflict = `窗口类型 ${windowType.id} 已被 ${owner} 注册`
        break
      }
    }
    if (!conflict) {
      for (const command of manifest.commands ?? []) {
        const owner = commandOwner.get(command.id)
        if (owner) {
          conflict = `命令 ${command.id} 已被 ${owner} 注册`
          break
        }
      }
    }
    if (conflict) {
      plugin.status = {
        ...plugin.status,
        state: 'conflict',
        enabled: false,
        error: conflict,
      }
      warnings.push(`插件 ${plugin.entry.id} 冲突：${conflict}，已整体禁用。`)
      continue
    }
    for (const windowType of manifest.windowTypes ?? []) {
      windowTypeOwner.set(windowType.id, plugin.entry.id)
    }
    for (const command of manifest.commands ?? []) {
      commandOwner.set(command.id, plugin.entry.id)
    }
  }

  const activeAfterConflicts = working.filter(
    (plugin) => plugin.status.state === 'active' && plugin.manifest,
  )

  const windowTypes: RegistryWindowType[] = []
  const commands: RegistryCommand[] = []
  const topMenus: RegistryTopMenu[] = []
  const contextMenus: RegistryContextMenu[] = []
  const keybindings: RegistryKeybinding[] = []
  const usedAccelerators = new Map<string, string>()

  const knownCommands = new Set<string>(BUILTIN_COMMAND_IDS)
  for (const plugin of activeAfterConflicts) {
    for (const command of plugin.manifest!.commands ?? []) knownCommands.add(command.id)
  }

  for (const plugin of activeAfterConflicts) {
    const manifest = plugin.manifest!
    const pluginId = plugin.entry.id

    for (const windowType of manifest.windowTypes ?? []) {
      windowTypes.push({ ...windowType, pluginId })
    }
    for (const command of manifest.commands ?? []) {
      if (command.when) {
        const check = checkWhen(command.when)
        if (!check.ok) {
          warnings.push(`插件 ${pluginId} 的命令 ${command.id} when 语法错误：${check.error}`)
          continue
        }
      }
      commands.push({ ...command, pluginId })
    }

    for (const entry of manifest.menus?.top ?? []) {
      if (!knownCommands.has(entry.command)) {
        warnings.push(`插件 ${pluginId} 的顶部菜单引用了未知命令 ${entry.command}，已忽略。`)
        continue
      }
      if (entry.when && !checkWhen(entry.when).ok) {
        warnings.push(`插件 ${pluginId} 的顶部菜单 when 语法错误，已忽略。`)
        continue
      }
      topMenus.push({ ...entry, pluginId })
    }

    for (const entry of manifest.menus?.context ?? []) {
      if (!knownCommands.has(entry.command)) {
        warnings.push(`插件 ${pluginId} 的右键菜单引用了未知命令 ${entry.command}，已忽略。`)
        continue
      }
      if (entry.when && !checkWhen(entry.when).ok) {
        warnings.push(`插件 ${pluginId} 的右键菜单 when 语法错误，已忽略。`)
        continue
      }
      contextMenus.push({ ...entry, pluginId })
    }

    for (const binding of manifest.keybindings ?? []) {
      if (!knownCommands.has(binding.command)) {
        warnings.push(`插件 ${pluginId} 的快捷键引用了未知命令 ${binding.command}，已忽略。`)
        continue
      }
      if (binding.when && !checkWhen(binding.when).ok) {
        warnings.push(`插件 ${pluginId} 的快捷键 when 语法错误，已忽略。`)
        continue
      }
      const key = normalizeAccelerator(binding.accelerator)
      const owner = usedAccelerators.get(key)
      if (owner) {
        warnings.push(`快捷键 ${binding.accelerator} 已被 ${owner} 使用，${pluginId} 的绑定已忽略。`)
        continue
      }
      usedAccelerators.set(key, pluginId)
      keybindings.push({ ...binding, pluginId })
    }
  }

  const plugins = working.map((plugin) => plugin.status)
  return {
    registry: {
      frameworkVersion,
      windowTypes,
      commands,
      topMenus,
      contextMenus,
      keybindings,
      plugins,
    },
    plugins,
    warnings,
  }
}
