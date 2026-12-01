import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { parseSseChunk, createAggregator, TERMINAL } = require('../lib/events.js') as {
  parseSseChunk: (buffer: string) => { events: Record<string, unknown>[]; rest: string }
  createAggregator: (options?: Record<string, unknown>) => {
    apply: (event: Record<string, unknown>) => boolean
    snapshot: () => { seq: number; updatedAt: number; jobs: Record<string, unknown>[] }
    seq: number
    reset: () => void
  }
  TERMINAL: Set<string>
}

describe('parseSseChunk', () => {
  it('切成完整帧，留下不完整的尾巴', () => {
    const chunk = 'data: {"seq":1,"type":"started"}\n\ndata: {"seq":2,"type":"phase"}\n\ndata: {"seq":3'
    const { events, rest } = parseSseChunk(chunk)
    expect(events).toEqual([
      { seq: 1, type: 'started' },
      { seq: 2, type: 'phase' },
    ])
    expect(rest).toBe('data: {"seq":3')
  })

  it('忽略注释帧与坏 JSON', () => {
    const { events } = parseSseChunk(': keep-alive 1\n\ndata: not-json\n\ndata: {"seq":9}\n\n')
    expect(events).toEqual([{ seq: 9 }])
  })
})

describe('createAggregator', () => {
  it('按 seq 去重并推进状态', () => {
    const agg = createAggregator({ now: () => 1000 })
    expect(agg.apply({ seq: 1, type: 'queued', jobId: 'j1', kind: 'build_text' })).toBe(true)
    expect(agg.apply({ seq: 1, type: 'queued', jobId: 'j1' })).toBe(false)
    agg.apply({ seq: 2, type: 'started', jobId: 'j1' })
    agg.apply({ seq: 3, type: 'phase', jobId: 'j1', stage: 'R1 parse', done: 1, total: 4 })
    agg.apply({ seq: 4, type: 'finished', jobId: 'j1' })
    const snapshot = agg.snapshot()
    expect(snapshot.seq).toBe(4)
    expect(snapshot.jobs).toHaveLength(1)
    expect(snapshot.jobs[0]).toMatchObject({ id: 'j1', state: 'succeeded', phase: 'R1 parse' })
  })

  it('旧 seq 直接丢弃，不回退', () => {
    const agg = createAggregator({ now: () => 1 })
    agg.apply({ seq: 10, type: 'started', jobId: 'j1' })
    expect(agg.apply({ seq: 9, type: 'finished', jobId: 'j1' })).toBe(false)
    expect(agg.snapshot().jobs[0].state).toBe('running')
  })

  it('失败作业带 error，终态排在进行中之后', () => {
    let clock = 0
    const agg = createAggregator({ now: () => (clock += 10) })
    agg.apply({ seq: 1, type: 'started', jobId: 'done' })
    agg.apply({ seq: 2, type: 'error', jobId: 'done', error: { code: 'E_LLM_REQUEST', message: 'boom' } })
    agg.apply({ seq: 3, type: 'started', jobId: 'live' })
    const jobs = agg.snapshot().jobs
    expect(jobs.map((job) => job.id)).toEqual(['live', 'done'])
    expect(jobs[1]).toMatchObject({ state: 'failed', error: { code: 'E_LLM_REQUEST' } })
    expect(TERMINAL.has('failed')).toBe(true)
  })

  it('cancelled 是终态，reset 清空', () => {
    const agg = createAggregator({ now: () => 1 })
    agg.apply({ seq: 1, type: 'cancelled', jobId: 'j1' })
    expect(agg.snapshot().jobs[0].state).toBe('cancelled')
    agg.reset()
    expect(agg.snapshot().jobs).toEqual([])
    expect(agg.seq).toBe(0)
  })

  it('快照作业保留历史完成时间，实时完成的作业补上完成时间', () => {
    let clock = 10_000
    const agg = createAggregator({ now: () => clock })
    agg.apply({
      type: 'snapshot',
      jobs: [{ id: 'old', state: 'succeeded', finishedAt: '2026-11-27T05:49:08.123Z' }],
    })
    expect(agg.snapshot().jobs[0].finishedAt).toBe(Date.parse('2026-11-27T05:49:08.123Z'))

    agg.apply({ seq: 1, type: 'started', jobId: 'live' })
    clock += 10
    agg.apply({ seq: 2, type: 'finished', jobId: 'live' })
    expect(agg.snapshot().jobs.find((job) => job.id === 'live')).toMatchObject({
      state: 'succeeded',
      finishedAt: 10_010,
    })
  })
})
