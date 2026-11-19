import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'
import { StoryMakerApp } from '../support/driver'

/**
 * 回归：用户在原生选择器里翻目录可能要很久。
 * 这条用例让 dialog.openFolder 故意晚 6 秒返回（超过总线 5 秒默认超时），
 * 根目录仍然要出现、且不能出现「添加失败」。
 */
test('选目录超过 5 秒也不超时，根目录照样加进来', async ({ tmpDir }) => {
  const root = path.join(tmpDir, 'picked')
  fs.mkdirSync(root)

  const app = await StoryMakerApp.launch({
    env: {
      STORYMAKER_TEST_FOLDERS: root,
      STORYMAKER_TEST_DIALOG_DELAY_MS: '6000',
    },
  })
  try {
    const [group] = await app.windows()
    await app.waitForReady(group.id)
    const frame = app.frame(group.id)
    await expect(frame.locator('.toolbar-count')).toHaveText('0 个位置')

    await frame.locator('.tool-button').first().click()

    await expect(frame.locator('.toolbar-count')).toHaveText('1 个位置', { timeout: 20_000 })
    await expect(frame.locator('.tree-row[title="' + root + '"]')).toHaveCount(1)
    await expect(app.page.locator('.toast-error')).toHaveCount(0)
  } finally {
    await app.dispose()
  }
})
