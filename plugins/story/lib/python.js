'use strict'

/**
 * storyDB 的 Python 运行时定位。只回答「拿哪个解释器去起 `storydb.serve`」。
 *
 * 优先级：`STORYMAKER_STORY_PYTHON`（开发态/调试）→ 应用内置的 `resources/python/bin/python3`。
 * 找不到就抛 `E_STORY_PYTHON_NOT_FOUND`，附「运行 pnpm run prepare:python」的提示。
 */

const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { storyError } = require('./errors')

const HINT = '在 Apple Silicon Mac 上运行 `pnpm run prepare:python --download`，或把 STORYMAKER_STORY_PYTHON 指向已安装 StoryDB 的 Python'
const MIN_VERSION = [3, 11]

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

function parseVersion(text) {
  const match = String(text ?? '').match(/(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

function compareVersion(actual, required) {
  for (let index = 0; index < required.length; index += 1) {
    const left = actual[index] ?? 0
    const right = required[index] ?? 0
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

function defaultProbe(command, args) {
  const code = 'import sys;print(".".join(str(x) for x in sys.version_info[:3]))'
  const output = execFileSync(command, [...args, '-c', code], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return output.trim()
}

function defaultCheckStorydb(command, args) {
  execFileSync(command, [...args, '-c', 'import storydb'], {
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
}

/**
 * @returns {{ ok: true, command: string, args: string[], version: string, source: string }}
 */
function resolvePython(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const existsSync = options.existsSync ?? fs.existsSync
  const accessSync = options.accessSync ?? fs.accessSync
  const probeVersion = options.probeVersion ?? defaultProbe
  const checkStorydb = options.checkStorydb ?? false
  const verifyStorydb = options.verifyStorydb ?? defaultCheckStorydb
  // 打包后运行时在 <app>/Contents/Resources/python；开发态在仓库的 resources/python。
  // 两个根都可能，按顺序试。
  const roots = [
    ...(Array.isArray(options.resourcesPaths) ? options.resourcesPaths : []),
    ...(options.resourcesPath ? [options.resourcesPath] : []),
  ].filter((root) => typeof root === 'string' && root)

  const tried = []
  const candidates = []

  const override = String(env.STORYMAKER_STORY_PYTHON ?? '').trim()
  if (override) {
    // A literal executable path may contain spaces or Windows backslashes.
    const parts = existsSync(override) ? [override] : splitCommandLine(override)
    if (parts.length > 0) {
      candidates.push({ source: 'env', command: parts[0], args: parts.slice(1) })
    }
  }

  const exe = platform === 'win32' ? 'python.exe' : 'python3'
  for (const root of new Set(roots)) {
    for (const directory of platform === 'win32' ? ['python', 'python-win-x64'] : ['python']) {
      candidates.push({
        source: 'bundled',
        command: path.join(root, directory, 'bin', exe),
        // 保持已签名的运行时资源只读；Windows 的管道还需要明确使用 UTF-8。
        args: platform === 'win32' ? ['-B', '-X', 'utf8'] : ['-B'],
      })
    }
  }

  for (const candidate of candidates) {
    tried.push(candidate.command)
    let exists = false
    try {
      exists = Boolean(existsSync(candidate.command))
    } catch {
      exists = false
    }
    if (!exists) continue

    if (platform !== 'win32' && typeof accessSync === 'function') {
      try {
        accessSync(candidate.command, fs.constants.X_OK)
      } catch {
        continue
      }
    }

    let version = null
    try {
      version = parseVersion(probeVersion(candidate.command, candidate.args))
    } catch {
      continue
    }
    if (!version) continue

    if (compareVersion(version, MIN_VERSION) < 0) {
      throw storyError(
        'E_STORY_PYTHON_TOO_OLD',
        `Python ${version.join('.')} 太旧，storyDB 需要 3.11 或更新`,
        { version: version.join('.'), required: MIN_VERSION.join('.'), hint: HINT, tried },
      )
    }

    if (checkStorydb) {
      try {
        verifyStorydb(candidate.command, candidate.args)
      } catch (error) {
        const detail = String(error && error.stderr ? error.stderr : error?.message ?? error).trim()
        throw storyError('E_STORY_IMPORT', `这个 Python 里 import 不到 storydb：${detail.split('\n').pop() ?? ''}`, {
          command: candidate.command,
          hint: HINT,
          tried,
        })
      }
    }

    return {
      ok: true,
      command: candidate.command,
      args: candidate.args,
      version: version.join('.'),
      source: candidate.source,
      tried,
    }
  }

  throw storyError('E_STORY_PYTHON_NOT_FOUND', '没有找到可用的 Python 运行时', { tried, hint: HINT })
}

module.exports = { resolvePython, splitCommandLine, parseVersion, compareVersion, MIN_VERSION, HINT }
