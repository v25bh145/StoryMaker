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


test('同一条边并排贴着两个窗口时，整条边线一起移动', async ({ tmpDir }) => {
  const root = path.join(tmpDir, 'work')
  fs.mkdirSync(root, { recursive: true })

  const workspace: WorkspaceSnapshot = {
    version: 2,
    zCounter: 3,
    focusedId: 'g1',
    presets: [],
    groups: [
      {
        id: 'g1',
        geometry: { x: 0, y: 0, width: 600, height: 600 },
        displayState: 'normal',
        z: 3,
        activeTabId: 'w1',
        tabs: [folderTab('w1', root)],
      },
      {
        id: 'g2',
        geometry: { x: 600, y: 0, width: 300, height: 250 },
        displayState: 'normal',
        z: 1,
        activeTabId: 'w2',
        tabs: [folderTab('w2', root)],
      },
      {
        id: 'g3',
        geometry: { x: 600, y: 300, width: 300, height: 300 },
        displayState: 'normal',
        z: 2,
        activeTabId: 'w3',
        tabs: [folderTab('w3', root)],
      },
    ],
  } as WorkspaceSnapshot

  const app = await launchSeeded(workspace)

  try {
    await app.waitForReady('g1')
    await app.waitForReady('g2')
    await app.waitForReady('g3')
    const before = await app.windows()
    const aBefore = before.find((group) => group.id === 'g2')!.geometry
    const bBefore = before.find((group) => group.id === 'g3')!.geometry

    // 在 B（g3）那一段上拖 C（g1）的东边，往右 40px。
    const handle = app.page.locator('[data-window-id="g1"] .resize-e')
    const box = await handle.boundingBox()
    if (!box) throw new Error('g1 的东侧缩放手柄不可见')
    const x = box.x + box.width / 2
    const y = box.y + box.height * 0.75
    await app.page.mouse.move(x, y)
    await app.page.mouse.down()
    await app.page.mouse.move(x + 40, y, { steps: 6 })
    await app.page.mouse.up()

    const after = await app.windows()
    // A（g2）虽然不在拖动点上，但也在同一条边线上：一起被推走、变窄。
    expect(after.find((group) => group.id === 'g2')!.geometry).toEqual({
      ...aBefore,
      x: 640,
      width: aBefore.width - 40,
    })
    // B（g3）同样跟着走：右边界不变，左边被推到 640。
    expect(after.find((group) => group.id === 'g3')!.geometry).toEqual({
      ...bBefore,
      x: 640,
      width: bBefore.width - 40,
    })
  } finally {
    await app.dispose()
  }
})

