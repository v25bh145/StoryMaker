#!/usr/bin/env node
/**
 * `pnpm run dist`：先体检，再交给 electron-builder。
 *
 * 体检三件事，缺哪个就把话说清楚，而不是让 electron-builder 在半路报
 * 一句 ENOENT：
 *   1. resources/python/RELEASE.json 在不在（没跑过 prepare:python）
 *   2. macOS 签名与公证凭据是否齐全
 * electron-builder 由 npx 运行固定版本，无需装进项目开发依赖。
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
  const signingIdentity = process.env.CSC_IDENTITY || process.env.CSC_NAME || (process.env.CSC_LINK ? null : '-')
  if (signingIdentity === '-') log('没有 macOS 签名证书：使用 ad-hoc 签名。')
  if (!process.env.APPLE_ID || !process.env.APPLE_APP_PASSWORD) {
    log('没有 APPLE_ID / APPLE_APP_PASSWORD：跳过公证。')
  }

  const args = ['--yes', 'electron-builder@26.18.0', '--mac', 'dmg', '--arm64', '--publish', 'never']
  if (signingIdentity) args.push(`--config.mac.identity=${signingIdentity}`)
  const result = spawnSync('npx', args, {
    stdio: 'inherit',
    cwd: ROOT,
  })
  if (result.error) log(result.error.message)
  process.exit(result.status ?? 1)
}

main()
