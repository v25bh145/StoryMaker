import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { createAggregator } = require('../lib/events.js') as {
  createAggregator: (options?: { now?: () => number }) => {
    apply: (event: Record<string, unknown>) => boolean
    snapshot: () => {
      jobs: { calls: number; startedAt: number | null; state: string }[]
    }
  }
}
const { createPublisher } = require('../lib/progress.js') as {
  createPublisher: (options: {
    aggregator: ReturnType<typeof createAggregator>
    emit: (snapshot: unknown) => void
    flushMs?: number
  }) => { publish: () => void; flushNow: () => void; stop: () => void }
}

afterEach(() => {
  vi.useRealTimers()
})

function callEvent(jobId: string, seq: number) {
  return { type: 'call', jobId, seq, task: 'extract.parse', ts: new Date(1750000000000 + seq).toISOString() }
}

describe('createPublisher', () => {
  it('1000 条事件只发一条快照', () => {
    vi.useFakeTimers()
    const aggregator = createAggregator()
    const sent: unknown[] = []
    const publisher = createPublisher({ aggregator, emit: (snapshot: unknown) => sent.push(snapshot) })

    for (let index = 1; index <= 1000; index += 1) {
      aggregator.apply(callEvent('job-1', index))
      publisher.publish()
    }
    expect(sent.length).toBe(0)

    vi.advanceTimersByTime(150)
    expect(sent.length).toBe(1)
    const snapshot = sent[0] as { jobs: { calls: number }[] }
    expect(snapshot.jobs[0].calls).toBe(1000)
  })

  it('事件跨多个窗口时按窗口数发消息，远少于事件数', () => {
    vi.useFakeTimers()
    const aggregator = createAggregator()
    const sent: unknown[] = []
    const publisher = createPublisher({ aggregator, flushMs: 150, emit: (snapshot: unknown) => sent.push(snapshot) })

    for (let index = 1; index <= 1000; index += 1) {
      aggregator.apply(callEvent('job-1', index))
      publisher.publish()
      vi.advanceTimersByTime(1)
    }
    vi.advanceTimersByTime(150)
    // 1000ms 的事件流，最多 8 条消息；具体条数不重要，重要的是一千条事件没有变成一千条消息。
    expect(sent.length).toBeLessThanOrEqual(8)
    expect(sent.length).toBeLessThan(1000)
    const first = sent[0] as { jobs: { calls: number }[] }
    expect(first.jobs[0].calls).toBeGreaterThan(0)
    publisher.stop()
  })

  it('窗口结束后再 publish 会发新的一条', () => {
    vi.useFakeTimers()
    const aggregator = createAggregator()
    const sent: unknown[] = []
    const publisher = createPublisher({ aggregator, flushMs: 150, emit: (snapshot: unknown) => sent.push(snapshot) })

    aggregator.apply(callEvent('job-1', 1))
    publisher.publish()
    vi.advanceTimersByTime(150)
    expect(sent.length).toBe(1)

    aggregator.apply(callEvent('job-1', 2))
    publisher.publish()
    vi.advanceTimersByTime(150)
    expect(sent.length).toBe(2)
    publisher.stop()
  })

  it('flushNow 立刻发一条并取消挂起的定时器', () => {
    vi.useFakeTimers()
    const aggregator = createAggregator()
    const sent: unknown[] = []
    const publisher = createPublisher({ aggregator, emit: (snapshot: unknown) => sent.push(snapshot) })

    aggregator.apply(callEvent('job-1', 1))
    publisher.publish()
    publisher.flushNow()
    expect(sent.length).toBe(1)
    vi.advanceTimersByTime(1_000)
    expect(sent.length).toBe(1)
    publisher.stop()
  })

  it('stop 之后不再发', () => {
    vi.useFakeTimers()
    const aggregator = createAggregator()
    const sent: unknown[] = []
    const publisher = createPublisher({ aggregator, emit: (snapshot: unknown) => sent.push(snapshot) })

    aggregator.apply(callEvent('job-1', 1))
    publisher.publish()
    publisher.stop()
    vi.advanceTimersByTime(1_000)
    expect(sent.length).toBe(0)
  })
})

describe('聚合器的 calls 与 startedAt', () => {
  it('started 定格开始时间，call 只累加次数', () => {
    let now = 1_000
    const aggregator = createAggregator({ now: () => now })
    aggregator.apply({ type: 'started', jobId: 'job-1', seq: 1 })
    now = 2_500
    aggregator.apply(callEvent('job-1', 2))
    aggregator.apply(callEvent('job-1', 3))
    now = 9_000
    const snapshot = aggregator.snapshot()
    expect(snapshot.jobs[0].calls).toBe(2)
    expect(snapshot.jobs[0].startedAt).toBe(1_000)
    expect(snapshot.jobs[0].state).toBe('running')
  })

  it('phase 的 done/total 折成 progress，便于任务条显示进度', () => {
    const aggregator = createAggregator()
    aggregator.apply({ type: 'started', jobId: 'job-3', seq: 1 })
    aggregator.apply({ type: 'phase', jobId: 'job-3', seq: 2, stage: 'extract.parse', done: 3, total: 12 })
    const snapshot = aggregator.snapshot() as unknown as { jobs: { phase: string; progress: { done: number; total: number } }[] }
    expect(snapshot.jobs[0].phase).toBe('extract.parse')
    expect(snapshot.jobs[0].progress).toEqual({ done: 3, total: 12 })
  })

  it('没有 started 时首条 call 也算开始时间', () => {
    let now = 3_000
    const aggregator = createAggregator({ now: () => now })
    aggregator.apply({ type: 'queued', jobId: 'job-2', seq: 1 })
    now = 4_200
    aggregator.apply(callEvent('job-2', 2))
    const snapshot = aggregator.snapshot()
    expect(snapshot.jobs[0].startedAt).toBe(4_200)
  })
})
