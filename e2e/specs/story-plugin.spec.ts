import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'

const PYTHON = process.env.STORYMAKER_TEST_STORY_PYTHON ?? '/Users/v25bh145/Documents/storyDB/.venv/bin/python'
const hasPython = fs.existsSync(PYTHON)
const BUNDLED = path.resolve('resources/python/bin/python3')
const hasBundled = fs.existsSync(BUNDLED)

test.describe('story 插件', () => {
  test('没有 Python 时窗口给出可恢复的错误卡', async () => {
    // 仓库里跑过 prepare:python 之后，环境变量指错会退到内置运行时（这是对的）；
    // 用 NO_BUNDLED 关掉内置那份，才能测「一个都没有」的错误卡。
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
      await sm.command('story.open')
      const group = (await sm.windows({ typeId: 'story' }))[0]
      expect(group).toBeTruthy()

      const frame = sm.frame(group.id)
      await expect(frame.locator('.badge')).toHaveText('idle')
      await expect(frame.locator('.card-code')).toHaveText('E_STORY_PYTHON_NOT_FOUND')
      await expect(frame.locator('.card-hint')).toContainText('prepare:python')
      await expect(frame.locator('button', { hasText: '重试' })).toBeVisible()
    } finally {
      await sm.dispose()
    }
  })

  test('有 Python 时主模块能拉起守护进程并拿到健康报告', async () => {
    test.skip(!hasPython, `找不到测试用的 Python：${PYTHON}`)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-story-e2e-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: { STORYMAKER_STORY_PYTHON: PYTHON, STORYMAKER_STORY_SKIP_IMPORT: '1' },
    })
    try {
      // 开窗会预热守护进程；等状态徽章变 running（冷启动 1–5s）。
      await sm.command('story.open')
      const group = (await sm.windows({ typeId: 'story' }))[0]
      const frame = sm.frame(group.id)
      await expect(frame.locator('.badge')).toHaveText('running', { timeout: 30_000 })
      await expect(frame.locator('.ready')).toContainText('已就绪')

      const health = await sm.request<{ ok: boolean; schema: number }>('plugin:story', 'story.service.health')
      expect(health.ok).toBe(true)
      expect(health.schema).toBe(23)

      const stateFile = path.join(userDataDir, 'story', 'serve.json')
      const mode = fs.statSync(stateFile).mode & 0o777
      expect(mode).toBe(0o600)

      const snapshot = await sm.request<{ snapshot: { seq: number; jobs: unknown[] } }>(
        'plugin:story',
        'story.progress.snapshot',
      )
      expect(snapshot.snapshot.jobs).toEqual([])

      // 退出应用不能留孤儿：pid 必须消失，serve.json 必须被守护进程自己删掉。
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
    // 显式清空覆盖变量：开发者的 shell 里可能还留着它。
    const sm = await StoryMakerApp.launch({ userDataDir, env: { STORYMAKER_STORY_PYTHON: '' } })
    try {
      await sm.command('story.open')
      const group = (await sm.windows({ typeId: 'story' }))[0]
      const frame = sm.frame(group.id)
      await expect(frame.locator('.ready')).toContainText('已就绪', { timeout: 60_000 })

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
