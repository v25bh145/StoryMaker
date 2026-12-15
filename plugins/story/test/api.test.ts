import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createClient } = require('../lib/api.js') as {
  createClient: (options: Record<string, unknown>) => {
    base: string
    get: (route: string, options?: Record<string, unknown>) => Promise<Record<string, unknown>>
    post: (route: string, body?: unknown, options?: Record<string, unknown>) => Promise<Record<string, unknown>>
    health: () => Promise<Record<string, unknown>>
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('createClient', () => {
  it('带上 Bearer token，并拼出 base', async () => {
    const seen: { url?: string; headers?: Record<string, string> } = {}
    const client = createClient({
      port: 4321,
      token: 'tok-1',
      fetchImpl: async (url: string, init: { headers: Record<string, string> }) => {
        seen.url = url
        seen.headers = init.headers
        return jsonResponse({ ok: true, title: '灯塔来信' })
      },
    })
    const payload = await client.get('/api/projects/abc/overview')
    expect(client.base).toBe('http://127.0.0.1:4321')
    expect(seen.url).toBe('http://127.0.0.1:4321/api/projects/abc/overview')
    expect(seen.headers?.Authorization).toBe('Bearer tok-1')
    expect(payload.title).toBe('灯塔来信')
  })

  it('把 query 拼进去，跳过空值', async () => {
    let url = ''
    const client = createClient({
      port: 1,
      token: 't',
      fetchImpl: async (next: string) => {
        url = next
        return jsonResponse({ ok: true })
      },
    })
    await client.get('/api/projects/abc/entities', { query: { kind: 'character', after: 0, q: '' } })
    expect(url).toBe('http://127.0.0.1:1/api/projects/abc/entities?kind=character&after=0')
  })

  it('服务端错误带着 code 透出', async () => {
    const client = createClient({
      port: 1,
      token: 't',
      fetchImpl: async () => jsonResponse({ ok: false, error: { code: 'E_SCHEMA_OLD', message: '库太旧' } }, 409),
    })
    await expect(client.get('/api/projects/x/manuscripts/1')).rejects.toMatchObject({
      code: 'E_SCHEMA_OLD',
      message: '库太旧',
    })
  })

  it('没有 code 的 5xx 收敛成 HTTP 状态码', async () => {
    const client = createClient({
      port: 1,
      token: 't',
      fetchImpl: async () => new Response('oops', { status: 502 }),
    })
    await expect(client.get('/api/health')).rejects.toMatchObject({ code: 'E_STORY_HTTP_502' })
  })

  it('网络错误与超时都归 E_STORY_SERVE_DOWN', async () => {
    const offline = createClient({
      port: 1,
      token: 't',
      fetchImpl: async () => {
        throw Object.assign(new Error('ECONNREFUSED'), { name: 'TypeError' })
      },
    })
    await expect(offline.health()).rejects.toMatchObject({ code: 'E_STORY_SERVE_DOWN' })

    const slow = createClient({
      port: 1,
      token: 't',
      fetchImpl: async () => {
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
      },
    })
    await expect(slow.health()).rejects.toMatchObject({ code: 'E_STORY_SERVE_DOWN' })
  })

  it('端口/token 缺失时直接给 E_STORY_SERVE_DOWN', () => {
    expect(() => createClient({ port: 0, token: 't' })).toThrowError(/守护进程还没起来/)
    expect(() => createClient({ port: 1, token: '' })).toThrowError(/守护进程还没起来/)
  })
})
