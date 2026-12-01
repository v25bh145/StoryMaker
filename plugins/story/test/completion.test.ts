import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { completedSince } = require('../lib/completion.js') as {
  completedSince: (job: Record<string, unknown> | null | undefined, since: number) => boolean
}

describe('completedSince', () => {
  const sessionStart = Date.parse('2026-12-01T03:00:00.000Z')

  it('本次启动之后完成的算刚完成', () => {
    expect(completedSince({ finishedAt: sessionStart + 1 }, sessionStart)).toBe(true)
  })

  it('启动之前就结束的历史作业不算', () => {
    expect(completedSince({ finishedAt: sessionStart - 1 }, sessionStart)).toBe(false)
    expect(completedSince({ finishedAt: Date.parse('2026-11-27T05:49:08.000Z') }, sessionStart)).toBe(false)
  })

  it('启动瞬间完成算本次（快照与实时事件之间没有空窗）', () => {
    expect(completedSince({ finishedAt: sessionStart }, sessionStart)).toBe(true)
  })

  it('没有完成时间的作业不算', () => {
    expect(completedSince({ finishedAt: null }, sessionStart)).toBe(false)
    expect(completedSince({}, sessionStart)).toBe(false)
    expect(completedSince(null, sessionStart)).toBe(false)
  })
})
