import fs from 'node:fs'
import path from 'node:path'
import type { NativeMenuItem } from '@storymaker/manifest'
import { expect, folderWorkspace, StoryMakerApp, test } from '../support/fixtures'

const submenu = (items: NativeMenuItem[], label: string): NativeMenuItem[] => {
  const found = items.find((item) => item.label === label && item.submenu)
  if (!found?.submenu) throw new Error(`菜单里没有「${label}」子菜单`)
  return found.submenu
}

test.describe('窗口菜单', () => {
  test('开着的单例置顶打勾，需要参数的类型不出现在新建窗口里', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'root')
    fs.mkdirSync(root, { recursive: true })
    const sm = await StoryMakerApp.launch({
      prepare: (dir) =>
        fs.writeFileSync(
          path.join(dir, 'workspace.json'),
          JSON.stringify(folderWorkspace({ roots: [root] })),
          'utf8',
        ),
    })
    try {
      await sm.waitForReady('g1')
      const newWindow = submenu(submenu(await sm.menuTemplate(), '窗口'), '新建窗口')
      expect(newWindow[0]).toMatchObject({
        label: '文件夹',
        type: 'checkbox',
        checked: true,
        id: 'window.show:folder',
      })
      expect(newWindow.map((item) => item.id)).not.toContain('window.new:editor')

      const before = (await sm.windows())[0]!
      await sm.command('window.show:folder')
      const after = (await sm.windows())[0]!
      expect(after.id).toBe(before.id)
      expect((await sm.windows()).length).toBe(1)

      // 全关掉之后，文件夹从「开着的单例」回到「可以新开」那一组。
      await sm.closeWindow(after.id)
      await expect.poll(async () => (await sm.windows()).length).toBe(0)
      await expect
        .poll(async () => {
          try {
            const menu = submenu(await sm.menuTemplate(), '窗口')
            return submenu(menu, '新建窗口').map((item) => item.id)
          } catch {
            return []
          }
        })
        .toEqual(['window.new:folder'])

      await sm.command('window.new:folder')
      await expect.poll(async () => (await sm.windows()).length).toBe(1)
      expect((await sm.windows())[0]!.tabs[0]!.typeId).toBe('folder')
    } finally {
      await sm.dispose()
    }
  })

  test('window.new 走创建路由，window.show 聚焦已有组', async ({ sm }) => {
    await sm.createWindow({ typeId: 'editor', params: { filePath: '/tmp/menu-a.md' } })
    await sm.createWindow({ typeId: 'editor', params: { filePath: '/tmp/menu-b.md' } })
    const editor = (await sm.windows({ typeId: 'editor' }))[0]!
    // 同类型不带 groupId 会并进序号最前的那个组，而不是各开一个新组。
    await expect.poll(async () => editor.tabs.length).toBe(2)
    expect((await sm.windows()).length).toBe(2)

    await sm.command('window.show:editor')
    expect((await sm.windows()).find((group) => group.focused)?.id).toBe(editor.id)

    await sm.command('window.new:editor')
    await expect
      .poll(async () => (await sm.windowById(editor.id))!.tabs.length)
      .toBe(3)
  })
})
