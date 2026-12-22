import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { expect, test, StoryMakerApp, type WorkspaceSnapshot } from '../support/fixtures'

/** 上次保存时的桌面比现在大：模拟「全屏里关闭、窗口模式重开」。 */
const SAVED_DESKTOP = { width: 1600, height: 1000 }

function seedDesktop(): WorkspaceSnapshot {
  return {
    version: 2,
    desktop: SAVED_DESKTOP,
    zCounter: 1,
    focusedId: 'g1',
    presets: [],
    groups: [
      {
        id: 'g1',
        // 右下角贴边；整块布局按比例搬回小桌面后，这两条边仍应贴着。
        geometry: { x: 800, y: 300, width: 800, height: 700 },
        displayState: 'normal',
        z: 1,
        activeTabId: 'w1',
        tabs: [
          {
            id: 'w1',
            typeId: 'folder',
            pluginId: 'folder',
            title: '文件夹',
            dedupeKey: null,
            sessionState: {
              stateVersion: 1,
              roots: [],
              expanded: {},
              selected: null,
              showHidden: false,
            },
          },
        ],
      },
    ],
  }
}

test('全屏关闭后在更小的桌面重开：贴边的窗口仍贴着边', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-restore-root-'))
  const workspace = seedDesktop()
  const app = await StoryMakerApp.launch({
    prepare: (userDataDir) => {
      fs.writeFileSync(
        path.join(userDataDir, 'workspace.json'),
        `${JSON.stringify(workspace, null, 2)}\n`,
      )
    },
  })
  try {
    // 桌面尺寸就是渲染页的视口；用它当比例尺，避免把测试绑死在某个窗口大小上。
    const desktop = await app.page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      height: document.documentElement.clientHeight,
    }))
    expect(desktop.width).toBeLessThan(SAVED_DESKTOP.width)
    expect(desktop.height).toBeLessThan(SAVED_DESKTOP.height)

    const groups = await app.windows()
    const g1 = groups.find((group) => group.id === 'g1')
    expect(g1).toBeTruthy()
    const geometry = g1!.geometry
    // 右边贴住桌面右边、下边贴住桌面下边（按比例缩放后最多差一两像素）。
    expect(Math.abs(geometry.x + geometry.width - desktop.width)).toBeLessThanOrEqual(2)
    expect(Math.abs(geometry.y + geometry.height - desktop.height)).toBeLessThanOrEqual(2)
    // 窗口完整落在桌面里，没有因为 clamp 被挤出屏幕。
    expect(geometry.x).toBeGreaterThanOrEqual(0)
    expect(geometry.y).toBeGreaterThanOrEqual(0)
    expect(geometry.width).toBeLessThanOrEqual(desktop.width)
    expect(geometry.height).toBeLessThanOrEqual(desktop.height)
    expect(fs.existsSync(root)).toBe(true)
  } finally {
    await app.close()
  }
})
