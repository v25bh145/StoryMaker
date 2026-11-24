'use strict'

/**
 * 把「故事服务」暴露给对话里的 agent：按 ACP 的 `mcpServers` 拼一个 http server 条目。
 *
 * 形状来自 dsh 的校验（`acp-index.js`）：
 * - `type: 'http'` 走 streamable-http，`url` 必填；
 * - `headers` 必须是 `{ name, value }` **数组**——dsh 用 `entriesToRecord` 遍历，
 *   传对象会直接 TypeError；
 * - `name` 会被规范化成 /[A-Za-z0-9_-]{1,32}/，所以固定用 `story`（工具名会是
 *   `mcp__story__build_text` 这类）。
 *
 * 探测失败**不抛**：agent 这一轮没有故事工具也要能正常对话。
 */

const STORY_PLUGIN = 'plugin:story'
const ENDPOINT_TOPIC = 'story.mcp.endpoint'
const SERVER_NAME = 'story'
const DEFAULT_PROBE_TIMEOUT_MS = 1_200

function cleanHeaders(headers) {
  if (!Array.isArray(headers)) return []
  const seen = new Set()
  const items = []
  for (const header of headers) {
    if (!header || typeof header !== 'object') continue
    const name = typeof header.name === 'string' ? header.name.trim() : ''
    const value = typeof header.value === 'string' ? header.value : ''
    if (!name || !value) continue
    // dsh 校验 name 不能有 '=' 或 NUL；value 里的 NUL 同样会把 HTTP 头写坏。
    if (name.includes('=') || name.includes('\u0000')) continue
    if (value.includes('\u0000')) continue
    if (seen.has(name)) continue
    seen.add(name)
    items.push({ name, value })
  }
  return items
}

/** 健康端点 → mcpServers 条目；不健康返回 null。 */
function toMcpServer(endpoint) {
  if (!endpoint || typeof endpoint !== 'object') return null
  if (endpoint.ok !== true) return null
  const url = typeof endpoint.url === 'string' ? endpoint.url.trim() : ''
  if (!url) return null
  return { type: 'http', name: SERVER_NAME, url, headers: cleanHeaders(endpoint.headers) }
}

/**
 * 问故事插件要一份「当前能不能用」的端点，再决定这次 session/new 带不带。
 * 返回 `{ servers, reason }`：`servers` 为空时 `reason` 用来给用户看。
 */
async function resolveStoryMcpServers(options = {}) {
  const bus = options.bus
  const log = options.log ?? (() => {})
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS
  if (!bus || typeof bus.request !== 'function') return { servers: [], reason: '没有总线，无法探测故事服务' }

  let endpoint
  try {
    endpoint = await bus.request(STORY_PLUGIN, ENDPOINT_TOPIC, undefined, { timeoutMs })
  } catch (error) {
    log(`探测故事服务失败：${error && error.message}`)
    return { servers: [], reason: (error && error.message) || '故事服务未响应' }
  }

  const server = toMcpServer(endpoint)
  if (server) return { servers: [server], reason: null }
  const reason =
    endpoint && typeof endpoint.reason === 'string' && endpoint.reason
      ? endpoint.reason
      : '故事服务未就绪'
  return { servers: [], reason }
}

module.exports = {
  STORY_PLUGIN,
  ENDPOINT_TOPIC,
  SERVER_NAME,
  DEFAULT_PROBE_TIMEOUT_MS,
  cleanHeaders,
  toMcpServer,
  resolveStoryMcpServers,
}
