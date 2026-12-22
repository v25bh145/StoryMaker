import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, repoRoot, StoryMakerApp } from '../support/fixtures'
import { storyTestPython as PYTHON } from '../support/story-runtime'
import { test } from '../support/story'

let currentDb: string
test.beforeAll(async ({ storyDbs }) => {
  if (storyDbs) currentDb = storyDbs.current
})

/**
 * 视频链路。
 *
 * 真视频（P1 台词、P4 视觉）要 GLM 与 DeepSeek 的密钥，CI 里没有，所以这里走
 * storyDB 的 `STORYDB_FAKE_VIDEO=1`：阶段名与结果形状和真链路一致，但不读视频、
 * 不调模型。真跑的验收留给配了密钥的机器（见票 11 的备注）。
 */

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

  test('没配 VLM：建作业前就拒 E_VLM_KEY，不拉起 worker', async () => {
    const { userDataDir, work } = sandbox()
    const dbPath = path.join(work, 'video.db')
    const video = path.join(work, 'clip.mp4')
    fs.writeFileSync(video, 'not-a-real-video')
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        GLM_API_KEY: 'ignored-legacy-key',
        HOME: userDataDir,
        STORYDB_FAKE_VIDEO: '1',
      },
    })
    try {
      await sm.request('plugin:story', 'story.service.ensure')

      const failure = await sm
        .request('plugin:story', 'story.video.start', { kind: 'build_video', dbPath, source: video })
        .then(() => null)
        .catch((error: unknown) => error as { code?: string; message?: string })
      expect(failure).not.toBeNull()
      expect(failure?.code).toBe('E_VLM_KEY')
      expect(failure?.message ?? '').toMatch(/VLM/)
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

  test('配了 VLM：视频作业走完九个阶段，结果里的场景/镜头数与追加写入数都看得见', async () => {
    const { userDataDir, work } = sandbox()
    const dbPath = path.join(work, 'video.db')
    const video = path.join(work, 'clip.mp4')
    fs.writeFileSync(video, 'not-a-real-video')
    // 库里得先有「一本项目」才会渲染任务页；用示例库的副本占位（假视频作业不碰它）。
    fs.copyFileSync(currentDb, dbPath)
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: PYTHON,
        STORYMAKER_STORY_SKIP_IMPORT: '1',
        STORYDB_FAKE_VIDEO: '1',
        STORYMAKER_TEST_STORY_DB: dbPath,
        STORYMAKER_TEST_OPEN_FILE: video,
        HOME: userDataDir,
      },
    })
    try {
      // 使用设置页提供每个任务的模型配置。
      await sm.request('plugin:story', 'story.settings.set', { vlm: { key: 'e2e-fake-vlm-key', baseUrl: 'https://model.example/v1', model: 'vision-test' } })
      await sm.request('plugin:story', 'story.service.ensure')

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

      const { groupId } = await sm.request<{ groupId: string }>('plugin:story', 'story.openGraph', { path: dbPath })
      const graph = sm.frame(groupId)
      await graph.getByRole('button', { name: '创作助手', exact: true }).click()
      await graph.getByRole('textbox', { name: '创作提示' }).fill('#追加新视频作为新章节')
      await graph.getByRole('button', { name: '追加新视频作为新章节 任务', exact: true }).click()
      await graph.getByLabel('稿件').selectOption('1')
      await graph.getByRole('button', { name: '提交任务', exact: true }).click()
      await expect(graph.getByText('任务已完成')).toBeVisible()
      const { jobs } = await sm.request<{ jobs: Array<{ id: string; kind: string }> }>('plugin:story', 'story.jobs.list')
      const added = jobs.find((item) => item.kind === 'video_add_episode')
      expect(added).toBeDefined()
      const addedJob = await waitJob(sm, added!.id)
      expect(addedJob.state).toBe('succeeded')
      const applied = ((addedJob.result ?? {}) as { applied?: Record<string, number> }).applied ?? {}
      expect(applied.T3_2_scene).toBe(12)
    } finally {
      await sm.close()
    }
  })
})

test('新建故事库的视频导入遇到持续限流时保留重试入口', async ({ tmpDir }) => {
  const bundled = path.join(repoRoot, 'resources', 'python', 'bin', 'ffmpeg')
  const ffmpeg = fs.existsSync(bundled) ? bundled : 'ffmpeg'
  test.skip(!fs.existsSync(PYTHON) || spawnSync(ffmpeg, ['-version']).status !== 0, '需要 StoryDB 测试环境与 ffmpeg')
  const source = path.join(tmpDir, 'clip.mp4')
  const output = path.join(tmpDir, 'video.db')
  execFileSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x120:r=24:d=2', '-c:v', 'libx264', source])
  fs.writeFileSync(path.join(tmpDir, 'clip.srt'), '1\n00:00:00,000 --> 00:00:01,500\n台词测试。\n')

  let calls = 0
  const model = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      calls++
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: '1305' } }))
    })
  })
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = model.address() as { port: number }
    const sm = await StoryMakerApp.launch({ env: {
      STORYMAKER_STORY_PYTHON: PYTHON,
      STORYMAKER_STORY_SKIP_IMPORT: '1',
      STORYMAKER_TEST_OPEN_FILE: source,
      STORYMAKER_TEST_SAVE_FILE: output,
      PATH: [ffmpeg === bundled ? path.dirname(bundled) : '', process.env.PATH].filter(Boolean).join(path.delimiter),
    } })
    try {
      const config = { key: 'test-key', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'vision-test' }
      await sm.request('plugin:story', 'story.settings.set', { llm: config, vlm: config })
      await sm.command('window.show:story-new')
      const [group] = await sm.windows({ typeId: 'story-new' })
      await sm.waitForReady(group!.id)
      const frame = sm.frame(group!.id)
      await frame.getByRole('button', { name: '导入视频', exact: true }).click()
      await frame.getByRole('button', { name: '选择源文件…' }).click()
      await frame.getByRole('button', { name: '保存位置…' }).click()
      await frame.getByRole('button', { name: '创建故事库', exact: true }).click()
      await expect(frame.getByText(/秒后串行重试/)).toBeVisible({ timeout: 20_000 })
      await expect(frame.getByRole('status')).toContainText('视觉模型 vision-test 持续限流', { timeout: 30_000 })
      await expect(frame.getByRole('button', { name: '重试导入视频' })).toBeEnabled()
      await expect(frame.getByRole('button', { name: '打开故事库' })).toHaveCount(0)
      expect(calls).toBe(4)
      expect(fs.existsSync(output)).toBe(false)
      await frame.getByRole('button', { name: '打开模型设置' }).click()
      await expect.poll(async () => (await sm.windows({ typeId: 'story-settings' })).length).toBe(1)
    } finally { await sm.dispose() }
  } finally { model.close() }
})
