import fs from 'node:fs'
import path from 'node:path'
import { expect, StoryMakerApp, test } from '../support/fixtures'

test.describe('窗口生命周期', () => {
  test('首次启动在左侧打开文件夹，右侧打开设置与新建故事库', async () => {
    const sm = await StoryMakerApp.launch()
    try {
      const groups = (await sm.windows()).sort((a, b) => a.geometry.x - b.geometry.x)
      expect(groups).toHaveLength(2)
      const [folder, right] = groups
      const { width, height } = await sm.page.evaluate(() => window.__sm!.desktop())
      const split = Math.round(width / 4)
      expect(folder!.tabs.map((tab) => tab.typeId)).toEqual(['folder'])
      expect(folder!.geometry).toEqual({ x: 0, y: 0, width: split, height })
      expect(right!.geometry).toEqual({ x: split, y: 0, width: width - split, height })
      expect(right!.tabs.map((tab) => tab.typeId)).toEqual(expect.arrayContaining(['settings', 'story-new']))
      expect(right!.focused).toBe(true)
      expect(right!.tabs.find((tab) => tab.id === right!.activeTabId)?.typeId).toBe('story-new')

      await sm.saveNow()
      expect(sm.readWorkspace()!.groups.map((group) => group.geometry)).toEqual(groups.map((group) => group.geometry))
      expect(sm.readWorkspace()!.focusedId).toBe(right!.id)
    } finally {
      await sm.dispose()
    }
  })

  test('关掉聚焦窗口后焦点回退到剩下的窗口', async ({ sm, tmpDir }) => {
    const file = path.join(tmpDir, 'note.txt')
    fs.writeFileSync(file, '# hello\n')

    const editor = await sm.openEditor(file)
    expect(editor.focused).toBe(true)
    expect(await sm.windows()).toHaveLength(2)

    await sm.closeWindow(editor.id)

    const groups = await sm.windows()
    expect(groups).toHaveLength(1)
    expect(groups[0]!.tabs[0]!.typeId).toBe('folder')
    expect(groups[0]!.focused).toBe(true)

    const snapshot = await sm.snapshot()
    expect(snapshot.groups).toHaveLength(1)
    expect(snapshot.focusedId).toBe(groups[0]!.id)

    await sm.saveNow()
    expect(sm.readWorkspace()!.groups).toHaveLength(1)
  })
})
