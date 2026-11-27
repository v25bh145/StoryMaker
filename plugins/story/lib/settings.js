'use strict'

const DEFAULT_MAX_WORKERS = 2
const MODELS = { llm: { legacyKey: 'deepseekKey', legacyEnv: 'DEEPSEEK_API_KEY' }, vlm: { legacyKey: 'glmKey', legacyEnv: 'GLM_API_KEY' } }

const asString = (value) => typeof value === 'string' ? value.trim() : ''

function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const port = Number(input.port)
  const maxWorkers = Number(input.maxWorkers)
  const models = {}
  for (const [kind, { legacyKey }] of Object.entries(MODELS)) {
    models[kind] = {
      baseUrl: asString(input[kind]?.baseUrl),
      model: asString(input[kind]?.model),
      key: asString(input[kind]?.key ?? input[legacyKey]),
    }
  }
  return {
    ...models,
    pythonPath: asString(input.pythonPath),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
    maxWorkers: Number.isInteger(maxWorkers) && maxWorkers > 0 && maxWorkers <= 8 ? maxWorkers : DEFAULT_MAX_WORKERS,
  }
}

function mergeSettings(current, patch) {
  const base = normalizeSettings(current)
  if (!patch || typeof patch !== 'object') return base
  const next = normalizeSettings({ ...base, ...patch })
  for (const [kind, { legacyKey }] of Object.entries(MODELS)) {
    const model = patch[kind] ?? {}
    const initial = base[kind]
    const baseUrl = asString(model.baseUrl ?? initial.baseUrl).replace(/\/+$/, '')
    if (baseUrl) {
      let endpoint
      try { endpoint = new URL(baseUrl) } catch { throw Object.assign(new Error('模型 API 地址格式无效'), { code: 'E_INVALID' }) }
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw Object.assign(new Error('请填写不含认证信息、查询参数和片段的 HTTP(S) API 地址'), { code: 'E_INVALID' })
      }
    }
    next[kind] = {
      baseUrl,
      model: asString(model.model ?? initial.model),
      key: asString(model.key ?? patch[legacyKey] ?? (initial.baseUrl === baseUrl ? initial.key : '')),
    }
    if (baseUrl && !next[kind].model) {
      throw Object.assign(new Error('自定义 API 地址需要填写模型名称'), { code: 'E_INVALID' })
    }
  }
  return next
}

function buildEnv(settings, base = process.env) {
  const env = { ...base }
  const normalized = normalizeSettings(settings)
  for (const [kind, { legacyEnv }] of Object.entries(MODELS)) {
    const { key, model, baseUrl } = normalized[kind]
    const prefix = `STORYDB_${kind.toUpperCase()}`
    if (baseUrl) {
      env[`${prefix}_BASE_URL`] = baseUrl
      if (!key) delete env[`${prefix}_API_KEY`]
    }
    if (model) env[`${prefix}_MODEL`] = model
    if (key) {
      env[`${prefix}_API_KEY`] = key
      if (!baseUrl && !env[`${prefix}_BASE_URL`]) env[legacyEnv] = key
    }
  }
  env.STORYDB_MAX_WORKERS = String(normalized.maxWorkers)
  return env
}

function publicView(settings) {
  const normalized = normalizeSettings(settings)
  const env = buildEnv(normalized)
  const models = {}
  for (const [kind, { legacyEnv }] of Object.entries(MODELS)) {
    const prefix = `STORYDB_${kind.toUpperCase()}`
    const baseUrl = env[`${prefix}_BASE_URL`] || ''
    models[kind] = {
      baseUrl,
      model: env[`${prefix}_MODEL`] || '',
      hasKey: Boolean(env[`${prefix}_API_KEY`] || (!baseUrl && env[legacyEnv])),
    }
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
  for (const [kind, { legacyEnv }] of Object.entries(MODELS)) {
    for (const key of [normalized[kind].key, process.env[legacyEnv], process.env[`STORYDB_${kind.toUpperCase()}_API_KEY`]]) {
      if (key && key.length >= 6) output = output.split(key).join('***')
    }
  }
  return output
}

module.exports = { DEFAULT_MAX_WORKERS, normalizeSettings, mergeSettings, buildEnv, describe, publicView, redact }
