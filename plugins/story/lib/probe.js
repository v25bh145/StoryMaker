'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { spawn } = require('node:child_process')

const PROBE_TIMEOUT_MS = 15_000
const MAX_BUFFER = 2 * 1024 * 1024
const cache = new Map()

function runProbe(python, paths, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const archive = process.resourcesPath && path.join(process.resourcesPath, 'app.asar')
    const directory = archive && __dirname.startsWith(`${archive}${path.sep}`)
      ? `${archive}.unpacked${__dirname.slice(archive.length)}`
      : __dirname
    const script = path.join(directory, 'probe.py')
    const child = spawn(python.command, [...(python.args ?? []), script], {
      cwd: directory,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const out = []
    const err = []
    let size = 0
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 已经退出。
      }
      finish(Object.assign(new Error(`探测超时（${timeoutMs}ms）`), { code: 'E_STORY_TIMEOUT' }))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BUFFER) {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        finish(Object.assign(new Error('探测输出过大'), { code: 'E_STORY' }))
        return
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', (error) => finish(Object.assign(error, { code: 'E_STORY' })))
    child.on('close', (code) => {
      if (settled) return
      const text = Buffer.concat(out).toString('utf8').trim()
      if (code !== 0) {
        finish(Object.assign(new Error(Buffer.concat(err).toString('utf8').trim() || `探测进程退出 ${code}`), { code: 'E_STORY' }))
        return
      }
      try {
        finish(null, JSON.parse(text))
      } catch (error) {
        finish(Object.assign(new Error(`探测输出不是 JSON：${text.slice(0, 200)}`), { code: 'E_STORY', cause: error }))
      }
    })
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE') finish(Object.assign(error, { code: 'E_STORY' }))
    })
    child.stdin.end(JSON.stringify({ paths }))
  })
}

async function statKey(target) {
  const stat = await fs.stat(target)
  return { mtimeMs: stat.mtimeMs, size: stat.size }
}

/**
 * 批量探测；同 path + mtime + size 命中缓存。
 * 返回与入参同序的结果数组。
 */
async function probePaths(python, paths, options = {}) {
  const list = (Array.isArray(paths) ? paths : []).map((item) => path.resolve(String(item)))
  const results = new Array(list.length)
  const pending = []
  for (let index = 0; index < list.length; index += 1) {
    const target = list[index]
    let key
    try {
      key = await statKey(target)
    } catch (error) {
      results[index] = {
        path: target,
        kind: 'error',
        schemaVersion: 0,
        title: path.basename(target).replace(/\.db$/i, ''),
        needsMigration: false,
        error: error && error.message ? String(error.message) : '文件不可读',
      }
      continue
    }
    const hit = cache.get(target)
    if (hit && hit.mtimeMs === key.mtimeMs && hit.size === key.size) {
      results[index] = hit.result
      continue
    }
    pending.push({ index, target, key })
  }
  if (pending.length > 0) {
    const payload = await runProbe(python, pending.map((item) => item.target), options.timeoutMs)
    const found = Array.isArray(payload?.results) ? payload.results : []
    for (let index = 0; index < pending.length; index += 1) {
      const item = pending[index]
      const result = found[index] || {
        path: item.target,
        kind: 'error',
        schemaVersion: 0,
        title: path.basename(item.target).replace(/\.db$/i, ''),
        needsMigration: false,
        error: '探测没有返回结果',
      }
      results[item.index] = result
      cache.set(item.target, { ...item.key, result })
    }
  }
  return results
}

module.exports = { probePaths, runProbe, cache }
