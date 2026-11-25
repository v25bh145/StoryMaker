'use strict'

/**
 * 设置项的归一化与密钥卫生。
 *
 * 密钥只在「启动/重启守护进程」这一条路径上以 env 注入；日志与事件里只允许出现
 * 「已配置 / 未配置」。任何需要写日志的对象都要先过 `describe()` 或 `redact()`。
 */

const DEFAULT_MAX_WORKERS = 2
const FIELD_KEYS = ['deepseekKey', 'glmKey', 'pythonPath', 'port', 'maxWorkers']

function asString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const port = Number(input.port)
  const maxWorkers = Number(input.maxWorkers)
  return {
    deepseekKey: asString(input.deepseekKey),
    glmKey: asString(input.glmKey),
    pythonPath: asString(input.pythonPath),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
    maxWorkers:
      Number.isInteger(maxWorkers) && maxWorkers > 0 && maxWorkers <= 8 ? maxWorkers : DEFAULT_MAX_WORKERS,
  }
}

/** 合并 patch，空字符串表示「清掉这个值」。 */
function mergeSettings(current, patch) {
  const base = normalizeSettings(current)
  if (!patch || typeof patch !== 'object') return base
  const next = { ...base }
  for (const key of FIELD_KEYS) {
    if (!(key in patch)) continue
    const value = patch[key]
    if (key === 'port' || key === 'maxWorkers') {
      next[key] = Number(value)
    } else {
      next[key] = asString(value)
    }
  }
  return normalizeSettings(next)
}

function buildEnv(settings, base = process.env) {
  const env = { ...base }
  const normalized = normalizeSettings(settings)
  if (normalized.deepseekKey) env.DEEPSEEK_API_KEY = normalized.deepseekKey
  if (normalized.glmKey) env.GLM_API_KEY = normalized.glmKey
  env.STORYDB_MAX_WORKERS = String(normalized.maxWorkers)
  return env
}

/** 只描述「配没配」，绝不回显内容。 */
function describe(settings) {
  const normalized = normalizeSettings(settings)
  return {
    deepseek: normalized.deepseekKey || process.env.DEEPSEEK_API_KEY ? '已配置' : '未配置',
    glm: normalized.glmKey || process.env.GLM_API_KEY ? '已配置' : '未配置',
    python: normalized.pythonPath ? '自定义' : '默认',
    maxWorkers: normalized.maxWorkers,
  }
}

/** 给 UI 的安全视图：密钥换成布尔。 */
function publicView(settings) {
  const normalized = normalizeSettings(settings)
  return {
    pythonPath: normalized.pythonPath,
    port: normalized.port,
    maxWorkers: normalized.maxWorkers,
    hasDeepseekKey: Boolean(normalized.deepseekKey || process.env.DEEPSEEK_API_KEY),
    hasGlmKey: Boolean(normalized.glmKey || process.env.GLM_API_KEY),
  }
}

/** 兜底：把已知密钥从任意文本里抹掉（日志、错误消息、事件都过一遍）。 */
function redact(text, settings) {
  const normalized = normalizeSettings(settings)
  let output = String(text ?? '')
  for (const key of [normalized.deepseekKey, normalized.glmKey, process.env.DEEPSEEK_API_KEY, process.env.GLM_API_KEY]) {
    if (key && key.length >= 6) output = output.split(key).join('***')
  }
  return output
}

module.exports = {
  DEFAULT_MAX_WORKERS,
  normalizeSettings,
  mergeSettings,
  buildEnv,
  describe,
  publicView,
  redact,
}
