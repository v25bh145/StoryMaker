import { describe, expect, it } from 'vitest'
import type { RegistrySnapshot } from '@storymaker/manifest'
import { buildNativeMenu } from '../src/renderer/menu'

const registry = (topMenus: RegistrySnapshot['topMenus']): RegistrySnapshot =>
  ({
    plugins: [],
    diagnostics: [],
    windowTypes: [
      {
        id: 'agent',
        pluginId: 'agent',
        title: '代理agent',
        entry: 'dist/index.html',
        singleton: true,
        launchable: true,
        defaultSize: { width: 1000, height: 700 },
      },
    ],
    commands: [
      { id: 'agent.switch', pluginId: 'agent', title: '切换代理…', target: 'focused-ui' },
      { id: 'agent.new', pluginId: 'agent', title: '新增代理…', target: 'focused-ui' },
    ],
    topMenus,
    contextMenus: [],
    keybindings: [],
  }) as unknown as RegistrySnapshot

const context = { platform: 'darwin', appName: 'StoryMaker', isPackaged: true }

describe('顶部菜单：插件自定义菜单', () => {
  it('自定义 menu 用贡献里的 label 当显示名', () => {
    const menu = buildNativeMenu(
      registry([
        { menu: 'agent', pluginId: 'agent', command: 'agent.switch', label: '代理agent' },
        { menu: 'agent', pluginId: 'agent', command: 'agent.new' },
      ]),
      {},
      context,
    )

    const custom = menu.find((item) => item.label === '代理agent')
    expect(custom?.submenu?.map((item) => item.id)).toEqual(['agent.switch', 'agent.new'])
  })

  it('没有 label 时回退到 menu id', () => {
    const menu = buildNativeMenu(
      registry([{ menu: 'agent', pluginId: 'agent', command: 'agent.switch' }]),
      {},
      context,
    )

    expect(menu.some((item) => item.label === 'agent')).toBe(true)
  })

  it('when 过滤掉全部贡献时整条菜单不出现', () => {
    const menu = buildNativeMenu(
      registry([{ menu: 'agent', pluginId: 'agent', command: 'agent.switch', label: '代理agent', when: "focus.type == 'agent'" }]),
      { 'focus.type': 'folder' },
      context,
    )

    expect(menu.some((item) => item.label === '代理agent')).toBe(false)
  })

  it('窗口聚焦在代理窗口时，菜单出现', () => {
    const menu = buildNativeMenu(
      registry([{ menu: 'agent', pluginId: 'agent', command: 'agent.switch', label: '代理agent', when: "focus.type == 'agent'" }]),
      { 'focus.type': 'agent' },
      context,
    )

    expect(menu.find((item) => item.label === '代理agent')?.submenu).toHaveLength(1)
  })
})
