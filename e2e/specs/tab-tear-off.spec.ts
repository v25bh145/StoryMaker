import fs from 'node:fs'
import path from 'node:path'
import {
  expect,
  folderWorkspace,
  StoryMakerApp,
  test,
  type WindowGroupInfo,
} from '../support/fixtures'

const FILES = ['a.txt', 'b.txt', 'c.txt'] as const

/** 建一个带三个文件的根目录，并预置成单窗口工作区。 */
function seedFiles(tmpDir: string) {
  const root = path.join(tmpDir, 'root')
  fs.mkdirSync(root, { recursive: true })
  for (const name of FILES) fs.writeFileSync(path.join(root, name), `# ${name}\n`, 'utf8')
  const workspace = folderWorkspace({ roots: [root], expanded: { [root]: true } })
  return { root, workspace }
}

async function launch(sm: StoryMakerApp, count: number, root: string): Promise<WindowGroupInfo> {
  await sm.waitForReady('g1')
  for (const name of FILES.slice(0, count)) {
    await sm.focusWindow('g1')
    await sm.frame('g1').getByTitle(path.join(root, name), { exact: true }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'editor' })).length).toBe(1)
    const editor = (await sm.windows({ typeId: 'editor' }))[0]!
    await sm.waitForReady(editor.id)
  }
  return (await sm.windows({ typeId: 'editor' }))[0]!
}

/** 找一个不被任何组覆盖的桌面坐标。 */
async function findBlank(sm: StoryMakerApp): Promise<{ x: number; y: number }> {
  const desktop = await sm.desktop()
  const groups = await sm.windows()
  for (let y = 40; y < desktop.height - 40; y += 40) {
    for (let x = 40; x < desktop.width - 40; x += 40) {
      const covered = groups.some((group) => {
        const { x: gx, y: gy, width, height } = group.geometry
        return x >= gx && x <= gx + width && y >= gy && y <= gy + height
      })
      if (!covered) return { x, y }
    }
  }
  throw new Error('桌面没有空白处可供落点测试')
}

