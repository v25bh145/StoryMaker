import { afterAll, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { StoryService } = require('../lib/service.js') as {
  StoryService: new (options: Record<string, unknown>) => {
    ensure: () => Promise<unknown>
    stop: (budget?: number) => Promise<void>
    status: () => { state: string; port: number; restarts: number }
    child: { pid: number; kill: (signal: string) => boolean } | null
  }
}

const PYTHON = process.env.STORYMAKER_TEST_STORY_PYTHON ?? '/Users/v25bh145/Documents/storyDB/.venv/bin/python'
const available = existsSync(PYTHON)

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function waitFor(predicate: () => boolean, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('waitFor 超时')
}

describe.skipIf(!available)('真守护进程（集成）', () => {
  it(
    '起得来、serve.json 是 0600、被 kill 后自动重启、stop 后不留孤儿',
    async () => {
      const stateDir = await mkdtemp(path.join(tmpdir(), 'story-plugin-'))
      dirs.push(stateDir)
      const story = new StoryService({
        python: { command: PYTHON, args: [], version: '3.13.3' },
        stateDir,
        env: { ...process.env, STORYDB_LOG_LEVEL: '2' },
        healthTimeoutMs: 20_000,
        pollMs: 100,
        restartDelays: [200, 400, 800],
      })

      await story.ensure()
      expect(story.status().state).toBe('running')
      const firstPid = story.child?.pid
      expect(firstPid).toBeGreaterThan(0)

      const stateFile = path.join(stateDir, 'serve.json')
      const mode = (await stat(stateFile)).mode & 0o777
      expect(mode).toBe(0o600)
      const payload = JSON.parse(await readFile(stateFile, 'utf8'))
      expect(payload.port).toBe(story.status().port)

      // 手动 kill：重启策略接管，端口可能变化但必须回到 running。
      story.child?.kill('SIGTERM')
      await waitFor(() => story.status().restarts >= 1 && story.status().state === 'running', 25_000)
      const secondPid = story.child?.pid
      expect(secondPid).toBeGreaterThan(0)

      await story.stop()
      expect(story.status().state).toBe('stopped')
      for (const pid of [firstPid, secondPid]) {
        let alive = true
        try {
          process.kill(pid as number, 0)
        } catch {
          alive = false
        }
        expect(alive).toBe(false)
      }
      await expect(readFile(stateFile, 'utf8')).rejects.toThrow()
    },
    60_000,
  )
})
