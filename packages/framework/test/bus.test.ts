import { describe, expect, it, vi } from 'vitest'
import { BusHub } from '@storymaker/framework'
import type { Envelope } from '@storymaker/manifest'

const reply = (request: Envelope, payload: unknown): Envelope => ({
  id: `${request.to}#reply`,
  ts: Date.now(),
  from: request.to,
  to: request.from,
  kind: 'reply',
  topic: request.topic,
  payload,
  correlationId: request.id,
})

describe('BusHub', () => {
  it('向已就绪端点发请求并收到回复', async () => {
    const hub = new BusHub()
    hub.registerEndpoint('win:a', (envelope) => {
      hub.receive(reply(envelope, { echo: envelope.payload }))
    }, { ready: true })

    await expect(hub.request('main', 'win:a', 'ping', { n: 1 })).resolves.toEqual({ echo: { n: 1 } })
  })

  it('目标未就绪时先缓冲，就绪后按序送达', async () => {
    const hub = new BusHub({ readyTtlMs: 1_000 })
    const received: unknown[] = []
    hub.registerEndpoint('win:a', (envelope) => {
      received.push(envelope.payload)
      hub.receive(reply(envelope, 'ok'))
    })

    const first = hub.request('main', 'win:a', 'ping', 1)
    const second = hub.request('main', 'win:a', 'ping', 2)
    expect(received).toEqual([])
    expect(hub.stats().queued['win:a']).toBe(2)

    hub.setReady('win:a', true)
    await expect(first).resolves.toBe('ok')
    await expect(second).resolves.toBe('ok')
    expect(received).toEqual([1, 2])
    expect(hub.stats().queued['win:a']).toBeUndefined()
  })

  it('排队超时返回 E_TARGET_NOT_READY', async () => {
    const hub = new BusHub({ readyTtlMs: 20, requestTimeoutMs: 500 })
    hub.registerEndpoint('win:a', () => undefined)

    await expect(hub.request('main', 'win:a', 'ping')).rejects.toMatchObject({
      code: 'E_TARGET_NOT_READY',
    })
  })

  it('请求超时返回 E_TIMEOUT', async () => {
    vi.useFakeTimers()
    try {
      const hub = new BusHub({ requestTimeoutMs: 50, readyTtlMs: 10_000 })
      hub.registerEndpoint('win:a', () => undefined, { ready: true })
      const pending = hub.request('main', 'win:a', 'ping')
      const assertion = expect(pending).rejects.toMatchObject({ code: 'E_TIMEOUT' })
      await vi.advanceTimersByTimeAsync(60)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('本地 handler 直接处理请求', async () => {
    const hub = new BusHub()
    hub.handle('main', 'window.list', () => ['win:a', 'win:b'])
    await expect(hub.request('win:a', 'main', 'window.list')).resolves.toEqual(['win:a', 'win:b'])
  })

  it('未知 topic 的入站请求返回 E_UNKNOWN_TOPIC', () => {
    const hub = new BusHub()
    const replies: Envelope[] = []
    hub.registerEndpoint('win:a', (envelope) => replies.push(envelope), { ready: true })
    hub.receive({
      id: 'win:a#1',
      ts: Date.now(),
      from: 'win:a',
      to: 'main',
      kind: 'request',
      topic: 'nope',
      payload: null,
    })
    expect(replies).toHaveLength(1)
    expect(replies[0]!.error).toMatchObject({ code: 'E_UNKNOWN_TOPIC' })
    expect(replies[0]!.correlationId).toBe('win:a#1')
  })

  it('广播事件按目标解析器分发', () => {
    const hub = new BusHub({
      broadcastTargets: (to) => (to === 'type:note' ? ['win:a', 'win:b'] : ['win:a', 'win:b', 'win:c']),
    })
    const a: unknown[] = []
    const b: unknown[] = []
    hub.registerEndpoint('win:a', (envelope) => a.push(envelope.payload), { ready: true })
    hub.registerEndpoint('win:b', (envelope) => b.push(envelope.payload), { ready: true })

    hub.emit('win:a', 'type:note', 'note.saved', 'x')
    expect(a).toEqual([])
    expect(b).toEqual(['x'])

    hub.emit('win:a', '*', 'note.saved', 'y')
    expect(b).toEqual(['x', 'y'])
  })

  it('禁止向广播地址发请求', async () => {
    const hub = new BusHub()
    await expect(hub.request('main', 'type:note', 'ping')).rejects.toMatchObject({
      code: 'E_BROADCAST_REQUEST',
    })
  })

  it('队列上限会丢弃事件并拒绝请求', async () => {
    const hub = new BusHub({ queueLimit: 2, readyTtlMs: 10_000, requestTimeoutMs: 300 })
    hub.registerEndpoint('win:a', () => undefined)
    hub.emit('main', 'win:a', 'e', 1)
    hub.emit('main', 'win:a', 'e', 2)
    hub.emit('main', 'win:a', 'e', 3)
    expect(hub.stats().queued['win:a']).toBe(2)

    await expect(hub.request('main', 'win:a', 'ping')).rejects.toMatchObject({
      code: 'E_QUEUE_OVERFLOW',
    })
  })

  it('注销端点会让等待中的请求失败', async () => {
    const hub = new BusHub({ readyTtlMs: 10_000, requestTimeoutMs: 1_000 })
    hub.registerEndpoint('win:a', () => undefined, { ready: true })
    const pending = hub.request('main', 'win:a', 'ping')
    hub.unregisterEndpoint('win:a')
    await expect(pending).rejects.toMatchObject({ code: 'E_NO_TARGET' })
  })

  it('端点发出的请求，其回复会路由回发起端点', async () => {
    const hub = new BusHub({ readyTtlMs: 1_000 })
    const delivered: Envelope[] = []
    hub.registerEndpoint('win:a', (envelope) => delivered.push(envelope), { ready: true })
    hub.registerEndpoint(
      'plugin:p',
      (envelope) => {
        hub.receive(reply(envelope, { pong: envelope.payload }))
      },
      { ready: true },
    )

    hub.receive({
      id: 'win:a#1',
      ts: Date.now(),
      from: 'win:a',
      to: 'plugin:p',
      kind: 'request',
      topic: 'ping',
      payload: 7,
    })

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({ kind: 'reply', to: 'win:a', payload: { pong: 7 } })
  })
})
