'use strict'

/**
 * 文件夹插件主进程模块。
 * 只做文件系统能力：读目录、建/删/改名、监听变化；界面状态由 UI 侧保存。
 */

const fs = require('node:fs')
const fsp = fs.promises
const path = require('node:path')
const chokidar = require('chokidar')

const SKIP_SEGMENTS = new Set(['.git', 'node_modules', '.DS_Store', '.Trash'])
/** 选目录要等用户操作，不能用总线的 5 秒默认超时。 */
const DIALOG_TIMEOUT_MS = 5 * 60_000
const PAGE_SIZE = 500
const MAX_PAGE_SIZE = 2000
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonc', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx',
  'css', 'scss', 'less', 'html', 'htm', 'xml', 'svg', 'yml', 'yaml', 'toml', 'ini',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php',
  'sh', 'bash', 'zsh', 'fish', 'sql', 'graphql', 'vue', 'svelte', 'gitignore',
  'env', 'lock', 'log', 'csv', 'tsv',
])

const fail = (code, message) => Object.assign(new Error(message), { code })

const isSkipped = (target) => String(target).split(path.sep).some((segment) => SKIP_SEGMENTS.has(segment))

const entryKind = async (fullPath, dirent) => {
  if (dirent.isDirectory()) return 'directory'
  if (dirent.isFile()) return 'file'
  if (dirent.isSymbolicLink()) {
    try {
      const stat = await fsp.stat(fullPath)
      return stat.isDirectory() ? 'directory' : 'file'
    } catch {
      return 'broken'
    }
  }
  return 'other'
}

/** 目标文件/文件夹是否已经存在。 */
const exists = async (target) => {
  try {
    await fsp.access(target)
    return true
  } catch {
    return false
  }
}

/** 复制撞名时的新名字：「文件A 2.md」「文件夹A 2」。 */
const copyName = (name, index) => {
  const ext = path.extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  return `${stem} ${index}${ext}`
}

const sameDir = (a, b) => path.resolve(a) === path.resolve(b)

const assertName = (name) => {
  const value = String(name ?? '').trim()
  if (!value || value === '.' || value === '..') throw fail('E_INVALID', '名称不能为空')
  if (value.includes('/') || value.includes('\\')) throw fail('E_INVALID', '名称不能包含路径分隔符')
  if (value.includes('\0')) throw fail('E_INVALID', '名称不合法')
  return value
}

