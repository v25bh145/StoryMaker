import path from 'node:path'
import type { NativeMenuItem } from '@storymaker/manifest'
import { expect, StoryMakerApp, repoRoot, test } from '../support/fixtures'

const findMenu = (items: NativeMenuItem[], label: string): NativeMenuItem | undefined =>
  items.find((item) => item.label === label && item.submenu)

const presetsMenu = (items: NativeMenuItem[]): NativeMenuItem[] => {
  const windowMenu = findMenu(items, '窗口')
  const presets = windowMenu?.submenu ? findMenu(windowMenu.submenu, '预设') : undefined
  return presets?.submenu ?? []
}

const browseMenu = (items: NativeMenuItem[]): NativeMenuItem[] =>
  findMenu(presetsMenu(items), '展示所有预设')?.submenu ?? []

const saveMenu = (items: NativeMenuItem[]): NativeMenuItem[] =>
  findMenu(presetsMenu(items), '保存新预设')?.submenu ?? []

test.describe('布局预设', () => {
  test('保存、应用、重命名、覆盖、删除，重启后还在', async () => {
    // 弹窗脚本依次消费：应用时先取消、再应用，覆盖时确认，最后删除时确认。
    const sm = await StoryMakerApp.launch({ env: { STORYMAKER_TEST_CONFIRM: '0,1,1,1' } })
    try {
      const folder = (await sm.windows())[0]!
      const saving = sm.command('preset.save')
      await expect
        .poll(async () => sm.page.evaluate(() => window.__sm!.store.getState().prompt?.title))
        .toBe('保存为新预设')
      await sm.page.evaluate(() => window.__sm!.resolvePrompt('布局 1'))
      await saving
      await sm.saveNow()
      const presetId = sm.readWorkspace()!.presets[0]!.id
      expect(sm.readWorkspace()!.presets[0]!.name).toBe('布局 1')
      expect(sm.readWorkspace()!.presets[0]!.groups.map((group) => group.id)).toEqual([folder.id])

      await expect
        .poll(async () => browseMenu(await sm.menuTemplate()).map((item) => item.label))
        .toContain('布局 1')
      const actions = findMenu(browseMenu(await sm.menuTemplate()), '布局 1')!.submenu!
      expect(actions.map((item) => item.label)).toEqual(['进入预设', '用当前布局覆盖'])
      expect(actions.map((item) => item.id)).toEqual([
        `preset.apply:${presetId}`,
        `preset.overwrite:${presetId}`,
      ])
      // 保存新预设那一段：另存一项；有预设时再按名字列一份可直接覆盖的清单。
      expect(saveMenu(await sm.menuTemplate())[0]).toMatchObject({ id: 'preset.save' })

      // 打开第二个窗口，布局变成两组。
      await sm.createWindow({
        typeId: 'editor',
        params: { filePath: path.join(repoRoot, 'README.md') },
      })
      await expect.poll(async () => (await sm.windows()).length).toBe(2)

      // 取消应用：两组都还在。
      await sm.command(`preset.apply:${presetId}`)
      expect((await sm.windows()).length).toBe(2)

      // 确认应用：回到预设里的一组分 folder；组与标签 id 重新分配、几何照抄。
      await sm.command(`preset.apply:${presetId}`)
      await expect.poll(async () => (await sm.windows()).length).toBe(1)
      const applied = (await sm.windows())[0]!
      expect(applied.tabs.map((tab) => tab.typeId)).toEqual(['folder'])
      expect(applied.geometry).toEqual(folder.geometry)

      // 重命名：走输入弹窗。
      const renaming = sm.command(`preset.rename:${presetId}`)
      await expect
        .poll(async () => sm.page.evaluate(() => window.__sm!.store.getState().prompt?.title))
        .toBe('重命名布局')
      await sm.page.evaluate(() => window.__sm!.resolvePrompt('工作布局'))
      await renaming
      await sm.saveNow()
      expect(sm.readWorkspace()!.presets[0]!.name).toBe('工作布局')
      await expect
        .poll(async () => browseMenu(await sm.menuTemplate()).map((item) => item.label))
        .toContain('工作布局')

      // 覆盖为当前：再开一个编辑器窗口后覆盖，预设变成两组。
      await sm.createWindow({
        typeId: 'editor',
        params: { filePath: path.join(repoRoot, 'docs/specs/SPEC.md') },
      })
      await expect.poll(async () => (await sm.windows()).length).toBe(2)
      await sm.command(`preset.overwrite:${presetId}`)
      await sm.saveNow()
      expect(sm.readWorkspace()!.presets[0]!.groups).toHaveLength(2)

      // 删除：确认后从菜单与文件里消失。
      await sm.command(`preset.delete:${presetId}`)
      await expect.poll(async () => browseMenu(await sm.menuTemplate()).length).toBe(0)
      await sm.saveNow()
      expect(sm.readWorkspace()!.presets).toHaveLength(0)

      // 再存一份，重启后确认预设跟工作区一起留下来。
      const savingAgain = sm.command('preset.save')
      await expect
        .poll(async () => sm.page.evaluate(() => window.__sm!.store.getState().prompt?.title))
        .toBe('保存为新预设')
      await sm.page.evaluate(() => window.__sm!.resolvePrompt('布局 1'))
      await savingAgain
      await sm.saveNow()
      expect(sm.readWorkspace()!.presets.map((preset) => preset.name)).toEqual(['布局 1'])
      await sm.restart()
      await expect
        .poll(async () => browseMenu(await sm.menuTemplate()).map((item) => item.label))
        .toContain('布局 1')
      expect(sm.readWorkspace()!.presets).toHaveLength(1)
    } finally {
      await sm.dispose()
    }
  })
})
