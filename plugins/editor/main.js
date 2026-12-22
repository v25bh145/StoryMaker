'use strict'

/**
 * 编辑器插件主进程模块：读写文本文件、检测外部修改。
 * 不保存未保存的编辑缓冲；冲突检测交给 expectedMtimeMs。
 */

const fsp = require('node:fs').promises
const path = require('node:path')
const chokidar = require('chokidar')

const MAX_FILE_BYTES = 5 * 1024 * 1024
const SCAN_BYTES = 8 * 1024
const MTIME_TOLERANCE_MS = 2

const fail = (code, message, details) =>
  Object.assign(new Error(message), details === undefined ? { code } : { code, details })

const isBinary = (buffer) => {
  const scan = buffer.subarray(0, Math.min(buffer.length, SCAN_BYTES))
  return scan.includes(0)
}

module.exports = {
  activate(ctx) {
    /** @type {Map<string, { watcher: import('chokidar').FSWatcher, windows: Set<string> }>} */
    const watchers = new Map()

    const emitToWindow = (windowId, topic, payload) => {
      ctx.bus.emit(`win:${windowId}`, topic, payload)
    }

    const stopWatcher = async (target) => {
      const record = watchers.get(target)
      if (!record) return
      await record.watcher.close()
      watchers.delete(target)
    }

    const watch = async (target, windowId) => {
      let record = watchers.get(target)
      if (!record) {
        const watcher = chokidar.watch(target, {
          ignoreInitial: true,
          awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 60 },
        })
        record = { watcher, windows: new Set() }
        watcher.on('change', () => {
          void fsp.stat(target).then(
            (stat) => {
              for (const id of record.windows) {
                emitToWindow(id, 'editor.changed', { path: target, mtimeMs: stat.mtimeMs, size: stat.size })
              }
            },
            () => {
              for (const id of record.windows) emitToWindow(id, 'editor.changed', { path: target, missing: true })
            },
          )
        })
        watcher.on('unlink', () => {
          for (const id of record.windows) emitToWindow(id, 'editor.changed', { path: target, missing: true })
        })
        watchers.set(target, record)
      }
      if (windowId) record.windows.add(windowId)
    }

    const readFile = async (payload) => {
      const target = String((payload && payload.path) || '')
      if (!target) throw fail('E_INVALID', '缺少 path')
      let stat
      try {
        stat = await fsp.stat(target)
      } catch (error) {
        // 「文件已经不在了」和「读不了」要分开：前者可以另存为，后者只能报错。
        const code = error && error.code === 'ENOENT' ? 'E_NOT_FOUND' : 'E_IO'
        throw fail(code, `无法读取 ${path.basename(target)}：${error.message}`)
      }
      if (!stat.isFile()) throw fail('E_INVALID', `${target} 不是文件`)
      if (stat.size > MAX_FILE_BYTES) {
        throw fail('E_INVALID', `文件超过 5MB，编辑器不打开`)
      }
      const buffer = await fsp.readFile(target)
      if (isBinary(buffer)) throw fail('E_INVALID', '这是二进制文件，编辑器不打开')
      return {
        path: target,
        content: buffer.toString('utf8'),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      }
    }

    const writeFile = async (payload) => {
      const target = String((payload && payload.path) || '')
      const content = payload && typeof payload.content === 'string' ? payload.content : null
      if (!target) throw fail('E_INVALID', '缺少 path')
      if (content === null) throw fail('E_INVALID', '缺少 content')
      const bytes = Buffer.byteLength(content, 'utf8')
      if (bytes > MAX_FILE_BYTES) throw fail('E_INVALID', '内容超过 5MB，未保存')

      let stat = null
      try {
        stat = await fsp.stat(target)
      } catch {
        stat = null
      }

      const expected = payload && typeof payload.expectedMtimeMs === 'number' ? payload.expectedMtimeMs : null
      if (stat && expected !== null && Math.abs(stat.mtimeMs - expected) > MTIME_TOLERANCE_MS) {
        throw fail('E_CONFLICT', '文件已被外部修改，保存取消', { mtimeMs: stat.mtimeMs })
      }

      const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`)
      try {
        await fsp.writeFile(temp, content, 'utf8')
        if (stat) {
          try {
            await fsp.chmod(temp, stat.mode)
          } catch {
            // 权限复制失败不影响内容写入。
          }
        }
        await fsp.rename(temp, target)
      } catch (error) {
        await fsp.rm(temp, { force: true }).catch(() => undefined)
        throw fail('E_IO', `保存失败：${error.message}`)
      }

      const next = await fsp.stat(target)
      return { path: target, mtimeMs: next.mtimeMs, size: next.size }
    }

    const statFile = async (payload) => {
      const target = String((payload && payload.path) || '')
      if (!target) throw fail('E_INVALID', '缺少 path')
      try {
        const stat = await fsp.stat(target)
        return { path: target, exists: true, size: stat.size, mtimeMs: stat.mtimeMs }
      } catch {
        return { path: target, exists: false }
      }
    }

    ctx.bus.onRequest('editor.readFile', readFile)
    ctx.bus.onRequest('editor.writeFile', writeFile)
    ctx.bus.onRequest('editor.stat', statFile)
    ctx.bus.onRequest('editor.watch', async (payload, from) => {
      const target = String((payload && payload.path) || '')
      if (!target) throw fail('E_INVALID', '缺少 path')
      const windowId = from.startsWith('win:') ? from.slice('win:'.length) : ''
      await watch(target, windowId)
      return { ok: true }
    })
    ctx.bus.onRequest('editor.unwatch', async (payload) => {
      const target = String((payload && payload.path) || '')
      if (target) await stopWatcher(target)
      return { ok: true }
    })
    ctx.bus.onRequest('command.execute', async (payload) => {
      const commandId = payload && payload.commandId
      throw fail('E_UNKNOWN_TOPIC', `命令 ${String(commandId)} 由窗口界面处理`)
    })

    ctx.onDispose(async () => {
      for (const record of watchers.values()) await record.watcher.close()
      watchers.clear()
    })
    ctx.log('编辑器插件已激活')
  },
}