test('左侧两个窗口的竖边跟同一条线走，纵向不重叠也拉伸', async ({ tmpDir }) => {
  const root = path.join(tmpDir, 'work')
  fs.mkdirSync(root, { recursive: true })

  const workspace: WorkspaceSnapshot = {
    version: 2,
    zCounter: 3,
    focusedId: 'g1',
    presets: [],
    groups: [
      {
        id: 'g1',
        // C 在右，z 最高：西侧手柄不会被左边两个窗口盖住。
        geometry: { x: 400, y: 0, width: 600, height: 600 },
        displayState: 'normal',
        z: 3,
        activeTabId: 'w1',
        tabs: [folderTab('w1', root)],
      },
      {
        id: 'g2',
        // A 在上，和 B 隔着 350px，纵向完全不重叠。
        geometry: { x: 100, y: 0, width: 300, height: 100 },
        displayState: 'normal',
        z: 1,
        activeTabId: 'w2',
        tabs: [folderTab('w2', root)],
      },
      {
        id: 'g3',
        geometry: { x: 100, y: 450, width: 300, height: 150 },
        displayState: 'normal',
        z: 2,
        activeTabId: 'w3',
        tabs: [folderTab('w3', root)],
      },
    ],
  } as WorkspaceSnapshot

  const app = await launchSeeded(workspace)

  try {
    await app.waitForReady('g1')
    await app.waitForReady('g2')
    await app.waitForReady('g3')

    // 拖 B（g3）与 C（g1）共享的那条竖边，往左 40px。
    const handle = app.page.locator('[data-window-id="g1"] .resize-w')
    const box = await handle.boundingBox()
    if (!box) throw new Error('g1 的西侧缩放手柄不可见')
    const x = box.x + box.width / 2
    const y = box.y + box.height * 0.83
    await app.page.mouse.move(x, y)
    await app.page.mouse.down()
    await app.page.mouse.move(x - 40, y, { steps: 6 })
    await app.page.mouse.up()

    const after = await app.windows()
    // A 在另一边、且纵向不重叠，但右边缘在同一条线上：跟着被压窄（压到最小宽度 260）。
    expect(after.find((group) => group.id === 'g2')!.geometry).toEqual({
      x: 100,
      y: 0,
      width: 260,
      height: 300,
    })
    expect(after.find((group) => group.id === 'g3')!.geometry).toEqual({
      x: 100,
      y: 450,
      width: 260,
      height: 300,
    })
    expect(after.find((group) => group.id === 'g1')!.geometry).toEqual({
      x: 360,
      y: 0,
      width: 640,
      height: 600,
    })
  } finally {
    await app.dispose()
  }
})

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
      // 贴右、贴下的窗口撑到新边界。
      expect(g1.x + g1.width).toBe(desktop.width)
      expect(g1.y + g1.height).toBe(desktop.height)
      // 没贴边的窗口按比例挪位置（尺寸也按比例）。
      const sx = desktop.width / before.width
      const sy = desktop.height / before.height
      expect(Math.abs(g2.x - loose.x * sx)).toBeLessThanOrEqual(1)
      expect(Math.abs(g2.y - loose.y * sy)).toBeLessThanOrEqual(1)
      expect(Math.abs(g2.width - loose.width * sx)).toBeLessThanOrEqual(1)
    } finally {
      await app.dispose()
    }
  })

  test('换桌面尺寸：相邻的两个窗口仍贴着彼此，同时各自贴边', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'work')
    fs.mkdirSync(root, { recursive: true })
    const app = await launchSeeded(
      seed(root, { x: 40, y: 40, width: 400, height: 300 }, { x: 900, y: 500, width: 240, height: 200 }),
    )

    try {
      await app.waitForReady('g1')
      const before = await app.desktop()
      // B 在左：贴上下、不贴左；A 在右：贴右上下，左边贴着 B。
      const b = { x: 120, y: 0, width: 280, height: before.height }
      const a = { x: 400, y: 0, width: before.width - 400, height: before.height }
      await app.page.evaluate(
        (next) => {
          window.__sm!.applyGeometry('g1', next.b)
          window.__sm!.applyGeometry('g2', next.a)
        },
        { a, b },
      )

      await app.resizeMainWindow(before.width + 200, before.height + 120)
      await expect.poll(async () => (await app.desktop()).width).toBeGreaterThan(before.width)

      const desktop = await app.desktop()
      const gb = (await app.windowById('g1'))!.geometry
      const ga = (await app.windowById('g2'))!.geometry
      expect(ga.x + ga.width).toBe(desktop.width)
      expect(ga.y).toBe(0)
      expect(ga.y + ga.height).toBe(desktop.height)
      // A 的左边仍然等于 B 的右边：中间没有缝，且这条界线在屏幕里的比例不变。
      expect(gb.x + gb.width).toBe(ga.x)
      expect(Math.abs(ga.x - a.x * (desktop.width / before.width))).toBeLessThanOrEqual(1)
      expect(gb.y).toBe(0)
      expect(gb.y + gb.height).toBe(desktop.height)
    } finally {
      await app.dispose()
    }
  })
})

async function dragResize(
  app: StoryMakerApp,
  id: string,
  edge: 'e' | 'w' | 'n' | 's',
  dx: number,
  dy: number,
): Promise<void> {
  const handle = app.page.locator(`[data-window-id="${id}"] .resize-${edge}`)
  const box = await handle.boundingBox()
  if (!box) throw new Error(`窗口 ${id} 的 ${edge} 侧手柄不可见`)
  // 手柄骑在窗口边缘上，正中正好是边界线；往窗口内偏 2px 才稳定命中手柄。
  const x = box.x + box.width / 2 + (edge === 'e' ? -2 : edge === 'w' ? 2 : 0)
  const y = box.y + box.height / 2 + (edge === 's' ? -2 : edge === 'n' ? 2 : 0)
  await app.page.mouse.move(x, y)
  await app.page.mouse.down()
  await app.page.mouse.move(x + dx, y + dy, { steps: 6 })
  await app.page.mouse.up()
}

test('没有邻居的窗口也能从四条边拉伸', async ({ tmpDir }) => {
  const root = path.join(tmpDir, 'work')
  fs.mkdirSync(root, { recursive: true })

  const workspace: WorkspaceSnapshot = {
    version: 2,
    zCounter: 1,
    focusedId: 'g1',
    presets: [],
    groups: [
      {
        id: 'g1',
        geometry: { x: 80, y: 80, width: 420, height: 360 },
        displayState: 'normal',
        z: 1,
        activeTabId: 'w1',
        tabs: [folderTab('w1', root)],
      },
    ],
  } as WorkspaceSnapshot

  const app = await launchSeeded(workspace)

  try {
    await app.waitForReady('g1')
    const before = (await app.windows())[0]!.geometry

    await dragResize(app, 'g1', 'e', 120, 0)
    const east = (await app.windows())[0]!.geometry
    expect(east.width).toBe(before.width + 120)
    expect(east.height).toBe(before.height)

    await dragResize(app, 'g1', 's', 0, 80)
    const south = (await app.windows())[0]!.geometry
    expect(south.height).toBe(before.height + 80)

    await dragResize(app, 'g1', 'w', 60, 0)
    const west = (await app.windows())[0]!.geometry
    expect(west.x).toBe(before.x + 60)
    expect(west.width).toBe(east.width - 60)

    await dragResize(app, 'g1', 'n', 0, 40)
    const north = (await app.windows())[0]!.geometry
    expect(north.y).toBe(before.y + 40)
    expect(north.height).toBe(south.height - 40)
  } finally {
    await app.dispose()
  }
})
