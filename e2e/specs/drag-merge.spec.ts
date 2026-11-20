import fs from 'node:fs'
import path from 'node:path'
import { expect, folderWorkspace, StoryMakerApp, test } from '../support/fixtures'

interface TabRect {
  left: number
  right: number
}

/** 开两个文件，让编辑器组里有两个标签；返回编辑器组 id。 */
async function openTwoEditors(sm: StoryMakerApp, tmpDir: string): Promise<string> {
  const a = path.join(tmpDir, 'a.txt')
  const b = path.join(tmpDir, 'b.txt')
  fs.writeFileSync(a, '# a\n')
  fs.writeFileSync(b, '# b\n')

  const tree = sm.frame('g1')
  await tree.locator(`.tree-row[title="${a}"]`).click()
  const [editor] = await sm.windows({ typeId: 'editor' })
  await sm.waitForReady(editor!.id)
  // editor 开在 folder 上面，先把 folder 抬到最前面再点第二个文件。
  await sm.page.locator('[data-window-id="g1"] .window-titlebar').click()
  await tree.locator(`.tree-row[title="${b}"]`).click()
  await expect.poll(async () => (await sm.windowById(editor!.id))!.tabs.length).toBe(2)
  await sm.waitForReady(editor!.id)
  return editor!.id
}

async function tabRects(sm: StoryMakerApp, groupId: string): Promise<TabRect[]> {
  return sm.page.evaluate((id) => {
    const strip = document.querySelector(`[data-window-id="${id}"] .window-tabs`)
    const tabs = strip ? Array.from(strip.querySelectorAll('.window-tab')) : []
    return tabs.map((tab) => {
      const rect = tab.getBoundingClientRect()
      return { left: rect.left, right: rect.right }
    })
  }, groupId)
}

/** 在目标组的标题栏上选好横向落点，拖 folder 过去松手。 */
async function dropFolderAt(
  sm: StoryMakerApp,
  targetId: string,
  position: 'left' | 'middle' | 'right',
): Promise<void> {
  const target = (await sm.windowById(targetId))!
  const rects = await tabRects(sm, targetId)
  const y = target.geometry.y + 10
  let x: number
  if (position === 'left') {
    x = target.geometry.x + 2
  } else if (position === 'right') {
    x = rects[rects.length - 1]!.right - 2
  } else {
    x = (rects[0]!.right + rects[1]!.left) / 2
  }
  await sm.dragWindowTo('g1', x, y)
}

async function launchWithTwoFiles(tmpDir: string): Promise<StoryMakerApp> {
  return StoryMakerApp.launch({
    prepare: (dir) =>
      fs.writeFileSync(
        path.join(dir, 'workspace.json'),
        JSON.stringify(folderWorkspace({ roots: [tmpDir] })),
        'utf8',
      ),
  })
}

