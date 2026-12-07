'use strict'

/**
 * 跨插件任务管理主模块。
 *
 * tasks 不认识 story 的表，也不碰数据库：它只发现带 `task-provider` 能力的插件，
 * 把 `tasks.*` 请求转发过去，再把结果聚合给窗口。provider 协议见
 * docs/specs/story-graph-and-detail.md §8。
 */

const { mergeProviderResults } = require('./lib/aggregate')

const PROVIDER_CAPABILITY = 'task-provider'
const POLL_MS = 3_000
const PROVIDER_TIMEOUT_MS = 10_000
const NOTIFY_KEY = 'notify'

const messageOf = (error) => {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message)
  return String(error)
}

module.exports = {
  activate(ctx) {
    const windows = () => {
      try {
        return ctx.windows.list().filter((window) => window.typeId === 'tasks')
      } catch {
        return []
      }
    }
    const send = (topic, payload) => {
      for (const window of windows()) ctx.windows.send(window.id, topic, payload)
    }

    let disposed = false
    let timer = null
    let known = new Map()
    let signature = ''
    let unread = 0
    let providers = []

    const notifyEnabled = () => ctx.storage.get(NOTIFY_KEY) !== false
    const setUnread = (next) => {
      unread = Math.max(0, next)
      for (const window of windows()) {
        ctx.windows.setTitle(window.id, unread > 0 ? `任务管理 (${unread})` : '任务管理')
      }
    }

    const discover = async () => {
      const statuses = await ctx.bus.request('main', 'plugin.status')
      providers = (Array.isArray(statuses) ? statuses : [])
        .filter(
          (plugin) =>
            plugin &&
            plugin.id !== ctx.pluginId &&
            plugin.enabled !== false &&
            plugin.state !== 'error' &&
            Array.isArray(plugin.capabilities) &&
            plugin.capabilities.includes(PROVIDER_CAPABILITY),
        )
        .map((plugin) => ({ id: plugin.id, name: plugin.name || plugin.id }))
      return providers
    }

    const callProvider = async (providerId, topic, payload) => {
      const knownProvider = providers.find((provider) => provider.id === providerId)
        ?? (await discover()).find((provider) => provider.id === providerId)
      if (!knownProvider) throw Object.assign(new Error(`未知任务来源：${providerId}`), { code: 'E_INVALID' })
      return ctx.bus.request(`plugin:${providerId}`, topic, payload, { timeoutMs: PROVIDER_TIMEOUT_MS })
    }

    const aggregate = async (payload = {}) => {
      const list = await discover()
      const limit = Math.min(Math.max(Number(payload.limit) || 50, 1), 200)
      const offset = Math.max(Number(payload.offset) || 0, 0)
      const results = await Promise.all(
        list.map(async (provider) => {
          try {
            const result = await callProvider(provider.id, 'tasks.list', {
              offset: 0,
              limit: 200,
              q: payload.q,
              state: payload.state,
            })
            return { provider, result }
          } catch (error) {
            return { provider, error: messageOf(error) }
          }
        }),
      )
      return mergeProviderResults(results, { offset, limit })
    }

    const poll = async () => {
      if (disposed) return
      try {
        const result = await aggregate({ limit: 200, offset: 0 })
        const next = new Map()
        for (const job of result.jobs) next.set(`${job.provider}:${job.id}`, job)
        if (known.size > 0) {
          for (const [key, job] of next) {
            const before = known.get(key)
            if (before && before.state !== job.state && ['succeeded', 'failed', 'cancelled'].includes(job.state)) {
              unread += 1
              if (notifyEnabled()) notify(job)
              send('tasks.notice', { job })
            }
          }
        }
        known = next
        setUnread(unread)
        const nextSignature = JSON.stringify(result.jobs.map((job) => [job.id, job.state, job.phase, job.activity, job.cancelRequested, job.progress]))
        if (nextSignature !== signature) {
          signature = nextSignature
          send('tasks.changed', { reason: 'poll' })
        }
      } catch (error) {
        ctx.log(`任务轮询失败：${messageOf(error)}`)
      }
    }

    const notify = (job) => {
      try {
        const { Notification } = require('electron')
        if (!Notification?.isSupported?.()) return
        const title = job.state === 'succeeded' ? '任务完成' : job.state === 'failed' ? '任务失败' : '任务已取消'
        const notification = new Notification({
          title,
          body: `${job.kind || job.id}${job.dbPath ? ` · ${job.dbPath}` : ''}`,
        })
        notification.on('click', () => void openWindow({ provider: job.provider, id: job.id }).catch((error) => ctx.log(messageOf(error))))
        notification.show()
      } catch (error) {
        ctx.log(`系统通知失败：${messageOf(error)}`)
      }
    }

    const openWindow = async (payload = {}) => {
      const target = typeof payload.provider === 'string' && typeof payload.id === 'string'
        ? { provider: payload.provider, id: payload.id }
        : undefined
      const existing = windows()[0]
      if (existing) {
        await ctx.windows.focus(existing.id)
        setUnread(0)
        if (target) ctx.windows.send(existing.id, 'tasks.focus', target)
        return existing.id
      }
      const id = await ctx.windows.open('tasks', { state: target })
      setUnread(0)
      return id
    }

    ctx.bus.onRequest('tasks.list', (payload) => aggregate(payload || {}))
    ctx.bus.onRequest('tasks.detail', async (payload = {}) => {
      if (!payload.provider || !payload.id) throw Object.assign(new Error('缺少 provider/id'), { code: 'E_INVALID' })
      return callProvider(payload.provider, 'tasks.detail', { id: payload.id })
    })
    ctx.bus.onRequest('tasks.logs', async (payload = {}) => {
      if (!payload.provider || !payload.id) throw Object.assign(new Error('缺少 provider/id'), { code: 'E_INVALID' })
      return callProvider(payload.provider, 'tasks.logs', { id: payload.id, tail: payload.tail ?? 200 })
    })
    ctx.bus.onRequest('tasks.cancel', async (payload = {}) => {
      if (!payload.provider || !payload.id) throw Object.assign(new Error('缺少 provider/id'), { code: 'E_INVALID' })
      const result = await callProvider(payload.provider, 'tasks.cancel', { id: payload.id })
      send('tasks.changed', { reason: 'cancel' })
      return result
    })
    for (const action of ['pause', 'resume']) {
      ctx.bus.onRequest(`tasks.${action}`, async (payload = {}) => {
        if (!payload.provider || !payload.id) throw Object.assign(new Error('缺少 provider/id'), { code: 'E_INVALID' })
        const result = await callProvider(payload.provider, `tasks.${action}`, { id: payload.id })
        send('tasks.changed', { reason: action })
        return result
      })
    }
    ctx.bus.onRequest('tasks.open', (payload) => openWindow(payload || {}))
    ctx.bus.onRequest('command.execute', async (payload = {}) => {
      if (payload.commandId === 'tasks.open') return openWindow()
      throw Object.assign(new Error(`未知命令：${payload.commandId || ''}`), { code: 'E_INVALID' })
    })
    ctx.bus.onRequest('tasks.seen', () => {
      setUnread(0)
      return { ok: true }
    })
    ctx.bus.onRequest('tasks.settings.get', () => ({ notify: notifyEnabled() }))
    ctx.bus.onRequest('tasks.settings.set', (payload = {}) => {
      if (typeof payload.notify === 'boolean') ctx.storage.set(NOTIFY_KEY, payload.notify)
      return { notify: notifyEnabled() }
    })

    ctx.onDispose(() => {
      disposed = true
      if (timer) clearInterval(timer)
      timer = null
    })

    void discover()
      .then(() => {
        if (disposed) return
        timer = setInterval(() => void poll(), POLL_MS)
        void poll()
      })
      .catch((error) => ctx.log(`任务来源发现失败：${messageOf(error)}`))
  },
}
