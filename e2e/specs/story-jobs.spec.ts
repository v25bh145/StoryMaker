import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'

const PYTHON = process.env.STORYMAKER_TEST_STORY_PYTHON ?? '/Users/v25bh145/Documents/storyDB/.venv/bin/python'
const hasPython = fs.existsSync(PYTHON)
const V23 = '/Users/v25bh145/Documents/storyDB/example/ai短剧-示例/重生归来：嫁给煞神做靠山 1.db'

function copyDb(source: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-jobs-db-'))
  const file = path.join(dir, path.basename(source))
  fs.copyFileSync(source, file)
  return file
}

function stat(file: string): string {
  const info = fs.statSync(file)
  return `${info.size}:${info.mtimeMs}`
}

async function openStory(sm: StoryMakerApp) {
  await sm.command('story.open')
  const group = (await sm.windows({ typeId: 'story' }))[0]
  expect(group).toBeTruthy()
  const frame = sm.frame(group.id)
  await expect(frame.locator('.ready')).toContainText('已就绪', { timeout: 30_000 })
  await frame.locator('.rail-item').first().click()
  return frame
}

test.describe('story 任务条与发起', () => {
  test('假作业：任务条出进度，phase 与 call 都能看到，最后落终态', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const db = copyDb(V23)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-jobs-e2e-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: db,
        STORYMAKER_TEST_STORY_FAKE: '1',
      },
    })
    try {
      const frame = await openStory(sm)
      await sm.request('plugin:story', 'story.debug.fake', { steps: 10, sleep: 0.3 })

      // 底部任务条：假作业一出现就有 kind / phase / calls。
      await expect(frame.locator('.jobsbar')).toContainText('假作业', { timeout: 20_000 })
      await expect(frame.locator('.jobsbar')).toContainText('次调用', { timeout: 20_000 })

      await frame.locator('.tab', { hasText: '任务' }).click()
      const row = frame.locator('.job-row').first()
      await expect(row).toBeVisible({ timeout: 10_000 })
      await expect(row.locator('.job-phase')).toHaveText('fake', { timeout: 20_000 })
      await expect(row.locator('.job-progress')).toHaveText(/^\d+\/\d+$/, { timeout: 20_000 })
      await expect(row.locator('.job-calls')).toContainText('次调用', { timeout: 20_000 })

      await expect(row.locator('.job-state')).toHaveText('已完成', { timeout: 30_000 })
      await expect(frame.locator('.jobsbar')).toContainText('任务条：空闲', { timeout: 20_000 })
    } finally {
      await sm.close()
    }
  })

  test('取消：状态变已取消，库还是上次那份', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const db = copyDb(V23)
    const before = stat(db)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-jobs-cancel-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: db,
        STORYMAKER_TEST_STORY_FAKE: '1',
      },
    })
    try {
      const frame = await openStory(sm)
      await sm.request('plugin:story', 'story.debug.fake', { steps: 200, sleep: 0.1 })
      await frame.locator('.tab', { hasText: '任务' }).click()
      const row = frame.locator('.job-row').first()
      await expect(row.locator('.job-state')).toHaveText('进行中', { timeout: 20_000 })

      await row.locator('button.link', { hasText: '取消' }).click()
      await expect(row.locator('.job-state')).toHaveText(/取消中|已取消/, { timeout: 10_000 })
      await expect(row.locator('.job-state')).toHaveText('已取消', { timeout: 20_000 })
      // 假作业不写库：取消前后文件应当一模一样。
      expect(stat(db)).toBe(before)
    } finally {
      await sm.close()
    }
  })

  test('同库第二个写作业：E_JOB_BUSY 带在跑的 jobId', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const db = copyDb(V23)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-jobs-busy-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: db,
        STORYMAKER_TEST_STORY_FAKE: '1',
      },
    })
    try {
      await openStory(sm)
      const first = await sm.request<{ job: { id: string } }>('plugin:story', 'story.debug.fake', {
        steps: 120,
        sleep: 0.1,
      })
      expect(first.job.id).toBeTruthy()

      let busy: { code?: string; message?: string } | null = null
      try {
        await sm.request('plugin:story', 'story.debug.fake', { steps: 2, sleep: 0.01 })
      } catch (error) {
        busy = error as { code?: string; message?: string }
      }
      expect(busy?.code).toBe('E_JOB_BUSY')
      expect(busy?.message ?? '').toContain('已有作业在写')
    } finally {
      await sm.close()
    }
  })

  test('渲染产物：完成后打开第一集，再跑一次复用同一个 Markdown 标签', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const db = copyDb(V23)
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-jobs-out-'))
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-jobs-render-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYMAKER_TEST_STORY_DB: db,
        STORYMAKER_TEST_STORY_FAKE: '1',
      },
    })
    try {
      await openStory(sm)
      await sm.request('plugin:story', 'story.debug.fake', { steps: 2, sleep: 0.01, out_dir: outDir })

      await expect
        .poll(async () => (await sm.windows({ typeId: 'markdown' })).length, { timeout: 30_000 })
        .toBe(1)
      const opened = (await sm.windows({ typeId: 'markdown' }))[0]
      await expect(sm.frame(opened.id).locator('body')).toContainText('第01集', { timeout: 20_000 })

      // 同一份产物再跑一次：dedupeKey 命中，不再开第二个标签。
      await sm.request('plugin:story', 'story.debug.fake', { steps: 2, sleep: 0.01, out_dir: outDir })
      await sm.request('plugin:story', 'story.jobs.list')
      await expect
        .poll(async () => (await sm.windows({ typeId: 'markdown' })).length, { timeout: 20_000 })
        .toBe(1)
    } finally {
      await sm.close()
    }
  })
})