test.describe('标签拆出与迁移', () => {
  test('把标签拖到桌面空白处：拆成新组，左上角跟随指针、尺寸沿用原组', async ({ tmpDir }) => {
    const { root, workspace } = seedFiles(tmpDir)
    const sm = await StoryMakerApp.launch({
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
    })
    try {
      const editor = await launch(sm, 2, root)
      const [first] = editor.tabs
      const blank = await findBlank(sm)
      const desktop = await sm.desktop()
      const expectedX = Math.min(Math.max(blank.x, 0), desktop.width - editor.geometry.width)
      const expectedY = Math.min(Math.max(blank.y, 0), desktop.height - editor.geometry.height)

      await sm.beginTabDrag(editor.id, first!.id)
      await sm.moveWindowDrag(blank.x, blank.y)
      await sm.endWindowDrag()

      await expect.poll(async () => (await sm.windows()).length).toBe(3)
      const groups = await sm.windows()
      const source = groups.find((group) => group.id === editor.id)!
      const created = groups.find((group) => group.id !== 'g1' && group.id !== editor.id)!
      expect(source.tabs).toHaveLength(1)
      expect(created.tabs.map((tab) => tab.id)).toEqual([first!.id])
      expect(created.geometry).toEqual({
        x: expectedX,
        y: expectedY,
        width: editor.geometry.width,
        height: editor.geometry.height,
      })
      expect(created.focused).toBe(true)
    } finally {
      await sm.dispose()
    }
  })

  test('把标签拖到别组标题栏：迁入且顺序正确；组被搬空后消失、焦点回退', async ({ tmpDir }) => {
    const { root, workspace } = seedFiles(tmpDir)
    const sm = await StoryMakerApp.launch({
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
    })
    try {
      const editor = await launch(sm, 2, root)
      const second = editor.tabs[1]!
      const folder = (await sm.windowById('g1'))!

      // 落在 folder 标题栏左半边 → 插到最前面。
      await sm.beginTabDrag(editor.id, second.id)
      await sm.moveWindowDrag(folder.geometry.x + 12, folder.geometry.y + 10)
      await sm.endWindowDrag()

      await expect.poll(async () => (await sm.windowById('g1'))!.tabs.length).toBe(2)
      const merged = (await sm.windowById('g1'))!
      expect(merged.tabs.map((tab) => tab.typeId)).toEqual(['editor', 'folder'])
      expect(merged.focused).toBe(true)
      const rest = (await sm.windowById(editor.id))!
      expect(rest.tabs).toHaveLength(1)

      // 只剩一个标签时标签条收起、拖不动，用控制面搬走最后这个标签。
      const moved = await sm.moveTab(rest.tabs[0]!.id, 'g1', 2)
      expect(moved).toBe(true)
      await expect.poll(async () => (await sm.windows()).length).toBe(1)
      const only = (await sm.windowById('g1'))!
      expect(only.tabs.map((tab) => tab.typeId)).toEqual(['editor', 'folder', 'editor'])
      expect(only.focused).toBe(true)
    } finally {
      await sm.dispose()
    }
  })

  test('把标签拖回自己组的标题栏：按落点重排，分组不变', async ({ tmpDir }) => {
    const { root, workspace } = seedFiles(tmpDir)
    const sm = await StoryMakerApp.launch({
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
    })
    try {
      const editor = await launch(sm, 2, root)
      const before = await sm.windows()
      const strip = (await sm.page.evaluate(() => {
        const row = document.querySelector<HTMLElement>('[data-window-id] .window-tabs')
        if (!row) return null
        const box = row.getBoundingClientRect()
        return { left: box.left, right: box.right, top: box.top, bottom: box.bottom }
      }))!
      const tabs = (await sm.page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-window-id] .window-tab')).map((node) => {
          const box = node.getBoundingClientRect()
          return { left: box.left, right: box.right, top: box.top, bottom: box.bottom }
        }),
      ))!

      await sm.beginTabDrag(editor.id, editor.tabs[0]!.id)
      await sm.moveWindowDrag(tabs[tabs.length - 1]!.right - 2, strip.bottom - 3)
      await sm.endWindowDrag()

      const after = await sm.windows()
      expect(after.map((group) => group.id)).toEqual(before.map((group) => group.id))
      const tabIds = before.find((group) => group.id === editor.id)!.tabs.map((tab) => tab.id)
      const reordered = after.find((group) => group.id === editor.id)!
      expect(reordered.tabs.map((tab) => tab.id)).toEqual([tabIds[1], tabIds[0]])
    } finally {
      await sm.dispose()
    }
  })

  test('落在本标签之后的原位时保持本标签激活', async ({ tmpDir }) => {
    const { root, workspace } = seedFiles(tmpDir)
    const sm = await StoryMakerApp.launch({
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
    })
    try {
      const editor = await launch(sm, 2, root)
      const [first, second] = editor.tabs
      const next = (await sm.page.locator(`.window-tab[data-tab-id="${second!.id}"]`).boundingBox())!
      await sm.beginTabDrag(editor.id, first!.id)
      await sm.moveWindowDrag(next.x + 4, next.y + next.height / 2)
      await sm.page.waitForTimeout(650)
      await sm.endWindowDrag()
      const group = (await sm.windowById(editor.id))!
      expect(group.tabs.map((tab) => tab.id)).toEqual([first!.id, second!.id])
      expect(group.activeTabId).toBe(first!.id)
      await sm.beginTabDrag(editor.id, first!.id)
      await sm.moveWindowDrag(next.x + next.width - 4, next.y + next.height / 2)
      await sm.endWindowDrag()
      await sm.page.waitForTimeout(650)
      const reordered = (await sm.windowById(editor.id))!
      expect(reordered.tabs.map((tab) => tab.id)).toEqual([second!.id, first!.id])
      expect(reordered.activeTabId).toBe(first!.id)
    } finally {
      await sm.dispose()
    }
  })
})