module.exports = {
  activate(ctx) {
    /** @type {Map<string, import('chokidar').FSWatcher>} */
    const watchers = new Map()

    const broadcast = (topic, payload) => {
      const windows = ctx.windows.list()
      for (const window of windows) ctx.bus.emit(`win:${window.id}`, topic, payload)
    }

    const watchRoot = (root) => {
      if (!root || watchers.has(root)) return
      const watcher = chokidar.watch(root, {
        ignoreInitial: true,
        depth: 24,
        ignored: (target) => isSkipped(target),
        awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 60 },
      })
      watcher.on('all', (event, changed) => {
        broadcast('folder.changed', { root, event, path: changed })
      })
      watcher.on('error', (error) => {
        ctx.log(`监听 ${root} 失败：${error.message}`)
      })
      watchers.set(root, watcher)
    }

    const stopWatching = async (root) => {
      const watcher = watchers.get(root)
      if (!watcher) return
      watchers.delete(root)
      await watcher.close()
    }

    // 一次只读一层；目录很大时分页返回，避免 10000+ 条目一次塞进 UI。
    const readDir = async (payload) => {
      const target = String(payload && payload.path ? payload.path : '')
      if (!target) throw fail('E_INVALID', '缺少 path')
      const showHidden = payload && payload.showHidden === true
      const offset = Math.max(0, Number(payload && payload.offset) || 0)
      const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(payload && payload.limit) || PAGE_SIZE))
      let dirents
      try {
        dirents = await fsp.readdir(target, { withFileTypes: true })
      } catch (error) {
        throw fail('E_IO', `读取目录失败：${error.message}`)
      }
      const visible = dirents
        .filter((dirent) => showHidden || !dirent.name.startsWith('.'))
        .sort((a, b) => {
          const byRank = (a.isDirectory() ? 0 : 1) - (b.isDirectory() ? 0 : 1)
          return byRank !== 0 ? byRank : a.name.localeCompare(b.name, 'zh-Hans-CN')
        })
      const entries = []
      for (const dirent of visible.slice(offset, offset + limit)) {
        const full = path.join(target, dirent.name)
        const entry = { name: dirent.name, path: full, kind: await entryKind(full, dirent) }
        if (entry.kind === 'file') {
          try {
            const stat = await fsp.stat(full)
            entry.size = stat.size
            entry.mtimeMs = stat.mtimeMs
          } catch {
            entry.kind = 'broken'
          }
        }
        entry.text = entry.kind === 'file' && TEXT_EXTENSIONS.has(path.extname(dirent.name).slice(1).toLowerCase())
        entries.push(entry)
      }
      return entries
    }

    const addRoots = async () => {
      const selected = await ctx.bus.request('main', 'dialog.openFolder', {}, { timeoutMs: DIALOG_TIMEOUT_MS })
      const paths = Array.isArray(selected) ? selected.filter((item) => typeof item === 'string') : []
      if (paths.length === 0) return { added: 0 }
      for (const root of paths) {
        let stat
        try {
          stat = await fsp.stat(root)
        } catch (error) {
          throw fail('E_IO', `无法访问 ${root}：${error.message}`)
        }
        if (!stat.isDirectory()) throw fail('E_INVALID', `${root} 不是文件夹`)
      }
      for (const root of paths) watchRoot(root)
      broadcast('folder.roots.added', { paths })
      return { added: paths.length }
    }

    const handles = {
      'folder.readDir': readDir,
      'folder.addRoot': addRoots,
      'folder.watch': async (payload) => {
        const root = String((payload && payload.root) || '')
        if (root) watchRoot(root)
        return { ok: true }
      },
      'folder.unwatch': async (payload) => {
        const root = String((payload && payload.root) || '')
        if (root) await stopWatching(root)
        return { ok: true }
      },
      'folder.realpath': async (payload) => {
        const target = String((payload && payload.path) || '')
        if (!target) throw fail('E_INVALID', '缺少 path')
        return fsp.realpath(target)
      },
      'folder.createFile': async (payload) => {
        const parent = String((payload && payload.parent) || '')
        const name = assertName(payload && payload.name)
        const target = path.join(parent, name)
        try {
          const handle = await fsp.open(target, 'wx')
          await handle.close()
        } catch (error) {
          if (error && error.code === 'EEXIST') throw fail('E_CONFLICT', `${name} 已存在`)
          throw fail('E_IO', `新建文件失败：${error.message}`)
        }
        return { path: target }
      },
      'folder.createDir': async (payload) => {
        const parent = String((payload && payload.parent) || '')
        const name = assertName(payload && payload.name)
        const target = path.join(parent, name)
        try {
          await fsp.mkdir(target)
        } catch (error) {
          if (error && error.code === 'EEXIST') throw fail('E_CONFLICT', `${name} 已存在`)
          throw fail('E_IO', `新建文件夹失败：${error.message}`)
        }
        return { path: target }
      },
      'folder.rename': async (payload) => {
        const target = String((payload && payload.path) || '')
        const name = assertName(payload && payload.name)
        if (!target) throw fail('E_INVALID', '缺少 path')
        const next = path.join(path.dirname(target), name)
        if (next === target) return { path: target }
        try {
          await fsp.access(next)
          throw fail('E_CONFLICT', `${name} 已存在`)
        } catch (error) {
          if (error && error.code === 'E_CONFLICT') throw error
        }
        try {
          await fsp.rename(target, next)
        } catch (error) {
          throw fail('E_IO', `重命名失败：${error.message}`)
        }
        return { path: next }
      },
      /**
       * 「把这些移到这个文件夹里」会变成哪些动作。
       *
       * 只算不动：UI 拿它去弹确认框、判断会不会撞名。目标就是来源现在的父目录
       * 的条目直接跳过（拖回原位不该产生一次移动）。
       */
      'folder.move.plan': async (payload) => {
        const target = String((payload && payload.target) || '')
        const paths = Array.isArray(payload && payload.paths) ? payload.paths.map(String) : []
        if (!target) throw fail('E_INVALID', '缺少目标文件夹')
        if (paths.length === 0) throw fail('E_INVALID', '没有要移动的条目')
        let stat
        try {
          stat = await fsp.stat(target)
        } catch (error) {
          throw fail('E_IO', `无法访问目标文件夹：${error.message}`)
        }
        if (!stat.isDirectory()) throw fail('E_INVALID', '目标不是文件夹')
        const moves = []
        const errors = []
        for (const source of paths) {
          try {
            const info = await fsp.lstat(source)
            if (sameDir(path.dirname(source), target)) continue
            const to = path.join(target, path.basename(source))
            if (to === source) continue
            if (info.isDirectory()) {
              // 不能把文件夹放进它自己或它的子目录里。
              const realSource = await fsp.realpath(source)
              const realTarget = await fsp.realpath(target)
              if (realTarget === realSource || realTarget.startsWith(realSource + path.sep)) {
                errors.push({ path: source, message: '不能移动到它自己里面' })
                continue
              }
            }
            moves.push({
              from: source,
              to,
              name: path.basename(source),
              kind: info.isDirectory() ? 'dir' : 'file',
              conflict: await exists(to),
            })
          } catch (error) {
            errors.push({ path: source, message: error.message })
          }
        }
        return { target, moves, errors }
      },
      /** 执行移动：撞名时先把这个名字送进废纸篓，再放新的进去。跨卷退化成复制后删源。 */
      'folder.move': async (payload) => {
        const moves = Array.isArray(payload && payload.moves) ? payload.moves : []
        const replace = payload && payload.replace === true
        if (moves.length === 0) return { moved: 0, paths: [], errors: [] }
        const moved = []
        const errors = []
        for (const move of moves) {
          const from = String((move && move.from) || '')
          const to = String((move && move.to) || '')
          if (!from || !to) continue
          try {
            if (replace && (await exists(to))) {
              await ctx.bus.request('main', 'fs.trash', { path: to })
            }
            try {
              await fsp.rename(from, to)
            } catch (error) {
              if (!error || error.code !== 'EXDEV') throw error
              // 跨卷 rename 不行：复制过去再把源删掉，语义仍是「移动」。
              await fsp.cp(from, to, { recursive: true, force: false, errorOnExist: true })
              await fsp.rm(from, { recursive: true, force: true })
            }
            moved.push({ from, to })
          } catch (error) {
            errors.push({ path: from, message: error.message })
          }
        }
        for (const item of moved) broadcast('folder.changed', { root: path.dirname(item.to), event: 'moved', path: item.to })
        return { moved: moved.length, paths: moved, errors }
      },
      /** 外部拖入（Finder）的复制：撞名自动改名，绝不覆盖。 */
      'folder.copyIn': async (payload) => {
        const target = String((payload && payload.target) || '')
        const paths = Array.isArray(payload && payload.paths) ? payload.paths.map(String) : []
        if (!target) throw fail('E_INVALID', '缺少目标文件夹')
        if (paths.length === 0) throw fail('E_INVALID', '没有要复制的条目')
        // replace 是用户已经确认过的「覆盖」：目标先整体进废纸篓，再复制。
        // 没确认时仍然自动改名——复制绝不能悄悄覆盖别人的东西。
        const replace = payload && payload.replace === true
        const created = []
        const errors = []
        for (const source of paths) {
          try {
            const info = await fsp.lstat(source)
            const dir = info.isDirectory()
            let to = path.join(target, path.basename(source))
            if (replace && (await exists(to))) {
              await ctx.bus.request('main', 'fs.trash', { path: to })
            }
            let index = 2
            while (!replace && (await exists(to))) {
              to = path.join(target, copyName(path.basename(source), index++))
            }
            await fsp.cp(source, to, { recursive: dir, force: true, errorOnExist: false })
            created.push({ path: to, name: path.basename(to) })
          } catch (error) {
            errors.push({ path: source, message: error.message })
          }
        }
        for (const item of created) broadcast('folder.changed', { root: target, event: 'copied', path: item.path })
        return { created, errors }
      },
      'folder.delete': async (payload) => {
        const targets = Array.isArray(payload && payload.paths) ? payload.paths : []
        if (targets.length === 0) throw fail('E_INVALID', '没有要删除的条目')
        for (const target of targets) {
          await ctx.bus.request('main', 'fs.trash', { path: String(target) })
        }
        return { deleted: targets.length }
      },
      'folder.reveal': async (payload) => {
        const target = String((payload && payload.path) || '')
        if (!target) throw fail('E_INVALID', '缺少 path')
        await ctx.bus.request('main', 'fs.reveal', { path: target })
        return { ok: true }
      },
      'folder.home': async () => process.env.HOME || process.env.USERPROFILE || '/',
    }

    for (const [topic, handler] of Object.entries(handles)) {
      ctx.bus.onRequest(topic, handler)
    }

    ctx.bus.onRequest('command.execute', async (payload) => {
      const commandId = payload && payload.commandId
      if (commandId === 'folder.addRoot') return addRoots()
      throw fail('E_UNKNOWN_TOPIC', `未实现的命令：${String(commandId)}`)
    })

    ctx.onDispose(async () => {
      for (const watcher of watchers.values()) await watcher.close()
      watchers.clear()
    })

    ctx.log('文件夹插件已激活')
  },
}
