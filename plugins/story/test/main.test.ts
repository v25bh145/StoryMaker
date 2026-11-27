import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'

const require = createRequire(import.meta.url)
const plugin = require('../main.js') as { activate: (ctx: unknown) => void }

type Handler = (payload: Record<string, unknown>) => Promise<unknown>

function makeCtx() {
  const handlers = new Map<string, Handler>()
  const storage = new Map<string, unknown>()
  const opened: string[] = []
  const sent: { id: string; topic: string; payload: unknown }[] = []
  const emitted: unknown[] = []
  const created: ((window: { typeId: string; id: string }) => void)[] = []
  const dispose: (() => Promise<void>)[] = []
  const logs: string[] = []
  const busRequests: { to: string; topic: string; payload: unknown }[] = []

  const ctx = {
    pluginId: 'story',
    pluginDir: '/fake/plugins/story',
    log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
    storage: {
      get: (key: string) => storage.get(key),
      set: (key: string, value: unknown) => storage.set(key, value),
      delete: (key: string) => storage.delete(key),
      keys: () => [...storage.keys()],
    },
    bus: {
      onRequest: (topic: string, handler: Handler) => {
        handlers.set(topic, handler)
        return () => handlers.delete(topic)
      },
      emit: (...args: unknown[]) => emitted.push(args),
      request: async (to: string, topic: string, payload: unknown) => {
        busRequests.push({ to, topic, payload })
        return topic === 'settings.open' ? { ok: true } : { id: 'w9' }
      },
    },
    windows: {
      list: () => [] as { id: string; typeId: string }[],
      focused: () => null,
      open: async (typeId: string) => {
        opened.push(typeId)
        return 'w1'
      },
      close: async () => undefined,
      focus: async () => undefined,
      setTitle: async () => undefined,
      send: (id: string, topic: string, payload: unknown) => sent.push({ id, topic, payload }),
      onCreated: (handler: (window: { typeId: string; id: string }) => void) => {
        created.push(handler)
        return () => undefined
      },
      onClosed: () => () => undefined,
    },
    paths: { userData: '/tmp/story-plugin-user' },
    onDispose: (handler: () => Promise<void>) => {
      dispose.push(handler)
    },
  }

  async function call(topic: string, payload: Record<string, unknown> = {}) {
    const handler = handlers.get(topic)
    if (!handler) throw new Error(`没有注册 ${topic}`)
    return handler(payload)
  }

  return { ctx, handlers, storage, opened, sent, emitted, created, dispose, logs, busRequests, call }
}

const saved = { ...process.env }
let world: ReturnType<typeof makeCtx>

beforeEach(() => {
  process.env.STORYMAKER_STORY_PYTHON = '/definitely/not/here/python'
  process.env.STORYMAKER_STORY_NO_BUNDLED = '1'
  delete process.env.STORYMAKER_STORY_RESOURCES
  world = makeCtx()
  plugin.activate(world.ctx)
})

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key]
  }
  Object.assign(process.env, saved)
})

// 仓库里跑过 prepare:python 之后，内置运行时会兜住「环境变量指错」这种情况。
// 制造「一个都没有」要显式关掉它。
describe('内置运行时', () => {
  it('STORYMAKER_STORY_NO_BUNDLED=1 时忽略内置运行时', async () => {
    delete process.env.STORYMAKER_STORY_PYTHON
    process.env.STORYMAKER_STORY_NO_BUNDLED = '1'
    const payload = (await world.call('story.service.status')) as {
      python: { ok: boolean | null; error?: { code: string } }
    }
    expect(payload.python.ok).toBe(false)
    expect(payload.python.error?.code).toBe('E_STORY_PYTHON_NOT_FOUND')
  })
})

describe('story 插件主模块', () => {
  it('没有 Python 时状态里带 E_STORY_PYTHON_NOT_FOUND，但请求本身成功', async () => {
    const payload = (await world.call('story.service.status')) as {
      ok: boolean
      python: { ok: boolean | null; error?: { code: string; details?: { hint?: string } } }
    }
    expect(payload.ok).toBe(true)
    expect(payload.python.ok).toBe(false)
    expect(payload.python.error?.code).toBe('E_STORY_PYTHON_NOT_FOUND')
    expect(payload.python.error?.details?.hint).toBeTruthy()
  })

  it('密钥只落进设置，状态里只给布尔与「已配置」', async () => {
    const key = 'sk-story-secret-123456'
    await world.call('story.settings.set', { settings: { deepseekKey: key } })
    expect(JSON.stringify(world.storage.get('settings'))).toContain(key)

    const payload = (await world.call('story.service.status')) as {
      settings: { llm: { hasKey: boolean } }
      settingsText: { llm: string }
    }
    expect(payload.settings.llm.hasKey).toBe(true)
    expect(payload.settingsText.llm).toBe('已配置')
    expect(JSON.stringify(payload)).not.toContain(key)
    expect(world.logs.join('\n')).not.toContain(key)
  })

  it('没起来时 story.mcp.endpoint 只回 ok:false，不顺手拉起守护进程', async () => {
    const payload = (await world.call('story.mcp.endpoint')) as { ok: boolean; reason: string }
    expect(payload.ok).toBe(false)
    expect(payload.reason).toContain('故事服务')
    expect(world.busRequests).toEqual([])
  })

  it('缺项目路径时报 E_INVALID，不是笼统失败', async () => {
    await expect(world.call('story.overview', { projectId: 'abc' })).rejects.toMatchObject({ code: 'E_INVALID' })
  })

  it('命令分别打开设置和新建库窗口', async () => {
    const open = (await world.call('command.execute', { commandId: 'story.settings' })) as { ok: boolean }
    expect(open.ok).toBe(true)
    expect(world.busRequests).toContainEqual({ to: 'main', topic: 'settings.open', payload: { section: 'story-settings' } })

    await world.call('command.execute', { commandId: 'story.newProject' })
    expect(world.opened).toEqual(['story-new'])

    const unknown = (await world.call('command.execute', { commandId: 'nope' })) as { ok: boolean }
    expect(unknown.ok).toBe(false)
  })

  it('渲染产物交给 Markdown 窗口，dedupeKey 让同一文件只开一个标签', async () => {
    const file = require.resolve('../main.js')
    const real = fs.realpathSync(file)
    const result = (await world.call('story.render.open', { file })) as { windowId: string }
    expect(result.windowId).toBe('w9')
    expect(world.busRequests.at(-1)).toMatchObject({
      to: 'main',
      topic: 'window.create',
      payload: { typeId: 'markdown', params: { filePath: real }, dedupeKey: `md:${real}` },
    })
  })

  it('进度快照在没作业时也是合法结构', async () => {
    const payload = (await world.call('story.progress.snapshot')) as {
      ok: boolean
      snapshot: { seq: number; jobs: unknown[] }
    }
    expect(payload.ok).toBe(true)
    expect(payload.snapshot).toMatchObject({ seq: 0, jobs: [] })
  })

  it('dispose 可重入地收尾', async () => {
    for (const hook of world.dispose) await hook()
  })
})
