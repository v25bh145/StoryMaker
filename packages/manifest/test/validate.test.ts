import { describe, expect, it } from 'vitest'
import { validateManifest } from '../src/index'

const base = {
  id: 'agent',
  name: '代理agent',
  version: '0.1.0',
  commands: [{ id: 'agent.open', title: '打开', target: 'plugin' }],
}

describe('manifest：顶层菜单 label', () => {
  it('接受 menus.top[].label', () => {
    const result = validateManifest({
      ...base,
      menus: { top: [{ menu: 'agent', command: 'agent.open', label: '代理agent' }] },
    })

    expect(result.ok).toBe(true)
    expect(result.manifest?.menus?.top?.[0]?.label).toBe('代理agent')
  })

  it('label 为空串报错', () => {
    const result = validateManifest({
      ...base,
      menus: { top: [{ menu: 'agent', command: 'agent.open', label: '  ' }] },
    })

    expect(result.ok).toBe(false)
    expect(result.errors.some((error) => error.includes('menus.top[0].label'))).toBe(true)
  })
})
