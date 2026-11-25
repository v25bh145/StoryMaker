import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'

/**
 * 审阅编辑：只开三类（open_relation / unpaid_foreshadow / suspicious_kind），
 * 其余只读 + 定位。全部在临时副本上跑，`../storyDB/example/` 的文件一个字节都不能动。
 */

const EXAMPLE_DIR = '/Users/v25bh145/Documents/storyDB/example'
const V23 = path.join(EXAMPLE_DIR, 'ai短剧-示例', '重生归来：嫁给煞神做靠山 1.db')

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function sha256Tree(dir: string): string {
  const parts: string[] = []
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.db')) parts.push(`${path.relative(dir, full)}:${sha256(full)}`)
    }
  }
  walk(dir)
  return parts.sort().join('\n')
}

test.describe('story 审阅编辑', () => {
  test.skip(!fs.existsSync(V23), `没有 ${V23}`)

  test('三类可改，只读行可定位，示例库一个字节都没动', async () => {
    const before = sha256Tree(EXAMPLE_DIR)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-review-'))
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-review-db-'))
    const dbCopy = path.join(work, 'review.db')
    fs.copyFileSync(V23, dbCopy)
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON:
          process.env.STORYMAKER_TEST_STORY_PYTHON ?? '/Users/v25bh145/Documents/storyDB/.venv/bin/python',
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: dbCopy,
      },
    })
    try {
      await sm.request('plugin:story', 'story.openGraph', { path: dbCopy })
      const deadline = Date.now() + 20_000
      let frame
      while (Date.now() < deadline) {
        const groups = await sm.windows({ typeId: 'story-graph' })
        for (const group of groups) {
          for (const tab of group.tabs.filter((item) => item.typeId === 'story-graph')) {
            const candidate = sm.page.frames().find((item) => item.url().includes(`windowId=${tab.id}`))
            if (!candidate) continue
            if (await candidate.locator('.graph-canvas').count()) {
              await sm.command(`window.focus-tab:${tab.id}`)
              frame = candidate
              break
            }
          }
          if (frame) break
        }
        if (frame) break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      expect(frame).toBeTruthy()
      const pageFrame = frame!
      await expect(pageFrame.locator('.graph-canvas')).toBeVisible({ timeout: 30_000 })
      await pageFrame.locator('button', { hasText: '审阅' }).click()

      // ---- suspicious_kind：改成地点，改完这一行就从队列里消失
      const kindRow = pageFrame.locator('.review-row[data-issue="suspicious_kind"]').first()
      await expect(kindRow).toBeVisible({ timeout: 20_000 })
      const kindText = (await kindRow.locator('.row-main > span').innerText()).trim()
      const beforeRows = await pageFrame.locator('.review-row').count()
      await kindRow.locator('button.link', { hasText: '修改' }).click()
      const kindEditor = kindRow.locator('.review-editor')
      await kindEditor.locator('select').selectOption('location')
      await kindEditor.locator('button.primary').click()
      // 队列里可能还有同 issue 的其他行，所以按这条的 detail 文本断言它消失，并看总数 -1。
      await expect(pageFrame.locator('.review-row', { hasText: kindText })).toHaveCount(0, { timeout: 20_000 })
      await expect(pageFrame.locator('.review-row')).toHaveCount(beforeRows - 1, { timeout: 20_000 })

      // ---- open_relation：选一个结束 beat 保存后，这一行从队列里消失
      const relationRow = pageFrame.locator('.review-row[data-issue="open_relation"]').first()
      await relationRow.locator('button.link', { hasText: '修改' }).click()
      const relationEditor = relationRow.locator('.review-editor')
      const beatSelect = relationEditor.locator('select').first()
      await expect(beatSelect.locator('option')).not.toHaveCount(0, { timeout: 20_000 })
      const optionValues = await beatSelect.locator('option').evaluateAll((options) =>
        options.map((option) => (option as HTMLOptionElement).value).filter(Boolean),
      )
      await beatSelect.selectOption(optionValues[optionValues.length - 1])
      const relationText = (await relationRow.locator('.row-main > span').innerText()).trim()
      const relationRows = await pageFrame.locator('.review-row').count()
      await relationEditor.locator('button.primary').click()
      await expect(pageFrame.locator('.review-row', { hasText: relationText })).toHaveCount(0, { timeout: 20_000 })
      await expect(pageFrame.locator('.review-row')).toHaveCount(relationRows - 1, { timeout: 20_000 })

      // ---- 只读类：没有「修改」，但有「在库里定位」
      const readOnly = pageFrame.locator('.review-row[data-issue="missing_field"]').first()
      if ((await readOnly.count()) > 0) {
        await expect(readOnly.locator('button.link', { hasText: '修改' })).toHaveCount(0)
        await expect(readOnly.locator('button.link', { hasText: '打开详情' })).toHaveCount(1)
      }

      // ---- 整次重建入口在，文案写明缓存语义（点它会开原生文件框，e2e 不点）
      const rebuild = pageFrame.locator('button.chip.rebuild')
      await expect(rebuild).toHaveCount(1)
      await expect(rebuild).toHaveAttribute('title', /缓存/)

      expect(sha256Tree(EXAMPLE_DIR)).toBe(before)
    } finally {
      await sm.close()
    }
  })
})
