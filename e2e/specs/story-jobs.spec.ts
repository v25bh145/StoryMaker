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

async function job(sm: StoryMakerApp, id: string): Promise<Record<string, unknown> | undefined> {
  const payload = (await sm.request('plugin:story', 'story.jobs.list')) as { jobs?: Array<Record<string, unknown>> }
  return (payload.jobs ?? []).find((item) => item.id === id)
}

test.describe('story 任务 API', () => {
  test('假作业：phase/progress 可见，最终落终态', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const db = copyDb(V23)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-jobs-e2e-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_STORY_DB: db, STORYMAKER_TEST_STORY_FAKE: '1' },
    })
    try {
      await sm.request('plugin:story', 'story.service.ensure')
      const created = (await sm.request<{ job: { id: string } }>('plugin:story', 'story.debug.fake', { steps: 6, sleep: 0.1 })) as { job: { id: string } }
      await expect.poll(async () => String((await job(sm, created.job.id))?.state), { timeout: 30_000 }).toBe('succeeded')
      const done = await job(sm, created.job.id)
      expect(done?.phase).toBeTruthy()
      expect(done?.progress).toBeTruthy()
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
      env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_STORY_DB: db, STORYMAKER_TEST_STORY_FAKE: '1' },
    })
    try {
      await sm.request('plugin:story', 'story.service.ensure')
      const created = (await sm.request<{ job: { id: string } }>('plugin:story', 'story.debug.fake', { steps: 200, sleep: 0.1 })) as { job: { id: string } }
      await expect.poll(async () => String((await job(sm, created.job.id))?.state), { timeout: 20_000 }).toMatch(/queued|running/)
      await sm.request('plugin:story', 'story.jobs.cancel', { jobId: created.job.id })
      await expect.poll(async () => String((await job(sm, created.job.id))?.state), { timeout: 30_000 }).toBe('cancelled')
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
      env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_STORY_DB: db, STORYMAKER_TEST_STORY_FAKE: '1' },
    })
    try {
      await sm.request('plugin:story', 'story.service.ensure')
      const first = (await sm.request<{ job: { id: string } }>('plugin:story', 'story.debug.fake', { steps: 120, sleep: 0.1 })) as { job: { id: string } }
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
      env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1', STORYMAKER_TEST_STORY_DB: db, STORYMAKER_TEST_STORY_FAKE: '1' },
    })
    try {
      await sm.request('plugin:story', 'story.service.ensure')
      await sm.request('plugin:story', 'story.debug.fake', { steps: 2, sleep: 0.01, out_dir: outDir })
      await expect.poll(async () => (await sm.windows({ typeId: 'markdown' })).length, { timeout: 30_000 }).toBe(1)
      const opened = (await sm.windows({ typeId: 'markdown' }))[0]
      await expect(sm.frame(opened.id).locator('body')).toContainText('第01集', { timeout: 20_000 })
      await sm.request('plugin:story', 'story.debug.fake', { steps: 2, sleep: 0.01, out_dir: outDir })
      await sm.request('plugin:story', 'story.jobs.list')
      await expect.poll(async () => (await sm.windows({ typeId: 'markdown' })).length, { timeout: 20_000 }).toBe(1)
    } finally {
      await sm.close()
    }
  })
})