test.describe('拖拽合并', () => {
  test('拖到目标标题栏最左：标签插到最前面', async ({ tmpDir }) => {
    const sm = await launchWithTwoFiles(tmpDir)
    try {
      const editorId = await openTwoEditors(sm, tmpDir)
      await dropFolderAt(sm, editorId, 'left')

      await expect.poll(async () => (await sm.windows()).length, { message: '源组没有消失' }).toBe(1)
      const [merged] = await sm.windows()
      expect(merged!.id).toBe(editorId)
      expect(merged!.tabs.map((tab) => tab.typeId)).toEqual(['folder', 'editor', 'editor'])
      expect(merged!.tabs.map((tab) => tab.title)).toEqual(['文件夹', 'a.txt', 'b.txt'])
    } finally {
      await sm.dispose()
    }
  })

  test('拖到两个标签之间：按插入位置排序，几何取目标组', async ({ tmpDir }) => {
    const sm = await launchWithTwoFiles(tmpDir)
    try {
      const editorId = await openTwoEditors(sm, tmpDir)
      const before = (await sm.windowById(editorId))!.geometry
      await dropFolderAt(sm, editorId, 'middle')

      await expect.poll(async () => (await sm.windows()).length).toBe(1)
      const [merged] = await sm.windows()
      expect(merged!.tabs.map((tab) => tab.title)).toEqual(['a.txt', '文件夹', 'b.txt'])
      expect(merged!.geometry).toEqual(before)
      expect(merged!.focused).toBe(true)
    } finally {
      await sm.dispose()
    }
  })

  test('拖到最右：标签追加到末尾', async ({ tmpDir }) => {
    const sm = await launchWithTwoFiles(tmpDir)
    try {
      const editorId = await openTwoEditors(sm, tmpDir)
      await dropFolderAt(sm, editorId, 'right')

      await expect.poll(async () => (await sm.windows()).length).toBe(1)
      const [merged] = await sm.windows()
      expect(merged!.tabs.map((tab) => tab.title)).toEqual(['a.txt', 'b.txt', '文件夹'])
    } finally {
      await sm.dispose()
    }
  })

  test('标签拖到自身标签条下沿也能重排，不需要瞄准最上面一条缝', async ({ tmpDir }) => {
    const sm = await launchWithTwoFiles(tmpDir)
    try {
      const editorId = await openTwoEditors(sm, tmpDir)
      const rects = await tabRects(sm, editorId)
      const stripY = await sm.page.evaluate((id) => {
        const strip = document.querySelector(`[data-window-id="${id}"] .window-tabs`)
        const rect = strip!.getBoundingClientRect()
        return rect.bottom - 3
      }, editorId)

      const editor = (await sm.windowById(editorId))!
      await sm.beginTabDrag(editorId, editor.tabs[0]!.id)
      await sm.moveWindowDrag(rects[rects.length - 1]!.right - 2, stripY)
      await sm.endWindowDrag()

      await expect
        .poll(async () => (await sm.windowById(editorId))!.tabs.map((tab) => tab.title))
        .toEqual(['b.txt', 'a.txt'])
    } finally {
      await sm.dispose()
    }
  })

  test('标签拖到另一组的标题栏：并入那一组，并按落点插序', async ({ tmpDir }) => {
    const sm = await launchWithTwoFiles(tmpDir)
    try {
      const editorId = await openTwoEditors(sm, tmpDir)
      const folderGroup = (await sm.windowById('g1'))!
      const dropY = folderGroup.geometry.y + 12
      const dropX = folderGroup.geometry.x + folderGroup.geometry.width - 8

      const editor = (await sm.windowById(editorId))!
      await sm.beginTabDrag(editorId, editor.tabs[0]!.id)
      await sm.moveWindowDrag(dropX, dropY)
      await sm.endWindowDrag()

      await expect.poll(async () => (await sm.windows()).length).toBe(2)
      await expect
        .poll(async () => (await sm.windowById('g1'))!.tabs.map((tab) => tab.title))
        .toEqual(['文件夹', 'a.txt'])
      await expect
        .poll(async () => (await sm.windowById(editorId))!.tabs.map((tab) => tab.title))
        .toEqual(['b.txt'])
    } finally {
      await sm.dispose()
    }
  })

  test('拖动中目标标题栏高亮并显示插入线；拖回自己标题栏不产生变化', async ({ tmpDir }) => {
    const sm = await launchWithTwoFiles(tmpDir)
    try {
      const editorId = await openTwoEditors(sm, tmpDir)
      const editor = (await sm.windowById(editorId))!

      await sm.beginWindowDrag('g1')
      await sm.moveWindowDrag(editor.geometry.x + 4, editor.geometry.y + 10)

      const drop = sm.page.locator(`[data-window-id="${editorId}"] .window-titlebar-drop`)
      await expect(drop).toHaveCount(1)
      await expect(sm.page.locator(`[data-window-id="${editorId}"] .window-tab-insert`)).toHaveCount(1)

      // 挪回自己身上松手：不加高亮、也不合并。
      const folder = (await sm.windowById('g1'))!
      await sm.moveWindowDrag(folder.geometry.x + 20, folder.geometry.y + 10)
      await expect(sm.page.locator('.window-titlebar-drop')).toHaveCount(0)
      await sm.endWindowDrag()

      const groups = await sm.windows()
      expect(groups).toHaveLength(2)
      expect(groups.map((group) => group.id).sort()).toEqual(['g1', editorId].sort())
      expect((await sm.windowById('g1'))!.tabs.map((tab) => tab.typeId)).toEqual(['folder'])
    } finally {
      await sm.dispose()
    }
  })
})
