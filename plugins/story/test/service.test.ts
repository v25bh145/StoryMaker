import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const require = createRequire(import.meta.url)
const { StoryService, DISPOSE_BUDGET_MS } = require('../lib/service.js') as {
  StoryService: new (options: Record<string, unknown>) => {
    ensure: () => Promise<{ health: () => Promise<unknown> }>
    stop: (budget?: number) => Promise<void>
    status: () => { state: string; port: number; restarts: number; error: { code: string } | null }
  }
  DISPOSE_BUDGET_MS: number
}

const STATE = { pid: 4242, port: 4567, token: 'tok-abc', version: '0.3.0', schema: 23 }
const STATE_DIR = '/tmp/story-state'

let counter = 0

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = 9000 + (counter += 1)
  killed: string[] = []
  exitOnKill = true
  kill(signal: string) {
    this.killed.push(signal)
    if (this.exitOnKill) this.emit('exit', null, signal)
    return true
  }
}

function world() {
  const state = {
    ready: false,
    neverReady: false,
    healthy: true,
    spawnFailure: null as Error | null,
    spawned: [] as FakeChild[],
    spawnCalls: [] as { command: string; args: string[] }[],
    shutdownCalls: 0,
    logs: [] as string[],
    readStateCalls: 0,
  }

  const spawn = (command: string, args: string[]) => {
    state.spawnCalls.push({ command, args })
    if (state.spawnFailure) throw state.spawnFailure
    const child = new FakeChild()
    state.spawned.push(child)
    if (!state.neverReady) {
      setTimeout(() => {
        state.ready = true
      }, 5)
    }
    return child
  }

  const readState = async () => {
    state.readStateCalls += 1
    if (!state.ready) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return { ...STATE }
  }

  const clientFactory = () => ({
    health: async () => {
      if (!state.healthy) throw new Error('unhealthy')
      return { ok: true }
    },
    shutdown: async () => {
      state.shutdownCalls += 1
      return { ok: true }
    },
  })

  function service(overrides: Record<string, unknown> = {}) {
    return new StoryService({
      python: { command: '/fake/python', args: [], version: '3.13.0' },
      stateDir: STATE_DIR,
      env: { PATH: '/bin' },
      log: (line: string) => state.logs.push(String(line)),
      sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: Date.now,
      spawn,
      readState,
      clientFactory,
      healthTimeoutMs: 150,
      pollMs: 5,
      restartDelays: [10, 10, 10],
      ...overrides,
    })
  }

  return { state, service }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor 超时')
}

describe('StoryService 启动路径', () => {
  it('serve.json 探得通就复用，不再 spawn', async () => {
    const { state, service } = world()
    state.ready = true
    const story = service()
    const client = await story.ensure()
    expect(client).toBeTruthy()
    expect(state.spawnCalls).toHaveLength(0)
    expect(story.status()).toMatchObject({ state: 'running', port: 4567, restarts: 0 })
  })

  it('没有实例就 spawn，参数指向 storydb.serve', async () => {
    const { state, service } = world()
    const story = service()
    const client = await story.ensure()
    expect(client).toBeTruthy()
    expect(state.spawnCalls[0].command).toBe('/fake/python')
    expect(state.spawnCalls[0].args).toEqual(['-m', 'storydb.serve', '--port', '0', '--state-dir', STATE_DIR])
    expect(story.status()).toMatchObject({ state: 'running', port: 4567 })
  })

  it('并发 ensure 只启动一次', async () => {
    const { state, service } = world()
    const story = service()
    const [first, second] = await Promise.all([story.ensure(), story.ensure()])
    expect(first).toBe(second)
    expect(state.spawnCalls).toHaveLength(1)
  })

  it('等到超时也没就绪 → E_STORY_SERVE_START，并带上 stderr 尾巴', async () => {
    const { state, service } = world()
    state.neverReady = true
    const story = service()
    const pending: Promise<unknown> = story.ensure().catch((error: unknown) => error)
    await new Promise((resolve) => setTimeout(resolve, 20))
    state.spawned[0].stderr.write('Traceback: boom\n')
    const error = (await pending) as { code: string; details?: { stderr?: string[] } }
    expect(error).toMatchObject({ code: 'E_STORY_SERVE_START' })
    expect(error.details?.stderr?.join('\n')).toContain('boom')
    expect(story.status().state).toBe('failed')
    await story.stop(50)
  })

  it('进程启动后立刻退出 → 立刻报错而不是等满超时', async () => {
    const { state, service } = world()
    state.neverReady = true
    const story = service()
    const pending = story.ensure().catch((caught: unknown) => caught)
    await waitFor(() => state.spawned.length === 1)
    state.spawned[0].emit('exit', 1, null)
    const error = (await pending) as {
      code: string
      message: string
    }
    expect(error.code).toBe('E_STORY_SERVE_START')
    expect(error.message).toContain('立刻退出')
    await story.stop(50)
  })
})

describe('StoryService 重启与退出', () => {
  it('意外退出后自动重启，restarts 计数 +1', async () => {
    const { state, service } = world()
    const story = service()
    await story.ensure()
    state.spawned[0].emit('exit', 1, null)
    expect(story.status().state).toBe('restarting')
    await waitFor(() => story.status().state === 'running')
    expect(state.spawnCalls).toHaveLength(2)
    expect(story.status().restarts).toBe(1)
  })

  it('连续三次起不来 → state=down、E_STORY_SERVE_DOWN，再 ensure 可恢复', async () => {
    const { state, service } = world()
    const story = service()
    await story.ensure()
    state.spawnFailure = new Error('boom')
    state.spawned[0].emit('exit', 1, null)
    await waitFor(() => story.status().state === 'down')
    expect(story.status().error?.code).toBe('E_STORY_SERVE_DOWN')

    state.spawnFailure = null
    const client = await story.ensure()
    expect(client).toBeTruthy()
    expect(story.status()).toMatchObject({ state: 'running', restarts: 0 })
  })

  it('stop 先 shutdown 再确保进程消失，状态变 stopped', async () => {
    const { state, service } = world()
    const story = service()
    await story.ensure()
    const child = state.spawned[0]
    await story.stop(DISPOSE_BUDGET_MS)
    expect(state.shutdownCalls).toBe(1)
    expect(story.status().state).toBe('stopped')
    expect(child.killed.length).toBeLessThanOrEqual(1)
  })

  it('进程不退时才升级到 SIGKILL', async () => {
    const { state, service } = world()
    const story = service()
    await story.ensure()
    const child = state.spawned[0]
    child.exitOnKill = false
    setTimeout(() => child.emit('exit', null, 'SIGKILL'), 260)
    await story.stop(250)
    expect(child.killed).toContain('SIGKILL')
  })

  it('stderr 进日志前会被 redact', async () => {
    const { state, service } = world()
    const story = service({ redact: (text: string) => text.replace(/sk-secret/g, '***') })
    await story.ensure()
    state.spawned[0].stderr.write('auth sk-secret failed\n')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(state.logs.join('\n')).toContain('***')
    expect(state.logs.join('\n')).not.toContain('sk-secret')
  })
})
