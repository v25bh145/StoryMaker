import fs from 'node:fs'
import path from 'node:path'
import { expect, folderWorkspace, test, StoryMakerApp } from '../support/fixtures'

test.describe('标签条', () => {
  test('从文件夹打开文件时，新标签依次追加到文件夹所在的组', async ({ tmpDir }) => {
    const a = path.join(tmpDir, 'a.txt')
    const b = path.join(tmpDir, 'b.txt')
    fs.writeFileSync(a, '# a\n')
    fs.writeFileSync(b, '# b\n')

    const sm = await StoryMakerApp.launch({
      prepare: (dir) =>
        fs.writeFileSync(
          path.join(dir, 'workspace.json'),
          JSON.stringify(folderWorkspace({ roots: [tmpDir] })),
          'utf8',
        ),
    })
    try {
      const tree = sm.frame('g1')
      await expect(tree.locator(`.tree-row[title="${a}"]`)).toBeVisible()

      await tree.locator(`.tree-row[title="${a}"]`).click()
      await expect.poll(async () => (await sm.windows({ typeId: 'editor' })).length).toBe(1)
      const [first] = await sm.windows({ typeId: 'editor' })
      await sm.waitForReady(first!.id)
      expect(first!.id).toBe('g1')
      expect(first!.tabs.map(tab => tab.typeId)).toEqual(['folder', 'editor'])
      await expect(sm.page.locator('.window-tabs .window-tab')).toHaveCount(2)
      await sm.page.locator('.window-tab[data-tab-id="w1"]').click()
      await tree.locator(`.tree-row[title="${b}"]`).click()

      await expect
        .poll(async () => (await sm.windows({ typeId: 'editor' })).length, { message: '第二个文件没有并进编辑器组' })
        .toBe(1)
      const [editor] = await sm.windows({ typeId: 'editor' })
      expect(editor!.id).toBe(first!.id)
      // 标签标题由插件加载后 setTitle 回写，给它一点时间。
      await expect
        .poll(async () => (await sm.windowById(editor!.id))!.tabs.map((tab) => tab.title))
        .toEqual(['文件夹', 'a.txt', 'b.txt'])
      expect(editor!.tabs[1]!.id).not.toBe(editor!.tabs[2]!.id)
      expect(editor!.activeTabId).toBe(editor!.tabs[2]!.id)

      const strip = sm.page.locator(`[data-window-id="${editor!.id}"] .window-tabs`)
      await expect(strip).toBeVisible()
      await expect(strip.locator('.window-tab')).toHaveCount(3)
      await expect(strip.locator('.window-tab-active .window-tab-title')).toHaveText('b.txt')
    } finally {
      await sm.dispose()
    }
  })

  test('点标签切回上一个标签：不重新加载帧，组浮到最上', async ({ tmpDir }) => {
    const a = path.join(tmpDir, 'one.txt')
    const b = path.join(tmpDir, 'two.txt')
    fs.writeFileSync(a, 'first content\n')
    fs.writeFileSync(b, 'second content\n')

    const sm = await StoryMakerApp.launch({
      prepare: (dir) =>
        fs.writeFileSync(
          path.join(dir, 'workspace.json'),
          JSON.stringify(folderWorkspace({ roots: [tmpDir] })),
          'utf8',
        ),
    })
    try {
      const tree = sm.frame('g1')
      await tree.locator(`.tree-row[title="${a}"]`).click()
      const [editor] = await sm.windows({ typeId: 'editor' })
      await sm.waitForReady(editor!.id)
      await sm.page.locator('.window-tab[data-tab-id="w1"]').click()
      await tree.locator(`.tree-row[title="${b}"]`).click()
      await expect
        .poll(async () => (await sm.windowById(editor!.id))!.tabs.length)
        .toBe(3)
      // 等第二个标签自己的界面也加载完，再开始监听：否则会把它的首次加载算进来。
      await sm.waitForReady(editor!.id)

      const [, firstTab, secondTab] = (await sm.windowById(editor!.id))!.tabs

      // 切标签期间不应重新加载任何插件文档。
      const navigations: string[] = []
      sm.page.on('framenavigated', (frame) => {
        if (frame.url().startsWith('plugin://')) navigations.push(frame.url())
      })

      await sm.page.locator(`[data-window-id="${editor!.id}"] .window-tab[data-tab-id="${firstTab!.id}"]`).click()

      await expect
        .poll(async () => (await sm.windowById(editor!.id))!.activeTabId)
        .toBe(firstTab!.id)
      await expect(sm.frame(editor!.id).locator('.cm-content')).toContainText('first content')
      expect(navigations).toEqual([])

      // 切标签 = 组获得焦点并浮到最上层。
      const groups = await sm.windows()
      const editorGroup = groups.find((group) => group.id === editor!.id)!
      expect(editorGroup.focused).toBe(true)
      expect(editorGroup.z).toBe(Math.max(...groups.map((group) => group.z)))

      // 被切走的标签还活着：切回去内容还认得出，再点一次也不重新加载。
      await sm.page.locator(`[data-window-id="${editor!.id}"] .window-tab[data-tab-id="${secondTab!.id}"]`).click()
      await expect(sm.frame(editor!.id).locator('.cm-content')).toContainText('second content')
      expect(navigations).toEqual([])
    } finally {
      await sm.dispose()
    }
  })

  test('重启后组内标签的顺序与活跃标签保持不变', async ({ tmpDir }) => {
    const a = path.join(tmpDir, 'keep-a.txt')
    const b = path.join(tmpDir, 'keep-b.txt')
    fs.writeFileSync(a, 'a\n')
    fs.writeFileSync(b, 'b\n')

    const sm = await StoryMakerApp.launch({
      prepare: (dir) =>
        fs.writeFileSync(
          path.join(dir, 'workspace.json'),
          JSON.stringify(folderWorkspace({ roots: [tmpDir] })),
          'utf8',
        ),
    })
    try {
      const tree = sm.frame('g1')
      await tree.locator(`.tree-row[title="${a}"]`).click()
      const [editor] = await sm.windows({ typeId: 'editor' })
      await sm.waitForReady(editor!.id)
      await sm.page.locator('.window-tab[data-tab-id="w1"]').click()
      await tree.locator(`.tree-row[title="${b}"]`).click()
      await expect.poll(async () => (await sm.windowById(editor!.id))!.tabs.length).toBe(3)
      await sm.waitForReady(editor!.id)

      const before = await sm.windowById(editor!.id)
      await sm.saveNow()
      await sm.restart()

      await expect.poll(async () => (await sm.windows({ typeId: 'editor' })).length).toBe(1)
      const [restored] = await sm.windows({ typeId: 'editor' })
      expect(restored!.tabs.map((tab) => tab.id)).toEqual(before!.tabs.map((tab) => tab.id))
      expect(restored!.activeTabId).toBe(before!.activeTabId)
      await sm.waitForReady(restored!.id)
      await expect
        .poll(async () => (await sm.windowById(restored!.id))!.tabs.map((tab) => tab.title))
        .toEqual(['文件夹', 'keep-a.txt', 'keep-b.txt'])
    } finally {
      await sm.dispose()
    }
  })
})
