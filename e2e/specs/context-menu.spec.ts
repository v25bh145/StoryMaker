import fs from 'node:fs'
import path from 'node:path'
import { expect, test, StoryMakerApp, type WorkspaceSnapshot } from '../support/fixtures'

/** 预置一个 folder 窗口，根目录里放一个文本文件。 */
function seedWorkspace(root: string): WorkspaceSnapshot {
  return {
    version: 1,
    zCounter: 1,
    focusedId: 'w1',
    windows: [
      {
        id: 'w1',
        typeId: 'folder',
        pluginId: 'folder',
        title: '文件夹',
        geometry: { x: 40, y: 40, width: 420, height: 640 },
        displayState: 'normal',
        z: 1,
        dedupeKey: null,
        sessionState: { stateVersion: 1, roots: [root], expanded: { [root]: true }, selected: null, showHidden: false },
      },
    ],
  }
}

/** 在桌面右下角的空白处右键，弹出桌面作用域菜单。 */
async function rightClickDesktop(sm: StoryMakerApp): Promise<void> {
  const desktop = await sm.desktop()
  await sm.page.mouse.click(desktop.width - 60, desktop.height - 60, { button: 'right' })
  await expect(sm.page.locator('.context-menu')).toBeVisible()
}

test.describe('右键菜单', () => {
  test('点窗口标题栏就收起，且这一次点击不会开始拖动', async ({ sm }) => {
    const folder = (await sm.windows({ typeId: 'folder' }))[0]!
    const before = (await sm.windowById(folder.id))!

    await rightClickDesktop(sm)
    await sm.page.mouse.click(before.geometry.x + 60, before.geometry.y + 16)

    await expect(sm.page.locator('.context-menu')).toHaveCount(0)
    // 遮罩吃掉了这次按下：标题栏没有进入拖动，几何原样
    expect((await sm.windowById(folder.id))!.geometry).toEqual(before.geometry)
    // 后续点击恢复正常
    await sm.page.mouse.click(before.geometry.x + 120, before.geometry.y + 16)
    expect((await sm.windowById(folder.id))!.geometry).toEqual(before.geometry)
  })

  test('点插件 iframe 里的内容也收起，且不穿透到下面的界面', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'work')
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, 'note.txt'), 'note')

    const sm = await StoryMakerApp.launch({
      prepare: (userDataDir) => {
        fs.writeFileSync(
          path.join(userDataDir, 'workspace.json'),
          JSON.stringify(seedWorkspace(root)),
          'utf8',
        )
      },
    })
    try {
      const folder = (await sm.windows({ typeId: 'folder' }))[0]!
      const geometry = (await sm.windowById(folder.id))!.geometry
      await expect(sm.frame(folder.id).getByText('note.txt')).toBeVisible()

      await rightClickDesktop(sm)
      // 落在 iframe 正文区域（这段坐标原本会点中树里的行）
      await sm.page.mouse.click(geometry.x + 80, geometry.y + 120)

      await expect(sm.page.locator('.context-menu')).toHaveCount(0)
      // 点击被遮罩吃掉，没有穿透去打开编辑窗口
      expect((await sm.windows()).length).toBe(1)

      // 菜单收起之后，同一处点击恢复作用：点文件能正常打开 editor
      await sm.frame(folder.id).getByText('note.txt').click()
      await expect
        .poll(async () => (await sm.windows({ typeId: 'editor' })).length)
        .toBe(1)
    } finally {
      await sm.dispose()
    }
  })

  test('菜单项本身仍然可点：添加文件夹后菜单收起、根目录出现', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'picked')
    fs.mkdirSync(root)

    const sm = await StoryMakerApp.launch({
      env: { STORYMAKER_TEST_FOLDERS: root },
    })
    try {
      const folder = (await sm.windows({ typeId: 'folder' }))[0]!
      await sm.waitForReady(folder.id)
      const frame = sm.frame(folder.id)

      await rightClickDesktop(sm)
      await expect(sm.page.locator('.context-menu')).toContainText('添加文件夹…')
      await sm.page.locator('.context-menu .context-item', { hasText: '添加文件夹…' }).click()

      await expect(sm.page.locator('.context-menu')).toHaveCount(0)
      await expect(frame.locator('.toolbar-count')).toHaveText('1 个位置')
    } finally {
      await sm.dispose()
    }
  })

  test('贴着右下角右键，菜单被夹回视口内', async ({ sm }) => {
    const desktop = await sm.desktop()
    await sm.page.mouse.click(desktop.width - 6, desktop.height - 6, { button: 'right' })

    const menu = sm.page.locator('.context-menu')
    await expect(menu).toBeVisible()
    const box = (await menu.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(desktop.width)
    expect(box.y + box.height).toBeLessThanOrEqual(desktop.height)
  })

  test('按 Esc 也能收起', async ({ sm }) => {
    await rightClickDesktop(sm)
    await sm.page.keyboard.press('Escape')
    await expect(sm.page.locator('.context-menu')).toHaveCount(0)
  })
})
