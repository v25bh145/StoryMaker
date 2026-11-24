import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const {
  STORY_PLUGIN,
  ENDPOINT_TOPIC,
  SERVER_NAME,
  cleanHeaders,
  toMcpServer,
  resolveStoryMcpServers,
} = require('../lib/story-mcp.js') as {
  STORY_PLUGIN: string
  ENDPOINT_TOPIC: string
  SERVER_NAME: string
  cleanHeaders: (headers: unknown) => { name: string; value: string }[]
  toMcpServer: (endpoint: unknown) => Record<string, unknown> | null
  resolveStoryMcpServers: (options: Record<string, unknown>) => Promise<{
    servers: Record<string, unknown>[]
    reason: string | null
  }>
}

const health = {
  ok: true,
  name: 'story',
  url: 'http://127.0.0.1:51234/mcp',
  headers: [{ name: 'Authorization', value: 'Bearer abc' }],
}

describe('story mcp 注入', () => {
  it('健康端点的形状符合 dsh 的要求', () => {
    expect(toMcpServer(health)).toEqual({
      type: 'http',
      name: 'story',
      url: 'http://127.0.0.1:51234/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer abc' }],
    })
    expect(SERVER_NAME).toBe('story')
  })

  it('不健康、缺 url、空对象都返回 null（宁可不注入）', () => {
    expect(toMcpServer({ ok: false, reason: '没起' })).toBeNull()
    expect(toMcpServer({ ok: true })).toBeNull()
    expect(toMcpServer(null)).toBeNull()
    expect(toMcpServer('http://x')).toBeNull()
  })

  it('headers 必须是数组且被清洗成 {name,value}', () => {
    expect(cleanHeaders(undefined)).toEqual([])
    expect(cleanHeaders({ Authorization: 'Bearer x' })).toEqual([])
    expect(
      cleanHeaders([
        { name: 'Authorization', value: 'Bearer x' },
        { name: 'Authorization', value: 'Bearer y' },
        { name: 'X=bad', value: 'v' },
        { name: 'X-Null', value: 'a\u0000b' },
        { name: '', value: 'v' },
        { name: 'X-Empty', value: '' },
        'nope',
      ]),
    ).toEqual([{ name: 'Authorization', value: 'Bearer x' }])
  })

  it('探测器问的是 plugin:story 的 story.mcp.endpoint', async () => {
    const calls: { to: string; topic: string; options: unknown }[] = []
    const bus = {
      request: async (to: string, topic: string, _payload: unknown, options: unknown) => {
        calls.push({ to, topic, options })
        return health
      },
    }
    const resolved = await resolveStoryMcpServers({ bus })
    expect(resolved.servers).toHaveLength(1)
    expect(resolved.reason).toBeNull()
    expect(calls[0].to).toBe(STORY_PLUGIN)
    expect(calls[0].topic).toBe(ENDPOINT_TOPIC)
    expect(calls[0].options).toMatchObject({ timeoutMs: 1200 })
  })

  it('总线超时/报错不抛，只是这轮不注入', async () => {
    const bus = {
      request: async () => {
        throw new Error('no responder for story.mcp.endpoint')
      },
    }
    const resolved = await resolveStoryMcpServers({ bus })
    expect(resolved.servers).toEqual([])
    expect(resolved.reason).toContain('no responder')
  })

  it('没有总线时也安全返回空', async () => {
    const resolved = await resolveStoryMcpServers({})
    expect(resolved.servers).toEqual([])
    expect(resolved.reason).toBeTruthy()
  })
})

describe('agent 接线', () => {
  const source = readFileSync(fileURLToPath(new URL('../main.js', import.meta.url)), 'utf8')

  it('resume 与探针会话都传 []，只有新会话拼注入结果', () => {
    const emptyCount = (source.match(/mcpServers: \[\]/g) ?? []).length
    expect(emptyCount, 'resume 与探针各一处 []').toBe(2)
    expect(source.match(/mcpServers: injection\.servers/g) ?? []).toHaveLength(1)
  })

  it('注入前先过能力位，探测失败只插提示不抛', () => {
    expect(source).toContain('pool.capabilities?.externalMcpInjection')
    const body = source.slice(source.indexOf('const storyInjection'))
    expect(body).toContain('resolveStoryMcpServers')
    expect(body).toContain('notice:')
    // 第一道门：能力位不认就直接空数组，连探测都不做。
    expect(body.indexOf('externalMcpInjection')).toBeLessThan(body.indexOf('resolveStoryMcpServers'))
  })
})
