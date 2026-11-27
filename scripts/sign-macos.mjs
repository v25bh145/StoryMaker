#!/usr/bin/env node
/**
 * electron-builder 的 afterSign 钩子：把 `resources/python` 里的每个 Mach-O 逐个
 * 签名（`--deep` 不可靠），再整体 notarize、staple、用 spctl 验收。
 *
 * 需要的环境变量：
 *   APPLE_ID / APPLE_TEAM_ID / APPLE_APP_PASSWORD  （notarytool 凭据）
 *   CSC_IDENTITY                                   （Developer ID Application 证书名）
 *
 * 本地调试可以只跑签名：`node scripts/sign-macos.mjs --app dist/mac-arm64/StoryMaker.app --sign-only`
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  codesignArgs,
  isMachO,
  notarytoolArgs,
  spctlArgs,
  verifyCodesignArgs,
} from './lib/python-runtime.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function parseArgs(argv) {
  const options = { app: null, signOnly: false, keychain: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--app') options.app = path.resolve(argv[(index += 1)] ?? '')
    else if (arg === '--sign-only') options.signOnly = true
    else if (arg === '--keychain') options.keychain = argv[(index += 1)]
  }
  return options
}

function log(message) {
  console.log(`[sign-macos] ${message}`)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} 失败（退出码 ${String(result.status)}）`)
}

async function walk(dir, out = []) {
  const entries = await fsp.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await walk(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

/** 读前 4 个字节判断 Mach-O；不是就不碰（codesign 会拒绝对普通文件签名）。 */
async function machoFiles(root) {
  const hits = []
  for (const file of await walk(root)) {
    let handle
    try {
      handle = await fsp.open(file, 'r')
      const buffer = Buffer.alloc(4)
      const { bytesRead } = await handle.read(buffer, 0, 4, 0)
      if (bytesRead === 4 && isMachO(buffer)) hits.push(file)
    } catch {
      // 读不了就跳过：签名阶段失败会由 codesign 自己报。
    } finally {
      await handle?.close()
    }
  }
  return hits
}

async function signRuntime(runtimeDir, identity, entitlements) {
  if (!fs.existsSync(runtimeDir)) {
    log(`没有 ${runtimeDir}，跳过运行时签名`)
    return 0
  }
  const files = await machoFiles(runtimeDir)
  log(`运行时要签 ${files.length} 个 Mach-O（逐个签，不用 --deep）`)
  // 先深后浅：dylib 与可执行文件都在同一层里，路径长的先签更稳。
  files.sort((left, right) => right.length - left.length)
  for (const file of files) {
    run('codesign', codesignArgs(file, { identity, entitlements: file.endsWith('.dylib') ? undefined : entitlements }))
  }
  return files.length
}

async function signMacApp(app, { signOnly = false } = {}) {
  if (!app || !fs.existsSync(app)) throw new Error('找不到 app 包：用 --app 指定，或让 electron-builder 传 APP_PATH')
  const identity = process.env.CSC_IDENTITY ?? '-'
  const entitlements = path.join(ROOT, 'build', 'entitlements.mac.plist')

  const signed = await signRuntime(path.join(app, 'Contents', 'Resources', 'python'), identity,
    fs.existsSync(entitlements) ? entitlements : undefined)
  log(`签 app 包本身：${app}`)
  run('codesign', codesignArgs(app, { identity, entitlements: fs.existsSync(entitlements) ? entitlements : undefined }))

  for (const target of signOnly ? [] : [app]) {
    run('codesign', verifyCodesignArgs(target, { deep: false }))
  }
  log(`运行时 ${signed} 个二进制 + app 包签名完成`)

  if (signOnly) return
  const { APPLE_ID: appleId, APPLE_TEAM_ID: teamId, APPLE_APP_PASSWORD: password } = process.env
  if (!appleId || !teamId || !password) {
    log('没有 APPLE_ID / APPLE_TEAM_ID / APPLE_APP_PASSWORD，跳过公证（本地构建正常，对外分发前必须补）')
    return
  }
  const zip = `${app}.zip`
  run('ditto', ['-c', '-k', '--keepParent', app, zip])
  log(`提交公证：${path.basename(zip)}`)
  run('xcrun', notarytoolArgs({ appleId, teamId, password, file: zip }))
  run('xcrun', ['stapler', 'staple', app])
  run('spctl', spctlArgs(app))
  log('公证、staple、spctl 全部通过')
}

export default async function afterSign({ electronPlatformName, appOutDir, packager }) {
  if (electronPlatformName === 'darwin') {
    await signMacApp(path.join(appOutDir, `${packager.appInfo.productFilename}.app`))
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const options = parseArgs(process.argv.slice(2))
  signMacApp(options.app ?? process.env.APP_PATH, options).catch((error) => {
    console.error(`[sign-macos] 失败：${error.message}`)
    process.exitCode = 1
  })
}
