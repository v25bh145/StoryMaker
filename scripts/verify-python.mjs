#!/usr/bin/env node
/**
 * 只读校验随应用分发的 python 运行时。
 *
 * - 没有产物时默认 **跳过并 exit 0**（开发机、CI 里没跑过 prepare 是常态）；
 *   `--strict` 时才算错——发布流水线用它。
 * - 有产物时校验 RELEASE.json 的形状、逐文件 sha256，再跑 import / ffmpeg /
 *   ffprobe / `storydb.serve --selftest` 四条自检。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { RUNTIME_LAYOUT, sha256, validateRelease } from './lib/python-runtime.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const RUNTIME_DIR = path.join(ROOT, RUNTIME_LAYOUT.dir)
const MANIFEST = path.join(RUNTIME_DIR, RUNTIME_LAYOUT.manifest)

function parseArgs(argv) {
  return { strict: argv.includes('--strict'), quiet: argv.includes('--quiet') }
}

function log(message) {
  console.log(`[verify-python] ${message}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (!fs.existsSync(MANIFEST)) {
    if (options.strict) {
      log(`缺少 ${path.relative(ROOT, MANIFEST)}：先跑 pnpm run prepare:python`)
      process.exit(1)
    }
    log('没有 python 运行时产物，跳过（发布前请跑 prepare:python，并用 --strict 复核）')
    return
  }

  const release = JSON.parse(await fsp.readFile(MANIFEST, 'utf8'))
  const checked = validateRelease(release)
  if (!checked.ok) {
    log(`RELEASE.json 不合法：${checked.errors.join('；')}`)
    process.exit(1)
  }

  const problems = []
  for (const entry of release.files) {
    const full = path.join(RUNTIME_DIR, entry.path)
    if (!fs.existsSync(full)) {
      problems.push(`${entry.path} 不见了`)
      continue
    }
    const actual = sha256(await fsp.readFile(full))
    if (actual !== entry.sha256) problems.push(`${entry.path} sha256 变了：${actual}`)
  }

  const python = path.join(RUNTIME_DIR, RUNTIME_LAYOUT.python)
  const checks = [
    { name: 'import storydb, mcp', command: python, args: ['-c', 'import storydb, mcp; print(storydb.__version__)'] },
    { name: 'ffmpeg -version', command: path.join(RUNTIME_DIR, RUNTIME_LAYOUT.ffmpeg), args: ['-version'] },
    { name: 'ffprobe -version', command: path.join(RUNTIME_DIR, RUNTIME_LAYOUT.ffprobe), args: ['-version'] },
    { name: 'storydb.serve --selftest', command: python, args: ['-m', 'storydb.serve', '--selftest'] },
  ]
  for (const check of checks) {
    if (!fs.existsSync(check.command)) {
      // ffprobe 缺失是允许的（走 OpenCV 兜底），其它两个缺了才算失败。
      if (check.name.startsWith('ffprobe')) continue
      problems.push(`${check.name}：找不到 ${path.relative(ROOT, check.command)}`)
      continue
    }
    const result = spawnSync(check.command, check.args, { encoding: 'utf8', timeout: 120_000 })
    if (result.status !== 0) {
      problems.push(`${check.name}：退出码 ${String(result.status)} ${String(result.stderr).trim().split('\n')[0] ?? ''}`)
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) log(`✗ ${problem}`)
    process.exit(1)
  }
  if (!options.quiet) {
    log(
      `✓ python ${release.python.version} · ffmpeg ${release.components.ffmpeg} · ffprobe ${release.components.ffprobe} · ${release.files.length} 个文件`,
    )
  }
}

main().catch((error) => {
  console.error(`[verify-python] 失败：${error.message}`)
  process.exit(1)
})
