'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')

/**
 * 递归找目录里第一个 Markdown 文件（按「第01集」这种自然序）。
 *
 * render 的作业回包只带 out_dir 与每份稿件的计数，不带逐集文件路径——
 * 那会让事件帧膨胀。文件清单在渲染之后才存在，这里读一次目录即可。
 */
async function firstMarkdown(root, options = {}) {
  const readdir = options.readdir ?? fs.readdir
  const sort = options.sort ?? compare
  const files = []
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.name.toLowerCase().endsWith('.md')) {
        files.push(full)
      }
    }
  }
  await walk(root)
  files.sort(sort)
  return files[0] ?? null
}

function compare(left, right) {
  return left.localeCompare(right, 'zh-Hans-CN', { numeric: true })
}

module.exports = { firstMarkdown, compare }
