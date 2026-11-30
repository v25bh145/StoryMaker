#!/usr/bin/env node
/**
 * `pnpm run dist`：先体检，再交给 electron-builder。
 *
 * 体检三件事，缺哪个就把话说清楚，而不是让 electron-builder 在半路报
 * 一句 ENOENT：
 *   1. resources/python/RELEASE.json 在不在（没跑过 prepare:python）
 *   2. macOS 签名与公证凭据是否齐全
 * electron-builder 由 pnpm 运行固定版本，无需装进项目开发依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { RUNTIME_LAYOUT, validateRelease } from './lib/python-runtime.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function log(message) {
  console.log(`[dist] ${message}`)
}

function main() {
  const manifest = path.join(ROOT, RUNTIME_LAYOUT.dir, RUNTIME_LAYOUT.manifest)
  if (!fs.existsSync(manifest)) {
    log(`缺少 ${path.relative(ROOT, manifest)}——先跑：pnpm run prepare:python --download`)
    process.exit(1)
  }
  const release = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  const checked = validateRelease(release)
  if (!checked.ok) {
    log(`RELEASE.json 不可用：${checked.errors.join('；')}`)
    process.exit(1)
  }
  log(`运行时：python ${release.python.version} · ffmpeg ${release.components.ffmpeg} · ${release.files.length} 个文件记账`)

  if (!fs.existsSync(path.join(ROOT, RUNTIME_LAYOUT.dir, RUNTIME_LAYOUT.ffmpeg))) {
    log('警告：没有 bin/ffmpeg，视频作业会在 preflight 阶段被拒。')
  }
  if (!process.env.CSC_IDENTITY) log('没有 CSC_IDENTITY：会签成 ad-hoc，只够本机跑，不能分发。')
  if (!process.env.APPLE_ID || !process.env.APPLE_APP_PASSWORD) {
    log('没有 APPLE_ID / APPLE_APP_PASSWORD：跳过公证。')
  }

  const result = spawnSync('pnpm', ['dlx', 'electron-builder@26.18.0', '--mac', 'dmg', '--arm64', '--publish', 'never'], {
    stdio: 'inherit',
    cwd: ROOT,
  })
  if (result.error) log(result.error.message)
  process.exit(result.status ?? 1)
}

main()
