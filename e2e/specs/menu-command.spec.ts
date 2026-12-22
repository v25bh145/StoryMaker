import { expect, test } from '../support/fixtures'

test.describe('菜单命令', () => {
  test('命令经 command.execute 走 main 端点：最大化 / 还原聚焦窗口', async ({ sm }) => {
    const [folder] = await sm.windows()
    const before = folder.geometry
    const desktop = await sm.desktop()

    await sm.command('app.maximizeFocusedWindow')
    await expect
      .poll(async () => (await sm.windowById(folder.id))!.displayState, { message: '窗口没有最大化' })
      .toBe('maximized')

    const maximized = (await sm.windowById(folder.id))!
    // 最大化铺满整个桌面，不再留 8px 边距。
    expect(maximized.geometry).toEqual({
      x: 0,
      y: 0,
      width: desktop.width,
      height: desktop.height,
    })

    await sm.command('app.maximizeFocusedWindow')
    await expect.poll(async () => (await sm.windowById(folder.id))!.displayState).toBe('normal')
    expect((await sm.windowById(folder.id))!.geometry).toEqual(before)
  })

  test('未注册的命令不抛错，只在界面上提示', async ({ sm }) => {
    await sm.command('app.doesNotExist')
    // dispatchCommand 把「命令未注册」变成 toast，总线本身仍然是成功返回
    const toast = await sm.page.evaluate(() => window.__sm!.store.getState().toast)
    expect(toast).not.toBeNull()
    expect(String(toast!.message)).toContain('命令未注册')
  })
})
