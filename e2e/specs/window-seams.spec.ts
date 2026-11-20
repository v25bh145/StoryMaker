import fs from 'node:fs'
import path from 'node:path'

import { expect, test, StoryMakerApp, type WorkspaceSnapshot } from '../support/fixtures'

const folderTab = (id: string, root: string) => ({
  id,
  typeId: 'folder',
  pluginId: 'folder',
  title: '文件夹',
  dedupeKey: null,
  sessionState: { stateVersion: 1, roots: [root], expanded: {}, selected: null, showHidden: false },
})

function seed(
  root: string,
  left: { x: number; y: number; width: number; height: number },
  right: { x: number; y: number; width: number; height: number },
): WorkspaceSnapshot {
  return {
    version: 2,
    zCounter: 2,
    focusedId: 'g1',
    presets: [],
    groups: [
      {
        id: 'g1',
        geometry: left,
        displayState: 'normal',
        // g1 在上面：它的东侧缩放手柄正好压在两窗边界上，被盖住就点不到。
        z: 2,
        activeTabId: 'w1',
        tabs: [folderTab('w1', root)],
      },
      {
        id: 'g2',
        geometry: right,
        displayState: 'normal',
        z: 1,
        activeTabId: 'w2',
        tabs: [folderTab('w2', root)],
      },
    ],
  } as WorkspaceSnapshot
}

async function launchSeeded(workspace: WorkspaceSnapshot): Promise<StoryMakerApp> {
  return StoryMakerApp.launch({
    prepare: (dir) =>
      fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace), 'utf8'),
  })
}

async function doubleClickTitlebar(sm: StoryMakerApp, id: string): Promise<void> {
  const titlebar = sm.page.locator(`[data-window-id="${id}"] .window-titlebar`)
  const box = await titlebar.boundingBox()
  if (!box) throw new Error(`窗口 ${id} 的标题栏不可见`)
  await sm.page.mouse.dblclick(box.x + 30, box.y + box.height / 2)
}

test.describe('贴合的分隔线与联动拉伸', () => {
  test('贴在一起时画缝，分开后缝消失', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'work')
    fs.mkdirSync(root, { recursive: true })

    const app = await launchSeeded(
      seed(
        root,
        { x: 0, y: 0, width: 400, height: 320 },
        { x: 400, y: 0, width: 300, height: 320 },
      ),
    )

    try {
      await app.waitForReady('g1')
      await app.waitForReady('g2')

      // 左边窗口在贴合处画东侧的缝，右边窗口画西侧的缝。
      await expect(app.page.locator('[data-window-id="g1"] .window-seam-e')).toHaveCount(1)
      await expect(app.page.locator('[data-window-id="g2"] .window-seam-w')).toHaveCount(1)

      // 把右边那扇拖走，两条缝都该消失。
      await app.dragWindowTo('g2', 900, 500)
      await expect(app.page.locator('[data-window-id="g1"] .window-seam-e')).toHaveCount(0)
      await expect(app.page.locator('[data-window-id="g2"] .window-seam-w')).toHaveCount(0)
    } finally {
      await app.dispose()
    }
  })

  test('拉贴合边时两个窗口一起变', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'work')
    fs.mkdirSync(root, { recursive: true })

    const app = await launchSeeded(
      seed(
        root,
        { x: 0, y: 0, width: 400, height: 320 },
        { x: 400, y: 0, width: 300, height: 320 },
      ),
    )

    try {
      await app.waitForReady('g1')
      await app.waitForReady('g2')

      await app.resizeWindowBy('g1', 'e', 60, 0)

      // folder 的最小宽度是 260：邻居最多让到 260，所以共享边停在 440 而不是 460。
      await expect
        .poll(async () => (await app.windowById('g1'))?.geometry.width)
        .toBe(440)
      await expect
        .poll(async () => (await app.windowById('g2'))?.geometry.x)
        .toBe(440)
      await expect
        .poll(async () => (await app.windowById('g2'))?.geometry.width)
        .toBe(260)

      // 缝还在：两边仍然贴着。
      await expect(app.page.locator('[data-window-id="g1"] .window-seam-e')).toHaveCount(1)
    } finally {
      await app.dispose()
    }
  })

  test('双击铺开后再双击回到铺开前', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'work')
    fs.mkdirSync(root, { recursive: true })

    const before = { x: 40, y: 40, width: 420, height: 320 }
    const app = await launchSeeded(
      seed(root, before, { x: 900, y: 500, width: 240, height: 200 }),
    )

    try {
      await app.waitForReady('g1')
      await app.waitForReady('g2')

      await doubleClickTitlebar(app, 'g1')
      await expect.poll(async () => (await app.windowById('g1'))?.geometry.width).not.toBe(420)

      // 再双击一次：回到双击前的几何。
      await doubleClickTitlebar(app, 'g1')
      await expect.poll(async () => (await app.windowById('g1'))?.geometry).toEqual(before)
    } finally {
      await app.dispose()
    }
  })

  test('换桌面尺寸后，贴着边的窗口仍贴着边', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'work')
    fs.mkdirSync(root, { recursive: true })
    const app = await launchSeeded(
      seed(root, { x: 40, y: 40, width: 400, height: 300 }, { x: 900, y: 500, width: 240, height: 200 }),
    )

    try {
      await app.waitForReady('g1')
      const before = await app.desktop()
      const flush = { x: before.width - 400, y: before.height - 300, width: 400, height: 300 }
      const loose = { x: 120, y: 90, width: 300, height: 220 }
      await app.page.evaluate(
        (next) => {
          window.__sm!.applyGeometry('g1', next.flush)
          window.__sm!.applyGeometry('g2', next.loose)
        },
        { flush, loose },
      )

      await app.resizeMainWindow(before.width + 160, before.height + 100)
      await expect.poll(async () => (await app.desktop()).width).toBeGreaterThan(before.width)

      const desktop = await app.desktop()
      const g1 = (await app.windowById('g1'))!.geometry
      const g2 = (await app.windowById('g2'))!.geometry
      // 贴右、贴下的窗口跟着新边界走；没贴边的原地不动。
      expect(g1.x + g1.width).toBe(desktop.width)
      expect(g1.y + g1.height).toBe(desktop.height)
      expect(g2.x).toBe(loose.x)
      expect(g2.y).toBe(loose.y)
    } finally {
      await app.dispose()
    }
  })
})
