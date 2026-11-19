import { describe, expect, it } from 'vitest'
import { buildRegistry, type RegistryEntry } from '@storymaker/framework'
import type { PluginManifest } from '@storymaker/manifest'

const manifest = (id: string, extra: Partial<PluginManifest> = {}): PluginManifest => ({
  id,
  name: id,
  version: '1.0.0',
  ...extra,
})

const entry = (id: string, extra: Partial<PluginManifest> = {}): RegistryEntry => ({
  id,
  dir: `/plugins/${id}`,
  manifest: manifest(id, extra),
})

describe('注册表构建', () => {
  it('合并多个插件的窗口类型、命令、菜单与快捷键', () => {
    const result = buildRegistry([
      entry('folder', {
        windowTypes: [
          {
            id: 'folder',
            title: '文件夹',
            entry: 'dist/index.html',
            defaultSize: { width: 320, height: 500 },
          },
        ],
        commands: [{ id: 'folder.addRoot', title: '添加文件夹' }],
        menus: { top: [{ menu: 'File', command: 'folder.addRoot', group: 'folder' }] },
        keybindings: [{ command: 'folder.addRoot', accelerator: 'CmdOrCtrl+O' }],
      }),
      entry('editor', {
        windowTypes: [
          {
            id: 'editor',
            title: '编辑器',
            entry: 'dist/index.html',
            defaultSize: { width: 640, height: 480 },
          },
        ],
        commands: [{ id: 'editor.save', title: '保存' }],
      }),
    ])

    expect(result.registry.windowTypes.map((type) => type.id)).toEqual(['folder', 'editor'])
    expect(result.registry.commands.map((command) => command.id)).toEqual([
      'folder.addRoot',
      'editor.save',
    ])
    expect(result.registry.topMenus).toHaveLength(1)
    expect(result.registry.keybindings).toHaveLength(1)
    expect(result.plugins.map((plugin) => plugin.state)).toEqual(['active', 'active'])
    expect(result.warnings).toEqual([])
  })

  it('框架版本不满足时标记 incompatible 并排除贡献', () => {
    const result = buildRegistry([
      entry('old', {
        engines: { framework: '^9.0.0' },
        windowTypes: [
          {
            id: 'old',
            title: 'Old',
            entry: 'dist/index.html',
            defaultSize: { width: 300, height: 200 },
          },
        ],
      }),
    ])
    expect(result.plugins[0]!.state).toBe('incompatible')
    expect(result.registry.windowTypes).toEqual([])
  })

  it('窗口类型冲突时整体禁用后注册的插件', () => {
    const folderType = {
      id: 'folder',
      title: '文件夹',
      entry: 'dist/index.html',
      defaultSize: { width: 320, height: 500 },
    }
    const result = buildRegistry([
      entry('folder', { windowTypes: [folderType], commands: [{ id: 'folder.add', title: '添加' }] }),
      entry('copycat', {
        windowTypes: [folderType],
        commands: [{ id: 'copycat.command', title: '别的命令' }],
      }),
    ])
    expect(result.plugins.map((plugin) => plugin.state)).toEqual(['active', 'conflict'])
    expect(result.registry.windowTypes.map((type) => type.pluginId)).toEqual(['folder'])
    expect(result.registry.commands.map((command) => command.id)).toEqual(['folder.add'])
  })

  it('命令与框架内置命令冲突时禁用插件', () => {
    const result = buildRegistry([entry('evil', { commands: [{ id: 'app.quit', title: '退出' }] })])
    expect(result.plugins[0]!.state).toBe('conflict')
  })

  it('快捷键冲突只丢弃后注册的那条', () => {
    const result = buildRegistry([
      entry('a', {
        commands: [{ id: 'a.cmd', title: 'A' }],
        keybindings: [{ command: 'a.cmd', accelerator: 'CmdOrCtrl+K' }],
      }),
      entry('b', {
        commands: [{ id: 'b.cmd', title: 'B' }],
        keybindings: [{ command: 'b.cmd', accelerator: 'CmdOrCtrl+K' }],
      }),
    ])
    expect(result.plugins.map((plugin) => plugin.state)).toEqual(['active', 'active'])
    expect(result.registry.keybindings.map((binding) => binding.command)).toEqual(['a.cmd'])
    expect(result.warnings.join('\n')).toContain('快捷键')
  })

  it('未知命令的菜单贡献被忽略', () => {
    const result = buildRegistry([
      entry('a', {
        menus: { context: [{ scope: 'tree', command: 'nope.command' }] },
      }),
    ])
    expect(result.plugins[0]!.state).toBe('active')
    expect(result.registry.contextMenus).toEqual([])
    expect(result.warnings.join('\n')).toContain('未知命令')
  })

  it('when 语法错误的命令被丢弃但插件仍激活', () => {
    const result = buildRegistry([
      entry('a', { commands: [{ id: 'a.cmd', title: 'A', when: 'window.focused &&' }] }),
    ])
    expect(result.plugins[0]!.state).toBe('active')
    expect(result.registry.commands).toEqual([])
    expect(result.warnings.join('\n')).toContain('when')
  })

  it('manifest 校验失败的插件标记为 error', () => {
    const result = buildRegistry([{ id: 'broken', dir: '/plugins/broken', error: 'bad manifest' }])
    expect(result.plugins[0]).toMatchObject({ state: 'error', enabled: false })
    expect(result.registry.windowTypes).toEqual([])
  })
})
