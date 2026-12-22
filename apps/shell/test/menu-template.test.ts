import { describe, expect, it, vi } from 'vitest'
import type { NativeMenuItem } from '@storymaker/manifest'
import { toMenuTemplate } from '../src/shared/menu-template'

const command = (id: string, extra: Partial<NativeMenuItem> = {}): NativeMenuItem => ({
  id,
  label: id,
  ...extra,
})

describe('菜单模板', () => {
  it('子菜单不写 type，只靠 submenu 字段表达', () => {
    const template = toMenuTemplate([
      { label: '文件', type: 'submenu', submenu: [command('file.new', { label: '新建' })] },
    ])

    // macOS 上顶层项带 type: 'submenu' 会让整条菜单栏渲染成空，见 toMenuTemplate 的注释。
    expect(template[0]).not.toHaveProperty('type')
    expect(template[0]?.submenu?.[0]).toMatchObject({ id: 'file.new', label: '新建' })
  })

  it('勾选项保留 type 与 checked', () => {
    const template = toMenuTemplate([
      {
        label: '窗口',
        submenu: [
          { id: 'window.show:folder', label: '文件夹', type: 'checkbox', checked: true },
          { id: 'window.show:editor', label: '编辑器', type: 'checkbox', checked: false },
        ],
      },
    ])

    expect(template[0]?.submenu?.[0]).toMatchObject({ type: 'checkbox', checked: true })
    expect(template[0]?.submenu?.[1]).toMatchObject({ type: 'checkbox', checked: false })
  })

  it('分隔线没有命令、没有 enabled', () => {
    const template = toMenuTemplate([{ type: 'separator' }])

    expect(template[0]).toEqual({ type: 'separator' })
  })

  it('命令项点击后回调 command id', () => {
    const onCommand = vi.fn()
    const template = toMenuTemplate([command('app.quit', { command: 'app.quit' })], onCommand)

    expect(template[0]?.id).toBe('app.quit')
    template[0]?.click?.()
    expect(onCommand).toHaveBeenCalledWith('app.quit')
  })

  it('系统角色项不挂 click，也不被改写成命令', () => {
    const onCommand = vi.fn()
    const template = toMenuTemplate(
      [{ label: '关于', role: 'about', id: 'ignored' }],
      onCommand,
    )

    expect(template[0]).not.toHaveProperty('click')
    expect(template[0]).toMatchObject({ role: 'about', id: 'ignored' })
  })

  it('禁用项带上 enabled: false', () => {
    const template = toMenuTemplate([command('window.new:editor', { label: '编辑器', enabled: false })])

    expect(template[0]?.enabled).toBe(false)
  })
})
