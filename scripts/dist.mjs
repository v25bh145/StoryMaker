#!/usr/bin/env node
/**
 * `pnpm run dist`：先体检，再交给 electron-builder。
 *
 * 体检三件事，缺哪个就把话说清楚，而不是让 electron-builder 在半路报
 * 一句 ENOENT：
 *   1. resources/python/RELEASE.json 在不在（没跑过 prepare:python）
 *   2. electron-builder 装没装（不在 devDependencies 里，发布环境才装）
 *   3. CSC_IDENTITY / 公证凭据在不在（没有就只签 ad-hoc，本机可用但发不出去）
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { RUNTIME_LAYOUT, validateRelease } from './lib/python-runtime.mjs'

const ROOT = path.resolve(new URL('..', import.meta.url).pathname)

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

  const probe = spawnSync('npx', ['--no-install', 'electron-builder', '--version'], { encoding: 'utf8' })
  if (probe.status !== 0) {
    log('electron-builder 没装。发布环境请先 `pnpm add -D electron-builder`（本仓故意不把它放进日常依赖）。')
    process.exit(1)
  }
  const result = spawnSync('npx', ['--no-install', 'electron-builder', '--mac', '--arm64'], {
    stdio: 'inherit',
    cwd: ROOT,
    env: { ...process.env, APP_PATH: process.env.APP_PATH ?? '' },
  })
  process.exit(result.status ?? 1)
}

main()
