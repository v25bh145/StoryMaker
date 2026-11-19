import { expect, test } from '../support/fixtures'

test.describe('拖拽移动', () => {
  test('拖标题栏移动窗口：几何随拖动变化、尺寸不变、并写回会话', async ({ sm }) => {
    const [folder] = await sm.windows()
    const before = folder.geometry

    await sm.dragWindow(folder.id, 72, 48)

    await expect
      .poll(async () => (await sm.windowById(folder.id))!.geometry.x, { message: '窗口没有被拖动' })
      .not.toBe(before.x)

    const after = (await sm.windowById(folder.id))!
    // 吸附会把落点拉到 8px 网格线上，所以只断言方向和量级，不断言像素。
    expect(after.geometry.x - before.x).toBeGreaterThan(40)
    expect(after.geometry.x - before.x).toBeLessThan(120)
    expect(after.geometry.y - before.y).toBeGreaterThan(20)
    expect(after.geometry.y - before.y).toBeLessThan(100)
    expect(after.geometry.width).toBe(before.width)
    expect(after.geometry.height).toBe(before.height)

    // 拖动结束后不该留下参考线
    const guides = await sm.page.evaluate(() => window.__sm!.store.getState().guides)
    expect(guides).toEqual([])

    await sm.saveNow()
    expect(sm.readWorkspace()!.windows[0].geometry).toEqual(after.geometry)
  })

  test('拖出桌面时被夹回可用区域', async ({ sm }) => {
    const [folder] = await sm.windows()
    const desktop = await sm.desktop()

    await sm.dragWindow(folder.id, desktop.width * 2, desktop.height * 2)
    await expect
      .poll(async () => (await sm.windowById(folder.id))!.geometry.x)
      .toBeGreaterThan(desktop.width - folder.geometry.width - 24)

    const after = (await sm.windowById(folder.id))!
    expect(after.geometry.x).toBeGreaterThanOrEqual(0)
    expect(after.geometry.y).toBeGreaterThanOrEqual(0)
    expect(after.geometry.x + after.geometry.width).toBeLessThanOrEqual(desktop.width + 1)
    expect(after.geometry.y + after.geometry.height).toBeLessThanOrEqual(desktop.height + 1)
  })
})
