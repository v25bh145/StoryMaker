import fs from 'node:fs'
import path from 'node:path'
import type { NativeMenuItem } from '@storymaker/manifest'
import { expect, folderWorkspace, StoryMakerApp, test } from '../support/fixtures'

const windowMenu = (items: NativeMenuItem[]): NativeMenuItem[] => {
  const found = items.find((item) => item.label === '窗口' && item.submenu)
  if (!found?.submenu) throw new Error('菜单里没有「窗口」')
  return found.submenu
}

test.describe('窗口菜单', () => {
  test('窗口清单按类型分段：单例带对勾、需要参数的类型不出现', async ({ tmpDir }) => {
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
      const items = windowMenu(await sm.menuTemplate())
      const folderItem = items.find((item) => item.id === 'window.show:folder')
      expect(folderItem).toMatchObject({ label: '文件夹', type: 'checkbox', checked: true })
      for (const type of ['editor', 'markdown', 'story-graph', 'story-detail']) {
        expect(items.find((item) => item.id === `window.new:${type}`)).toBeUndefined()
      }
      // 还没有实例化窗口，所以没有第二段。
      expect(items.some((item) => item.id?.startsWith('window.focus-tab:'))).toBe(false)

      const before = (await sm.windows())[0]!
      await sm.command('window.show:folder')
      expect((await sm.windows()).length).toBe(1)
      expect((await sm.windows())[0]!.id).toBe(before.id)

      // 全关掉之后那一项只剩对勾状态的变化，点击仍然能开回来。
      await sm.closeWindow(before.id)
      await expect.poll(async () => (await sm.windows()).length).toBe(0)
      await expect
        .poll(async () => {
          try {
            return windowMenu(await sm.menuTemplate()).find((item) => item.id === 'window.show:folder')
              ?.checked
          } catch {
            return 'no-menu'
          }
        })
        .toBe(false)

      await sm.command('window.show:folder')
      await expect.poll(async () => (await sm.windows()).length).toBe(1)
    } finally {
      await sm.dispose()
    }
  })

  test('实例化窗口列在分隔线之下，点一条就聚焦到那个标签', async ({ sm }) => {
    await sm.createWindow({ typeId: 'editor', params: { filePath: '/tmp/menu-a.md' } })
    await sm.createWindow({ typeId: 'editor', params: { filePath: '/tmp/menu-b.md' } })
    const editor = (await sm.windows({ typeId: 'editor' }))[0]!
    await expect.poll(async () => editor.tabs.length).toBe(2)
    expect((await sm.windows()).length).toBe(2)

    const tabs = (await sm.windowById(editor.id))!.tabs
    await expect
      .poll(async () =>
        windowMenu(await sm.menuTemplate())
          .filter((item) => item.id?.startsWith('window.focus-tab:'))
          .map((item) => item.id),
      )
      .toEqual(tabs.map((tab) => `window.focus-tab:${tab.id}`))
    // 类型清单和实例清单之间有一条分隔线。
    const items = windowMenu(await sm.menuTemplate())
    const instanceIndex = items.findIndex((item) => item.id?.startsWith('window.focus-tab:'))
    expect(items[instanceIndex - 1]?.type).toBe('separator')
    await sm.command('window.show:folder')
    await expect.poll(async () => (await sm.windowById(editor.id))!.focused).toBe(false)

    // 点实例项 = 激活那个标签并聚焦它所在的组。
    await sm.command(`window.focus-tab:${tabs[0]!.id}`)
    await expect.poll(async () => {
      const window = await sm.windowById(editor.id)
      return { activeTabId: window?.activeTabId, focused: window?.focused }
    }).toEqual({ activeTabId: tabs[0]!.id, focused: true })
  })
})
