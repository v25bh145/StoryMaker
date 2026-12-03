'use strict'

/**
 * 带 token 的 HTTP 客户端。只管「把请求发出去、把错误收敛成 code」。
 *
 * 错误约定：连不上/超时 → `E_STORY_SERVE_DOWN`；服务端给了 `error.code` 就原样透出；
 * 5xx 但没有 code → `E_STORY_HTTP_<status>`。
 */

const { storyError } = require('./errors')

const DEFAULT_TIMEOUT_MS = 30_000
const HEALTH_TIMEOUT_MS = 2_000
const COLD_START_TIMEOUT_MS = 15_000

function queryString(query) {
  if (!query || typeof query !== 'object') return ''
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const text = params.toString()
  return text ? `?${text}` : ''
}

function createClient(options = {}) {
  const port = options.port
  const token = options.token
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!port || !token) throw storyError('E_STORY_SERVE_DOWN', '守护进程还没起来')
  if (typeof fetchImpl !== 'function') throw storyError('E_STORY', '当前环境没有 fetch')

  const base = `http://127.0.0.1:${port}`

  async function request(method, route, body, requestOptions = {}) {
    const timeoutMs = requestOptions.timeoutMs ?? defaultTimeoutMs
    const url = `${base}${route}${queryString(requestOptions.query)}`
    let response
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(requestOptions.historySession ? { 'X-Story-History': requestOptions.historySession } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      const name = error && error.name
      if (name === 'AbortError' || name === 'TimeoutError') {
        throw storyError('E_STORY_SERVE_DOWN', `请求超时（${timeoutMs}ms）：${method} ${route}`, {
          cause: 'timeout',
        })
      }
      throw storyError('E_STORY_SERVE_DOWN', `连不上故事服务：${method} ${route}`, {
        cause: String((error && error.message) ?? error),
      })
    }

    let payload = null
    const text = await response.text()
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }
    }

    if (!response.ok) {
      const remote = payload && typeof payload === 'object' ? payload.error : null
      if (remote && typeof remote.code === 'string') {
        throw storyError(remote.code, remote.message ?? `请求失败：${route}`, remote.details)
      }
      throw storyError(`E_STORY_HTTP_${response.status}`, `请求失败（${response.status}）：${method} ${route}`)
    }

    const historyId = requestOptions.historySession ? response.headers.get('X-Story-History') : null
    return historyId ? { ...payload, historyId } : (payload ?? {})
  }

  return {
    port,
    token,
    base,
    get: (route, requestOptions) => request('GET', route, undefined, requestOptions),
    post: (route, body, requestOptions) => request('POST', route, body ?? {}, requestOptions),
    patch: (route, body, requestOptions) => request('PATCH', route, body ?? {}, requestOptions),
    del: (route, body, requestOptions) => request('DELETE', route, body, requestOptions),
    health: () => request('GET', '/api/health', undefined, { timeoutMs: HEALTH_TIMEOUT_MS }),
    shutdown: () => request('POST', '/api/shutdown', {}, { timeoutMs: 800 }),
  }
}

module.exports = { createClient, queryString, DEFAULT_TIMEOUT_MS, HEALTH_TIMEOUT_MS, COLD_START_TIMEOUT_MS }
