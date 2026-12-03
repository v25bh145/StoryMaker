'use strict'

const { catalog, modelLimits, providerChoices, LEGACY_PROVIDER } = require('./model-catalog')

const DEFAULT_MAX_WORKERS = 2
const MODELS = { llm: { legacyKey: 'deepseekKey' }, vlm: { legacyKey: 'glmKey' } }

const asString = (value) => typeof value === 'string' ? value.trim() : ''
const tokenCount = (value) => {
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return Number.isSafeInteger(count) && count > 0 ? count : undefined
}

function savedLimits(value) {
  const contextTokens = tokenCount(value.contextTokens)
  const maxOutputTokens = tokenCount(value.maxOutputTokens)
  return {
    ...(contextTokens ? { contextTokens } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  }
}

function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const port = Number(input.port)
  const maxWorkers = Number(input.maxWorkers)
  const models = {}
  for (const [kind, { legacyKey }] of Object.entries(MODELS)) {
    const saved = input[kind] ?? {}
    const key = asString(saved.key ?? input[legacyKey])
    const baseUrl = asString(saved.baseUrl)
    const model = asString(saved.model)
    const provenance = saved.provider || (!baseUrl && !model && key ? LEGACY_PROVIDER[kind] : '')
    const entry = Object.hasOwn(catalog, provenance) ? catalog[provenance] : null
    models[kind] = {
      baseUrl: entry?.[kind] ? entry.baseUrl : baseUrl,
      model: model || entry?.[kind]?.[0]?.id || '',
      key,
      ...(entry?.[kind] ? { provider: provenance, reasoning: asString(saved.reasoning) } : savedLimits(saved)),
    }
  }
  return {
    ...models,
    pythonPath: asString(input.pythonPath),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
    maxWorkers: Number.isInteger(maxWorkers) && maxWorkers > 0 && maxWorkers <= 8 ? maxWorkers : DEFAULT_MAX_WORKERS,
  }
}

function customEndpoint(baseUrl) {
  let endpoint
  try { endpoint = new URL(baseUrl) } catch { throw Object.assign(new Error('模型 API 地址格式无效'), { code: 'E_INVALID' }) }
  if (!['http:', 'https:'].includes(endpoint.protocol) || !endpoint.hostname || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw Object.assign(new Error('请填写不含认证信息、查询参数和片段的 HTTP(S) API 地址'), { code: 'E_INVALID' })
  }
  return endpoint
}

async function fetchModels(settings, { kind, baseUrl, key, clearKey } = {}) {
  if (!Object.hasOwn(MODELS, kind)) {
    throw Object.assign(new Error('请选择文本或视觉模型'), { code: 'E_INVALID' })
  }
  const address = asString(baseUrl).replace(/\/+$/, '')
  const endpoint = customEndpoint(address)
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + '/models'
  const saved = normalizeSettings(settings)[kind]
  const token = clearKey ? '' : asString(key) || (!saved.provider && saved.baseUrl.replace(/\/+$/, '') === address ? saved.key : '')
  let response
  try {
    response = await fetch(endpoint, {
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    })
  } catch {
    throw Object.assign(new Error('无法连接模型列表，请检查 API 地址和网络'), { code: 'E_MODELS' })
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    const message = [401, 403].includes(response.status) ? '无法获取模型，请检查 API 密钥' : `无法获取模型（HTTP ${response.status}）`
    throw Object.assign(new Error(message), { code: 'E_MODELS' })
  }
  const payload = await response.json().catch(() => null)
  if (!Array.isArray(payload?.data)) {
    throw Object.assign(new Error('API 未返回可读取的模型列表'), { code: 'E_MODELS' })
  }
  const models = new Map()
  for (const entry of payload.data) {
    const id = asString(entry?.id)
    if (!id) continue
    const previous = models.get(id) || {}
    const contextTokens = [entry.context_window, entry.context_length, entry.max_context_length,
      entry.context_tokens, entry.contextTokens, entry.top_provider?.context_length].map(tokenCount).find(Boolean)
    const maxOutputTokens = [entry.max_output_tokens, entry.max_completion_tokens, entry.max_tokens,
      entry.maxOutputTokens, entry.top_provider?.max_completion_tokens].map(tokenCount).find(Boolean)
    models.set(id, { ...previous, ...savedLimits({ contextTokens, maxOutputTokens }) })
  }
  return { models: [...models.keys()].sort().map((id) => ({ id, ...modelLimits(id), ...models.get(id) })) }
}

