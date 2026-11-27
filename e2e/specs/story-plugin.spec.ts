import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'

const PYTHON = process.env.STORYMAKER_TEST_STORY_PYTHON ?? '/Users/v25bh145/Documents/storyDB/.venv/bin/python'
const hasPython = fs.existsSync(PYTHON)
const BUNDLED = path.resolve('resources/python/bin/python3')
const hasBundled = fs.existsSync(BUNDLED)

test.describe('story 插件服务', () => {
  test('没有 Python 时 ensure 返回可恢复错误', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-e2e-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_STORY_PYTHON: '/definitely/not/here/python',
        STORYMAKER_STORY_NO_BUNDLED: '1',
        STORYMAKER_STORY_SKIP_IMPORT: '1',
      },
    })
    try {
      const failure = await sm
        .request('plugin:story', 'story.service.ensure')
        .then(() => null)
        .catch((error: unknown) => error as { code?: string; message?: string })
      expect(failure).not.toBeNull()
      expect(failure?.code).toBe('E_STORY_PYTHON_NOT_FOUND')
    } finally {
      await sm.dispose()
    }
  })

  test('有 Python 时拉起守护进程并拿到健康报告', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-e2e-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
    })
    try {
      const ensured = await sm.request<{ ok: boolean; health: { schema: number } }>('plugin:story', 'story.service.ensure')
      expect(ensured.ok).toBe(true)
      expect(ensured.health.schema).toBe(25)

      const health = await sm.request<{ ok: boolean; schema: number }>('plugin:story', 'story.service.health')
      expect(health.ok).toBe(true)
      expect(health.schema).toBe(25)

      const stateFile = path.join(userDataDir, 'story', 'serve.json')
      const mode = fs.statSync(stateFile).mode & 0o777
      expect(mode).toBe(0o600)

      const snapshot = await sm.request<{ snapshot: { seq: number; jobs: unknown[] } }>('plugin:story', 'story.progress.snapshot')
      expect(snapshot.snapshot.jobs).toEqual([])

      const { pid } = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { pid: number }
      expect(pid).toBeGreaterThan(0)
      await sm.close()
      let alive = true
      try {
        process.kill(pid, 0)
      } catch {
        alive = false
      }
      expect(alive).toBe(false)
      expect(fs.existsSync(stateFile)).toBe(false)
    } finally {
      await sm.dispose()
    }
  })

  test('不设环境变量时用仓库里的内置运行时', async () => {
    test.skip(!hasBundled, `没有内置运行时：先跑 node scripts/prepare-python.mjs --download`)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-e2e-'))
    const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: '' } })
    try {
      await sm.request('plugin:story', 'story.service.ensure')
      const status = (await sm.request('plugin:story', 'story.service.status')) as {
        python: { source?: string; command?: string }
        status: { state: string }
      }
      expect(status.python.source).toBe('bundled')
      expect(status.python.command).toBe(BUNDLED)
      expect(status.status.state).toBe('running')
    } finally {
      await sm.dispose()
    }
  })
})
