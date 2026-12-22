import fs from 'node:fs'
import path from 'node:path'
import type { NativeMenuItem } from '@storymaker/manifest'
import { expect, folderWorkspace, StoryMakerApp, repoRoot, test } from '../support/fixtures'

const findMenu = (items: NativeMenuItem[], label: string): NativeMenuItem | undefined =>
  items.find((item) => item.label === label && item.submenu)

const presetsMenu = (items: NativeMenuItem[]): NativeMenuItem[] => {
  const windowMenu = findMenu(items, '窗口')
  const presets = windowMenu?.submenu ? findMenu(windowMenu.submenu, '预设') : undefined
  return presets?.submenu ?? []
}

/** 「预设」下面直接用名字列出来（分隔线与保存项没有子菜单）。 */
const presetNames = (items: NativeMenuItem[]): string[] =>
  presetsMenu(items)
    .filter((item) => item.submenu)
    .map((item) => item.label ?? '')

test.describe('布局预设', () => {
  test('保存、应用、重命名、覆盖、删除，重启后还在', async () => {
    // 弹窗脚本依次消费：应用先取消、再应用，覆盖确认，删除先取消再确认。
    const sm = await StoryMakerApp.launch({
      env: { STORYMAKER_TEST_CONFIRM: '0,1,1,0,1' },
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(folderWorkspace({ roots: [] }))),
    })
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

      // 预设直接列在「预设」下面，不再套一层「展示所有预设」。
      await expect.poll(async () => presetNames(await sm.menuTemplate())).toEqual(['布局 1'])
      const actions = findMenu(presetsMenu(await sm.menuTemplate()), '布局 1')!.submenu!
      expect(actions.map((item) => item.id ?? item.type)).toEqual([
        `preset.apply:${presetId}`,
        `preset.overwrite:${presetId}`,
        'separator',
        `preset.delete:${presetId}`,
      ])
      expect(actions[3]!.label).toBe('删除预设…')
      expect(presetsMenu(await sm.menuTemplate()).at(-1)).toMatchObject({
        id: 'preset.save',
        label: '保存为新预设…',
      })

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
      await expect.poll(async () => presetNames(await sm.menuTemplate())).toEqual(['工作布局'])

      // 覆盖为当前：再开一个编辑器窗口后覆盖，预设变成两组。
      await sm.createWindow({
        typeId: 'editor',
        params: { filePath: path.join(repoRoot, 'docs/specs/SPEC.md') },
      })
      await expect.poll(async () => (await sm.windows()).length).toBe(2)
      await sm.command(`preset.overwrite:${presetId}`)
      await sm.saveNow()
      expect(sm.readWorkspace()!.presets[0]!.groups).toHaveLength(2)

      // 删除要二次确认：先取消（预设还在），再确认（菜单与文件里都没了）。
      await sm.command(`preset.delete:${presetId}`)
      await expect.poll(async () => presetNames(await sm.menuTemplate())).toEqual(['工作布局'])
      await sm.command(`preset.delete:${presetId}`)
      await expect.poll(async () => presetNames(await sm.menuTemplate())).toEqual([])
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
      await expect.poll(async () => presetNames(await sm.menuTemplate())).toEqual(['布局 1'])
      expect(sm.readWorkspace()!.presets).toHaveLength(1)
    } finally {
      await sm.dispose()
    }
  })

  test('预设不存窗口内部信息，应用时沿用当前窗口的', async ({ tmpDir }) => {
    const rootA = path.join(tmpDir, 'a')
    const rootB = path.join(tmpDir, 'b')
    fs.mkdirSync(rootA)
    fs.mkdirSync(rootB)
    const seed = folderWorkspace({ roots: [rootA], expanded: { [rootA]: true } })
    const sm = await StoryMakerApp.launch({
      env: { STORYMAKER_TEST_CONFIRM: '1', STORYMAKER_TEST_FOLDERS: rootB },
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(seed), 'utf8'),
    })
    try {
      await sm.waitForReady('g1')

      const saving = sm.command('preset.save')
      await expect
        .poll(async () => sm.page.evaluate(() => window.__sm!.store.getState().prompt?.title))
        .toBe('保存为新预设')
      await sm.page.evaluate(() => window.__sm!.resolvePrompt('布局 1'))
      await saving
      await sm.saveNow()
      const preset = sm.readWorkspace()!.presets[0]!
      expect(preset.groups[0]!.tabs[0]!.sessionState).toBeNull()

      // 让当前窗口的内部信息变一下：再加一个根目录。
      await sm.frame('g1').locator('.tool-button[title^="添加文件夹"]').click()
      await expect
        .poll(async () => sm.frame('g1').locator('.toolbar-count').innerText())
        .toBe('2 个位置')
      const rootsNow = () =>
        sm.page.evaluate(() => {
          const tab = Object.values(window.__sm!.store.getState().tabs).find((item) => item.typeId === 'folder')
          return (tab?.sessionState as { roots?: string[] } | null)?.roots ?? []
        })
      await expect.poll(async () => (await rootsNow()).length).toBe(2)

      await sm.command(`preset.apply:${preset.id}`)
      await expect.poll(async () => (await rootsNow()).length).toBe(2)
      expect(await rootsNow()).toEqual([rootA, rootB])
    } finally {
      await sm.dispose()
    }
  })
})
