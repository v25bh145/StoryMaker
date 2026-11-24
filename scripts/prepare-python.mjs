#!/usr/bin/env node
/**
 * 准备随应用分发的 python 运行时。
 *
 * 默认**不联网**：只跑 dry-run 打印计划。真下载要显式给 `--download`，
 * 并带 `--allow-unpinned`（清单里的 sha256 还空着时）——这是为了让人先看清
 * 要拉什么、多大，而不是一敲命令就开始吞 300MB。
 *
 * 用法：
 * ```
 * node scripts/prepare-python.mjs                       # dry-run：打印计划 + 检查现有产物
 * node scripts/prepare-python.mjs --download            # 真下载（sha256 已固定时）
 * node scripts/prepare-python.mjs --download --allow-unpinned
 * node scripts/prepare-python.mjs --from-cache .cache/python  # 用已下载的归档，不联网
 * node scripts/prepare-python.mjs --skip-ffmpeg         # 只用系统/自带的 ffmpeg
 * ```
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  PINNED,
  RUNTIME_LAYOUT,
  buildRelease,
  describePlan,
  sha256,
  validateRelease,
} from './lib/python-runtime.mjs'

const ROOT = path.resolve(new URL('..', import.meta.url).pathname)
const RUNTIME_DIR = path.join(ROOT, RUNTIME_LAYOUT.dir)
const CACHE_DIR = path.join(ROOT, '.cache', 'python-runtime')

function parseArgs(argv) {
  const options = {
    download: false,
    allowUnpinned: false,
    skipFfmpeg: false,
    fromCache: null,
    storydbPath: path.resolve(ROOT, '..', 'storyDB'),
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--download') options.download = true
    else if (arg === '--allow-unpinned') options.allowUnpinned = true
    else if (arg === '--skip-ffmpeg') options.skipFfmpeg = true
    else if (arg === '--from-cache') options.fromCache = path.resolve(argv[(index += 1)] ?? '')
    else if (arg === '--storydb') options.storydbPath = path.resolve(argv[(index += 1)] ?? '')
    else if (arg === '--help' || arg === '-h') {
      console.log(describePlan().join('\n'))
      process.exit(0)
    } else {
      throw new Error(`不认识的参数：${arg}`)
    }
  }
  return options
}

function log(message) {
  console.log(`[prepare-python] ${message}`)
}

async function exists(target) {
  try {
    await fsp.access(target, fs.constants.R_OK)
    return true
  } catch {
    return false
  }
}

/** 用 fetch 流式落盘，避免把 100MB 归档读进内存。 */
async function download(url, target) {
  const response = await fetch(url)
  if (!response.ok || !response.body) throw new Error(`下载失败 HTTP ${response.status}：${url}`)
  await fsp.mkdir(path.dirname(target), { recursive: true })
  const handle = await fsp.open(target, 'w')
  try {
    for await (const chunk of response.body) await handle.write(chunk)
  } finally {
    await handle.close()
  }
  return target
}

function unpinCheck(pinned, label, options) {
  if (pinned.sha256) return
  if (!options.allowUnpinned) {
    throw new Error(
      `${label} 的 sha256 还没固定（scripts/lib/python-runtime.mjs 的 PINNED）。` +
        '先跑一次 --allow-unpinned 算出哈希并填回去，或现在就显式带上 --allow-unpinned。',
    )
  }
  log(`${label} 没有固定 sha256：本次会算出来写进 RELEASE.json，记得回填 PINNED。`)
}

async function ensureArchive(pinned, label, options) {
  const cached = path.join(options.fromCache ?? CACHE_DIR, path.basename(new URL(pinned.url).pathname))
  if (await exists(cached)) {
    log(`${label}：用缓存 ${path.relative(ROOT, cached)}`)
    return cached
  }
  if (!options.download) {
    log(`${label}：还没有归档（dry-run 不下载）`)
    return null
  }
  log(`${label}：下载 ${pinned.url}`)
  return download(pinned.url, cached)
}

function unpack(archive, destination) {
  fsp.mkdir(destination, { recursive: true })
  if (archive.endsWith('.zip')) {
    execFileSync('unzip', ['-q', '-o', archive, '-d', destination], { stdio: 'inherit' })
    return
  }
  // macOS 的 bsdtar 自带 xz 支持；不要依赖外部的 tar 包管理器。
  execFileSync('tar', ['-xzf', archive, '-C', destination], { stdio: 'inherit' })
}

function pythonIn(root) {
  const candidates = [
    path.join(root, 'python', 'bin', 'python3'),
    path.join(root, 'bin', 'python3'),
  ]
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null
}

function versionOf(command, args = ['--version']) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.status !== 0) return null
  return `${result.stdout}${result.stderr}`.trim().split('\n')[0]
}

async function walkFiles(root, limit = Infinity) {
  const out = []
  async function visit(dir) {
    if (out.length >= limit) return
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (out.length >= limit) return
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await visit(full)
      else if (entry.isFile()) out.push(full)
    }
  }
  await visit(root)
  return out
}

