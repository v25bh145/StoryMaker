import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { validateManifest } from '@storymaker/manifest'

const ROOT = path.resolve(__dirname, '..')
const manifest = JSON.parse(readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')) as {
  id: string
  windowTypes: { id: string; entry?: string }[]
  commands?: { id: string }[]
  menus?: { top?: { menu: string; command?: string }[]; context?: { command?: string }[] }
  keybindings?: { command: string; accelerator: string }[]
}

describe('story manifest', () => {
  it('通过官方校验', () => {
    const result = validateManifest(manifest)
    expect(result.ok).toBe(true)
  })

  it('窗口入口都已构建出来', () => {
    for (const window of manifest.windowTypes) {
      const entry = window.entry ?? 'dist/index.html'
      expect(existsSync(path.join(ROOT, entry))).toBe(true)
    }
  })

  it('菜单只挂到既有顶层菜单，键位与命令都存在', () => {
    const tops = new Set(['app', 'file', 'edit', 'view', 'window', 'help'])
    const commands = new Set((manifest.commands ?? []).map((command) => command.id))
    for (const menu of manifest.menus?.top ?? []) {
      expect(tops.has(menu.menu)).toBe(true)
      if (menu.command) expect(commands.has(menu.command)).toBe(true)
    }
    for (const item of manifest.menus?.context ?? []) {
      if (item.command) expect(commands.has(item.command)).toBe(true)
    }
    for (const binding of manifest.keybindings ?? []) {
      expect(commands.has(binding.command)).toBe(true)
    }
  })
})
