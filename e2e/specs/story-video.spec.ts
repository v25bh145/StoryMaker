import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'

/**
 * 视频链路。
 *
 * 真视频（P1 台词、P4 视觉）要 GLM 与 DeepSeek 的密钥，CI 里没有，所以这里走
 * storyDB 的 `STORYDB_FAKE_VIDEO=1`：阶段名与结果形状和真链路一致，但不读视频、
 * 不调模型。真跑的验收留给配了密钥的机器（见票 11 的备注）。
 */

const PYTHON = process.env.STORYMAKER_TEST_STORY_PYTHON ?? '/Users/v25bh145/Documents/storyDB/.venv/bin/python'
const V23 = '/Users/v25bh145/Documents/storyDB/example/ai短剧-示例/重生归来：嫁给煞神做靠山 1.db'
const PHASES = ['probe', 'dialogue', 'shots', 'keyframes', 'vision', 'scenes', 'beats', 'entities', 'persist']

function sandbox(): { userDataDir: string; work: string } {
  return {
    userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-video-')),
    work: fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-video-work-')),
  }
}

async function waitJob(sm: StoryMakerApp, id: string, timeoutMs = 60_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const payload = (await sm.request('plugin:story', 'story.jobs.list')) as {
      jobs?: Array<Record<string, unknown>>
    }
    const job = (payload.jobs ?? []).find((item) => item.id === id)
    if (job && ['succeeded', 'failed', 'cancelled'].includes(String(job.state))) return job
    await sm.page.waitForTimeout(300)
  }
  throw new Error(`作业 ${id} 没有在 ${timeoutMs}ms 内结束`)
}

test.describe('story 视频链路', () => {
  test.skip(!fs.existsSync(PYTHON), `找不到测试用的 Python：${PYTHON}`)

  test('没配 GLM：建作业前就拒 E_VLM_KEY，不拉起 worker', async () => {
    const { userDataDir, work } = sandbox()
    const dbPath = path.join(work, 'video.db')
    const video = path.join(work, 'clip.mp4')
    fs.writeFileSync(video, 'not-a-real-video')
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        GLM_API_KEY: '',
        STORYDB_GLM_KEY_FILE: path.join(work, 'missing-glm.key'),
        HOME: userDataDir,
        STORYDB_FAKE_VIDEO: '1',
      },
    })
    try {
      await sm.command('story.open')
      const window = (await sm.windows({ typeId: 'story' }))[0]
      await expect(sm.frame(window.id).locator('.ready')).toContainText('已就绪', { timeout: 30_000 })

      const failure = await sm
        .request('plugin:story', 'story.video.start', { kind: 'build_video', dbPath, source: video })
        .then(() => null)
        .catch((error: unknown) => error as { code?: string; message?: string })
      expect(failure).not.toBeNull()
      expect(failure?.code).toBe('E_VLM_KEY')
      expect(failure?.message ?? '').toMatch(/GLM/)
      expect(fs.existsSync(dbPath)).toBe(false)

      const jobs = (await sm.request('plugin:story', 'story.jobs.list')) as { jobs?: unknown[] }
      expect(jobs.jobs ?? []).toHaveLength(0)
      const jobsDir = path.join(userDataDir, 'story', 'jobs')
      const spawned = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).filter((name) => name.endsWith('.jsonl')) : []
      expect(spawned).toEqual([])
    } finally {
      await sm.close()
    }
  })

  test('配了 GLM：视频作业走完九个阶段，结果里的场景/镜头数与追加写入数都看得见', async () => {
    const { userDataDir, work } = sandbox()
    const dbPath = path.join(work, 'video.db')
    const video = path.join(work, 'clip.mp4')
    fs.writeFileSync(video, 'not-a-real-video')
    // 库里得先有「一本项目」才会渲染任务页；用示例库的副本占位（假视频作业不碰它）。
    fs.copyFileSync(V23, dbPath)
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        GLM_API_KEY: 'e2e-fake-glm-key',
        STORYDB_FAKE_VIDEO: '1',
        STORYMAKER_TEST_STORY_DB: dbPath,
        HOME: userDataDir,
      },
    })
    try {
      // 密钥走设置页（用户的正常路径）：设置一变，守护进程会用新 env 重起。
      await sm.request('plugin:story', 'story.settings.set', { glmKey: 'e2e-fake-glm-key' })
      await sm.command('story.open')
      const window = (await sm.windows({ typeId: 'story' }))[0]
      const frame = sm.frame(window.id)
      await expect(frame.locator('.ready')).toContainText('已就绪', { timeout: 30_000 })
      await expect(frame.locator('.muted.small').filter({ hasText: 'ffmpeg' })).toContainText('✓', { timeout: 20_000 })
      await frame.locator('.rail-item').first().click()
      await expect(frame.locator('.stat').first()).toBeVisible({ timeout: 30_000 })

      const created = (await sm.request('plugin:story', 'story.video.start', {
        kind: 'build_video',
        dbPath,
        source: video,
        args: { sleep: 0.01 },
      })) as { job?: { id?: string } }
      const jobId = created.job?.id
      expect(jobId).toBeTruthy()

      const job = await waitJob(sm, String(jobId))
      expect(job.state).toBe('succeeded')
      const result = (job.result ?? {}) as Record<string, unknown>
      expect(result.scenes).toBe(12)
      expect(result.shots).toBe(48)

      const eventsFile = path.join(userDataDir, 'story', 'jobs', `${jobId}.jsonl`)
      const lines = fs
        .readFileSync(eventsFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { type?: string; stage?: string })
      const phases = new Set(lines.filter((line) => line.type === 'phase').map((line) => line.stage))
      for (const phase of PHASES) expect(phases.has(phase), `缺少阶段 ${phase}`).toBe(true)

      const taskTab = frame.locator('.tab', { hasText: '任务' })
      await taskTab.click()
      const row = frame.locator(`#job-${jobId}`)
      await expect(row).toBeVisible({ timeout: 20_000 })
      await expect(row.locator('.job-result')).toContainText('场景 12', { timeout: 20_000 })
      await expect(row.locator('.job-result')).toContainText('镜头 48')

      const added = (await sm.request('plugin:story', 'story.video.start', {
        kind: 'video_add_episode',
        dbPath,
        source: path.join(work, 'ep2.mp4'),
        draftId: 1,
        args: { sleep: 0.01 },
      })) as { job?: { id?: string } }
      const addedJob = await waitJob(sm, String(added.job?.id))
      expect(addedJob.state).toBe('succeeded')
      const applied = ((addedJob.result ?? {}) as { applied?: Record<string, number> }).applied ?? {}
      expect(applied.T3_2_scene).toBe(12)
      await expect(frame.locator(`#job-${added.job?.id}`).locator('.job-result')).toContainText('T3_2_scene 12', {
        timeout: 20_000,
      })
    } finally {
      await sm.close()
    }
  })
})
