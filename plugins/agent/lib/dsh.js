'use strict'

/**
 * dsh 的定位。只负责回答「拿什么命令去起 ACP」，不碰进程。
 *
 * 优先级：STORYMAKER_AGENT_DSH（测试/调试）→ 代理配置里的 command → PATH → macOS 上的
 * DeepSeek Harness.app 内置运行时。
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP_NAME = 'DeepSeek Harness.app'
const BUNDLED_DSH = 'dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'

/** 支持双引号、单引号与反斜杠转义；不做变量展开。 */
function splitCommandLine(input) {
  const text = String(input ?? '').trim()
  if (!text) return []
  const parts = []
  let current = ''
  let quote = null
  let escaping = false
  for (const char of text) {
    if (escaping) {
      current += char
      escaping = false
      continue
    }
    if (char === '\\' && quote !== "'") {
      escaping = true
      continue
    }
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current) parts.push(current)
  return parts
}

function isFile(target, deps) {
  try {
    return deps.existsSync(target)
  } catch {
    return false
  }
}

function isExecutable(target, deps) {
  try {
    deps.accessSync(target, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findOnPath(name, deps) {
  const pathValue = deps.env.PATH ?? ''
  const extensions = deps.platform === 'win32' ? ['', '.cmd', '.exe', '.bat'] : ['']
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue
    for (const extension of extensions) {
      const candidate = path.join(dir, `${name}${extension}`)
      if (isExecutable(candidate, deps)) return candidate
    }
  }
  return null
}

function appBundleCommands(deps) {
  const homes = ['/Applications', path.join(deps.homedir, 'Applications')]
  const result = []
  for (const base of homes) {
    const app = path.join(base, APP_NAME)
    if (!isFile(app, deps)) continue
    const binary = path.join(app, 'Contents', 'MacOS', APP_NAME.replace(/\.app$/, ''))
    const asar = path.join(app, 'Contents', 'Resources', 'app.asar', BUNDLED_DSH)
    if (isFile(binary, deps) && isFile(asar, deps)) {
      result.push({ binary, asar, app })
    }
  }
  return result
}

/**
 * @returns {{ok: true, source: string, command: string, args: string[], env: object, detail: string}
 *          | {ok: false, error: string, tried: string[]}}
 */
function detectDsh(options = {}) {
  const deps = {
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    homedir: options.homedir ?? os.homedir(),
    existsSync: options.existsSync ?? fs.existsSync,
    accessSync: options.accessSync ?? fs.accessSync,
  }
  const tried = []

  const override = deps.env.STORYMAKER_AGENT_DSH
  if (override && String(override).trim()) {
    const parts = splitCommandLine(override)
    if (parts.length > 0) {
      return {
        ok: true,
        source: 'env',
        command: parts[0],
        args: [...parts.slice(1), '--profile', 'acp'],
        env: {},
        detail: `STORYMAKER_AGENT_DSH=${override}`,
      }
    }
  }

  if (options.configured && String(options.configured).trim()) {
    const parts = splitCommandLine(options.configured)
    if (parts.length > 0) {
      return {
        ok: true,
        source: 'config',
        command: parts[0],
        args: [...parts.slice(1), '--profile', 'acp'],
        env: {},
        detail: `代理配置: ${options.configured}`,
      }
    }
    tried.push(`代理配置: ${options.configured}`)
  }

  const onPath = findOnPath('dsh', deps)
  if (onPath) {
    return {
      ok: true,
      source: 'path',
      command: onPath,
      args: ['--profile', 'acp'],
      env: {},
      detail: onPath,
    }
  }
  tried.push('PATH 上的 dsh')

  if (deps.platform === 'darwin') {
    const bundles = appBundleCommands(deps)
    for (const bundle of bundles) {
      return {
        ok: true,
        source: 'app',
        command: bundle.binary,
        args: [bundle.asar, '--profile', 'acp'],
        env: { ELECTRON_RUN_AS_NODE: '1' },
        detail: `${bundle.app}（内置运行时）`,
      }
    }
    tried.push(`/Applications/${APP_NAME} 内置运行时`)
  }

  return {
    ok: false,
    error: '找不到 dsh。可以安装 DeepSeek Harness 桌面端、把它加进 PATH，或在代理配置里写命令。',
    tried,
  }
}

module.exports = { detectDsh, splitCommandLine }
