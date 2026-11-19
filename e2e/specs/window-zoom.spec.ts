import fs from 'node:fs'
import path from 'node:path'

import { expect, test, StoryMakerApp, type WorkspaceSnapshot } from '../support/fixtures'

/** 双击点（相对标题栏左上角，避开标题文字与右侧按钮）。 */
const TITLE_POINT = { x: 30, y: 17 }

const folderTab = (root: string) => ({
  id: 'w1',
  typeId: 'folder',
  pluginId: 'folder',
  title: '文件夹',
  dedupeKey: null,
  sessionState: { stateVersion: 1, roots: [root], expanded: {}, selected: null, showHidden: false },
})

const editorTab = (filePath: string) => ({
  id: 'w2',
  typeId: 'editor',
  pluginId: 'editor',
  title: 'zoom.txt',
  dedupeKey: `file:${filePath}`,
  sessionState: { stateVersion: 1, filePath },
})

function seed(
  root: string,
  filePath: string,
  folderRect: { x: number; y: number; width: number; height: number },
  editorRect: { x: number; y: number; width: number; height: number },
  folderOnTop: boolean,
): WorkspaceSnapshot {
  return {
    version: 2,
    zCounter: 2,
    focusedId: folderOnTop ? 'g1' : 'g2',
    presets: [],
    groups: [
      {
        id: 'g1',
        geometry: folderRect,
        displayState: 'normal',
        z: folderOnTop ? 2 : 1,
        activeTabId: 'w1',
        tabs: [folderTab(root)],
      },
      {
        id: 'g2',
        geometry: editorRect,
        displayState: 'normal',
        z: folderOnTop ? 1 : 2,
        activeTabId: 'w2',
        tabs: [editorTab(filePath)],
      },
    ],
  } as WorkspaceSnapshot
}

async function launchSeeded(workspace: WorkspaceSnapshot): Promise<StoryMakerApp> {
  return StoryMakerApp.launch({
    prepare: (userDataDir) =>
      fs.writeFileSync(path.join(userDataDir, 'workspace.json'), JSON.stringify(workspace), 'utf8'),
  })
}

async function doubleClickTitlebar(sm: StoryMakerApp, id: string): Promise<void> {
  await sm.page.locator(`[data-window-id="${id}"] .window-titlebar`).dblclick({ position: TITLE_POINT })
}

test.describe('双击标题栏铺开窗口', () => {
  test('没有别的窗口时铺满桌面，但仍算普通窗口', async ({ tmpDir }) => {
    const folderRect = { x: 40, y: 40, width: 420, height: 640 }
    const sm = await launchSeeded({
      version: 2,
      zCounter: 1,
      focusedId: 'g1',
      presets: [],
      groups: [
        {
          id: 'g1',
          geometry: folderRect,
          displayState: 'normal',
          z: 1,
          activeTabId: 'w1',
          tabs: [folderTab(tmpDir)],
        },
      ],
    } as WorkspaceSnapshot)
    try {
      const desktop = await sm.desktop()
      await doubleClickTitlebar(sm, 'g1')
      await expect.poll(async () => (await sm.windowById('g1'))?.geometry).toEqual({
        x: 0,
        y: 0,
        width: desktop.width,
        height: desktop.height,
      })
      const after = await sm.windowById('g1')
      expect(after?.displayState).toBe('normal')
    } finally {
      await sm.dispose()
    }
  })

  test('与别的窗口重叠、但双击点在背景上时，只铺到那块空白', async ({ tmpDir }) => {
    const file = path.join(tmpDir, 'zoom.txt')
    fs.writeFileSync(file, 'zoom', 'utf8')
    const sm = await launchSeeded(
      seed(
        tmpDir,
        file,
        { x: 40, y: 40, width: 420, height: 640 },
        { x: 368, y: 28, width: 700, height: 560 },
        true,
      ),
    )
    try {
      const desktop = await sm.desktop()
      await sm.waitForReady('g1')
      await doubleClickTitlebar(sm, 'g1')
      // 编辑器挡在右边，双击点所在的那条横带只能铺到编辑器左边缘。
      await expect.poll(async () => (await sm.windowById('g1'))?.geometry).toEqual({
        x: 0,
        y: 0,
        width: 368,
        height: desktop.height,
      })
      expect((await sm.windowById('g1'))?.displayState).toBe('normal')
    } finally {
      await sm.dispose()
    }
  })

  test('双击点正下方压着别的窗口时铺满整个桌面并置顶', async ({ tmpDir }) => {
    const file = path.join(tmpDir, 'cover.txt')
    fs.writeFileSync(file, 'cover', 'utf8')
    const sm = await launchSeeded(
      seed(
        tmpDir,
        file,
        { x: 40, y: 40, width: 420, height: 640 },
        { x: 20, y: 20, width: 700, height: 600 },
        true,
      ),
    )
    try {
      const desktop = await sm.desktop()
      await sm.waitForReady('g1')
      await doubleClickTitlebar(sm, 'g1')
      await expect.poll(async () => (await sm.windowById('g1'))?.geometry).toEqual({
        x: 0,
        y: 0,
        width: desktop.width,
        height: desktop.height,
      })
      const after = await sm.windowById('g1')
      expect(after?.displayState).toBe('maximized')
      expect(after?.focused).toBe(true)
    } finally {
      await sm.dispose()
    }
  })

  test('双击标签本身不铺开窗口，双击标题栏空白处才铺开', async ({ sm, tmpDir }) => {
    const first = path.join(tmpDir, 'one.txt')
    const second = path.join(tmpDir, 'two.txt')
    fs.writeFileSync(first, 'one', 'utf8')
    fs.writeFileSync(second, 'two', 'utf8')
    const editor = await sm.openEditor(first)
    await sm.openEditor(second)
    const before = (await sm.windowById(editor.id))!.geometry
    expect((await sm.windowById(editor.id))!.tabs.length).toBe(2)

    await sm.page.locator('.window-tab').first().dblclick()
    await sm.page.waitForTimeout(200)
    expect((await sm.windowById(editor.id))!.geometry).toEqual(before)

    await doubleClickTitlebar(sm, editor.id)
    await expect
      .poll(async () => (await sm.windowById(editor.id))?.geometry)
      .not.toEqual(before)
  })

  test('最大化之后双击标题栏回到原尺寸', async ({ sm }) => {
    const [folder] = await sm.windows()
    const before = folder!.geometry
    await sm.command('app.maximizeFocusedWindow')
    await expect
      .poll(async () => (await sm.windowById(folder!.id))?.displayState)
      .toBe('maximized')

    await doubleClickTitlebar(sm, folder!.id)
    await expect
      .poll(async () => (await sm.windowById(folder!.id))?.displayState)
      .toBe('normal')
    expect((await sm.windowById(folder!.id))!.geometry).toEqual(before)
  })
})
