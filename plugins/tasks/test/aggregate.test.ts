import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { mergeProviderResults } = require('../lib/aggregate.js') as {
  mergeProviderResults: (
    results: Array<{ provider: { id: string; name: string }; result?: { jobs?: Array<Record<string, unknown>>; total?: number }; error?: string }>,
    options?: { offset?: number; limit?: number },
  ) => {
    jobs: Array<Record<string, unknown>>
    total: number
    offset: number
    limit: number
    providers: Array<{ id: string; name: string; error: string | null; count?: number }>
  }
}

describe('mergeProviderResults', () => {
  it('合并、按时间倒序、按全局 offset/limit 切片', () => {
    const out = mergeProviderResults(
      [
        { provider: { id: 'story', name: '故事' }, result: { jobs: [{ id: 'a', createdAt: '2026-01-01T00:00:00Z' }, { id: 'b', createdAt: '2026-01-03T00:00:00Z' }], total: 2 } },
        { provider: { id: 'other', name: '别的' }, result: { jobs: [{ id: 'c', createdAt: '2026-01-02T00:00:00Z' }], total: 1 } },
      ],
      { offset: 1, limit: 1 },
    )
    expect(out.total).toBe(3)
    expect(out.jobs.map((job) => job.id)).toEqual(['c'])
    expect(out.jobs[0]?.providerName).toBe('别的')
    expect(out.providers).toEqual([
      { id: 'story', name: '故事', error: null, count: 2 },
      { id: 'other', name: '别的', error: null, count: 1 },
    ])
  })

  it('provider 出错时隔离，不影响其他 provider', () => {
    const out = mergeProviderResults([
      { provider: { id: 'broken', name: '坏的' }, error: '超时' },
      { provider: { id: 'story', name: '故事' }, result: { jobs: [{ id: 'a', createdAt: '2026-01-01T00:00:00Z' }], total: 1 } },
    ])
    expect(out.total).toBe(1)
    expect(out.jobs.map((job) => job.id)).toEqual(['a'])
    expect(out.providers[0]).toEqual({ id: 'broken', name: '坏的', error: '超时' })
  })

  it('空结果与 limit 夹取', () => {
    const out = mergeProviderResults([], { limit: 999 })
    expect(out).toMatchObject({ jobs: [], total: 0, offset: 0, limit: 200, providers: [] })
  })
})