async function writeManifest(pythonRoot, components) {
  // 只对「必然在包里、且体积不大」的文件记账：全能记但 RELEASE.json 会膨胀到几 MB。
  const tracked = [
    RUNTIME_LAYOUT.python,
    RUNTIME_LAYOUT.ffmpeg,
    RUNTIME_LAYOUT.ffprobe,
    'lib/python3.13/site-packages/storydb/__init__.py',
  ]
  const files = []
  for (const relative of tracked) {
    const full = path.join(pythonRoot, relative)
    if (!(await exists(full))) continue
    const buffer = await fsp.readFile(full)
    files.push({ path: relative, sha256: sha256(buffer), size: buffer.length })
  }
  const release = buildRelease({
    pythonVersion: components.python,
    components: { ffmpeg: components.ffmpeg, ffprobe: components.ffprobe, storydb: components.storydb },
    files,
  })
  const checked = validateRelease(release)
  if (!checked.ok) throw new Error(`RELEASE.json 自检失败：${checked.errors.join('；')}`)
  await fsp.writeFile(
    path.join(pythonRoot, RUNTIME_LAYOUT.manifest),
    `${JSON.stringify(release, null, 2)}\n`,
    'utf8',
  )
  return release
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (!options.download) {
    console.log(describePlan().join('\n'))
    if (await exists(path.join(RUNTIME_DIR, RUNTIME_LAYOUT.manifest))) {
      log(`已有产物：${path.relative(ROOT, path.join(RUNTIME_DIR, RUNTIME_LAYOUT.manifest))}`)
    } else {
      log('还没有产物；上面是真跑时要做的五步。')
    }
    return
  }

  await fsp.mkdir(RUNTIME_DIR, { recursive: true })
  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), 'storymaker-python-'))
  log(`临时目录 ${staging}`)

  unpinCheck(PINNED.python, 'python', options)
  const archive = await ensureArchive(PINNED.python, 'python', options)
  if (!archive) throw new Error('没有 python 归档')
  if (PINNED.python.sha256) {
    const actual = sha256(await fsp.readFile(archive))
    if (actual !== PINNED.python.sha256) throw new Error(`python 归档 sha256 不匹配：${actual}`)
  }
  unpack(archive, staging)
  const python = pythonIn(staging)
  if (!python) throw new Error('解包后找不到 python/bin/python3')
  log(`python：${versionOf(python)}`)

  // 依赖装进这个 python 自己：wheel 装，不用 -e（editable 指向本机路径，发出去就废了）。
  const requirement = `${options.storydbPath.replace(/\/$/, '')}[serve,video]`
  log(`安装 ${requirement}`)
  execFileSync(python, ['-m', 'pip', 'install', '--no-input', '--disable-pip-version-check', requirement], {
    stdio: 'inherit',
  })

  await fsp.rm(RUNTIME_DIR, { recursive: true, force: true })
  await fsp.mkdir(RUNTIME_DIR, { recursive: true })
  await fsp.cp(staging, RUNTIME_DIR, { recursive: true })

  // ffmpeg/ffprobe：把静态二进制放进 bin，和 python 一起发。
  await fsp.mkdir(path.join(RUNTIME_DIR, 'bin'), { recursive: true })
  const components = { python: versionOf(path.join(RUNTIME_DIR, RUNTIME_LAYOUT.python)) ?? 'unknown', ffmpeg: '', ffprobe: '', storydb: '' }
  if (!options.skipFfmpeg) {
    for (const pinned of [PINNED.ffmpeg, PINNED.ffprobe]) {
      unpinCheck(pinned, pinned.name, options)
      const zip = await ensureArchive(pinned, pinned.name, options)
      if (!zip) continue
      const target = path.join(RUNTIME_DIR, 'bin')
      unpack(zip, target)
      const binary = path.join(RUNTIME_DIR, 'bin', pinned.binary)
      if (!(await exists(binary))) throw new Error(`解包后没有 ${pinned.binary}`)
      await fsp.chmod(binary, 0o755)
      components[pinned.name] = versionOf(binary) ?? 'unknown'
    }
  }
  if (!(await exists(path.join(RUNTIME_DIR, RUNTIME_LAYOUT.ffmpeg)))) {
    log('警告：bin/ffmpeg 不存在——视频作业会在 preflight 阶段被拒（E_FFMPEG_MISSING）。')
  }

  const storydbCheck = spawnSync(
    path.join(RUNTIME_DIR, RUNTIME_LAYOUT.python),
    ['-c', 'import storydb, mcp; print(storydb.__version__)'],
    { encoding: 'utf8' },
  )
  if (storydbCheck.status !== 0) throw new Error(`自检失败：import storydb, mcp\n${storydbCheck.stderr}`)
  components.storydb = storydbCheck.stdout.trim()

  const release = await writeManifest(RUNTIME_DIR, components)
  log(`写出 ${path.relative(ROOT, path.join(RUNTIME_DIR, RUNTIME_LAYOUT.manifest))}（${release.files.length} 个文件记账）`)
  const size = await du(RUNTIME_DIR)
  log(`体积约 ${size}MB`)
  await fsp.rm(staging, { recursive: true, force: true })
}

async function du(dir) {
  const files = await walkFiles(dir)
  let total = 0
  for (const file of files) total += (await fsp.stat(file)).size
  return (total / 1024 / 1024).toFixed(0)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(`[prepare-python] 失败：${error.message}`)
    process.exit(1)
  })
}