function mergeSettings(current, patch) {
  const base = normalizeSettings(current)
  if (!patch || typeof patch !== 'object') return base
  const next = normalizeSettings({ ...base, ...patch })
  for (const [kind, { legacyKey }] of Object.entries(MODELS)) {
    const model = patch[kind] ?? {}
    const initial = base[kind]
    const provider = model.provider === 'custom' ? undefined : model.provider ?? (model.baseUrl === undefined ? initial.provider : undefined)
    if (provider !== undefined) {
      const entry = Object.hasOwn(catalog, provider) ? catalog[provider] : null
      const selected = entry?.[kind]?.find((item) => item.id === (model.model ?? initial.model))
      const reasoning = asString(model.reasoning ?? initial.reasoning)
      if (!selected || (reasoning && !selected.thinking.includes(reasoning))) {
        throw Object.assign(new Error('所选提供商不支持该模型或思考强度'), { code: 'E_INVALID' })
      }
      const sameEndpoint = initial.baseUrl === entry.baseUrl
      next[kind] = { provider, baseUrl: entry.baseUrl, model: selected.id, reasoning, key: asString(model.key ?? patch[legacyKey] ?? (sameEndpoint ? initial.key : '')) }
      continue
    }

    const baseUrl = asString(model.baseUrl ?? initial.baseUrl).replace(/\/+$/, '')
    if (model.provider === 'custom' && !baseUrl) {
      throw Object.assign(new Error('请填写自定义 API 地址'), { code: 'E_INVALID' })
    }
    if (baseUrl) customEndpoint(baseUrl)
    const name = asString(model.model ?? initial.model)
    const previousLimits = initial.baseUrl === baseUrl && initial.model === name ? initial : {}
    next[kind] = {
      baseUrl,
      model: name,
      key: asString(model.key ?? patch[legacyKey] ?? (initial.baseUrl === baseUrl ? initial.key : '')),
      ...savedLimits({ ...previousLimits, ...model }),
    }
    if (baseUrl && !next[kind].model) {
      throw Object.assign(new Error('自定义 API 地址需要填写模型名称'), { code: 'E_INVALID' })
    }
  }
  return normalizeSettings(next)
}

function buildEnv(settings, base = process.env) {
  return { ...base, STORYDB_MAX_WORKERS: String(normalizeSettings(settings).maxWorkers) }
}

function jobModels(settings) {
  const normalized = normalizeSettings(settings)
  return Object.fromEntries(Object.keys(MODELS).flatMap((kind) => {
    const { baseUrl, model, key, provider, reasoning } = normalized[kind]
    if (!baseUrl || !model || !key) return []
    return [[kind, { baseUrl, model, apiKey: key, ...(provider ? { provider } : {}), ...(reasoning ? { reasoning } : {}),
      ...modelLimits(model), ...savedLimits(normalized[kind]) }]]
  }))
}

function publicView(settings) {
  const normalized = normalizeSettings(settings)
  const models = {}
  for (const kind of Object.keys(MODELS)) {
    const { baseUrl, model, provider, reasoning, key } = normalized[kind]
    models[kind] = { baseUrl, model, provider: provider || (baseUrl ? 'custom' : ''), reasoning: reasoning || '', hasKey: Boolean(key),
      ...modelLimits(model), ...savedLimits(normalized[kind]) }
  }
  return { ...models, pythonPath: normalized.pythonPath, port: normalized.port, maxWorkers: normalized.maxWorkers }
}

function describe(settings) {
  const view = publicView(settings)
  return {
    llm: view.llm.hasKey ? '已配置' : '未配置',
    vlm: view.vlm.hasKey ? '已配置' : '未配置',
    python: view.pythonPath ? '自定义' : '默认',
    maxWorkers: view.maxWorkers,
  }
}

function redact(text, settings) {
  const normalized = normalizeSettings(settings)
  let output = String(text ?? '')
  for (const kind of Object.keys(MODELS)) {
    const key = normalized[kind].key
    if (key.length >= 6) output = output.split(key).join('***')
  }
  return output
}

module.exports = { DEFAULT_MAX_WORKERS, normalizeSettings, mergeSettings, buildEnv, jobModels, describe, publicView, redact, providerChoices, fetchModels }
