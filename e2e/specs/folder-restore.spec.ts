import fs from 'node:fs'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'

test.describe('folder 会话恢复', () => {
  test('重启后已展开的文件夹直接列出子项，不需要折叠再展开', async ({ tmpDir }) => {
    fs.mkdirSync(path.join(tmpDir, 'sub'))
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'a')
    fs.writeFileSync(path.join(tmpDir, 'sub', 'inner.txt'), 'inner')

    const sm = await StoryMakerApp.launch({ env: { STORYMAKER_TEST_FOLDERS: tmpDir } })
    try {
      await sm.waitForReady('g1')
      const frame = sm.frame('g1')

      // 加根目录：folder 自动展开根，列出 a.txt 与 sub
      await frame.locator('.tool-button').first().click()
      await expect(frame.locator('.tree-row[title="' + tmpDir + '"]')).toBeVisible()
      await expect(frame.locator('.tree-row[title="' + path.join(tmpDir, 'a.txt') + '"]')).toHaveCount(1)

      // 展开子目录 sub
      await frame.locator('.tree-row[title="' + path.join(tmpDir, 'sub') + '"]').click()
      await expect(frame.locator('.tree-row[title="' + path.join(tmpDir, 'sub', 'inner.txt') + '"]')).toHaveCount(1)

      await expect
        .poll(async () => {
          const state = (await sm.snapshot()).groups.flatMap((group) => group.tabs)
            .find((tab) => tab.typeId === 'folder')?.sessionState as
            | { roots?: string[]; expanded?: Record<string, boolean> }
            | null
          return state?.expanded?.[path.join(tmpDir, 'sub')] ?? null
        })
        .toBe(true)
      await sm.saveNow()

      // 重启后：根与 sub 都是「已展开」，子项应直接列出来
      await sm.restart()
      await sm.waitForReady('g1')
      const restored = sm.frame('g1')
      await expect(restored.locator('.tree-row[title="' + path.join(tmpDir, 'a.txt') + '"]')).toHaveCount(1)
      await expect(restored.locator('.tree-row[title="' + path.join(tmpDir, 'sub', 'inner.txt') + '"]')).toHaveCount(1)
    } finally {
      await sm.dispose()
    }
  })
})
