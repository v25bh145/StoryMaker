#!/usr/bin/env node
/**
 * 准备随应用分发的 python 运行时。
 *
 * 默认**不联网**：只跑 dry-run 打印计划。真下载要显式给 `--download`——
 * 一次会拉 python 16MB + pip 依赖若干百 MB，先让人看清再动手。
 *
 * 用法：
 * ```
 * node scripts/prepare-python.mjs                       # dry-run：打印计划 + 检查现有产物
 * node scripts/prepare-python.mjs --download            # 真下载并安装
 * node scripts/prepare-python.mjs --from-cache .cache/python-runtime  # 用已下载的归档，不联网
 * node scripts/prepare-python.mjs --skip-ffmpeg         # 不拷 imageio-ffmpeg 的二进制
 * node scripts/prepare-python.mjs --ffprobe /opt/homebrew/bin/ffprobe  # 顺手拷一个 ffprobe
 * ```
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  FFMPEG_SOURCE,
  PINNED,
  RUNTIME_LAYOUT,
  buildRelease,
  describePlan,
  pinnedProblem,
  sha256,
  validateRelease,
} from './lib/python-runtime.mjs'
import { storydbSourceRevision } from './lib/storydb-source.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const RUNTIME_DIR = path.join(ROOT, RUNTIME_LAYOUT.dir)
const CACHE_DIR = path.join(ROOT, '.cache', 'python-runtime')

function parseArgs(argv) {
  const options = {
    download: false,
    allowUnpinned: false,
    skipFfmpeg: false,
    fromCache: null,
    ffprobePath: null,
    storydbPath: path.resolve(ROOT, process.env.STORYMAKER_STORYDB_SOURCE || 'plugins/story/storydb'),
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--download') options.download = true
    else if (arg === '--allow-unpinned') options.allowUnpinned = true
    else if (arg === '--skip-ffmpeg') options.skipFfmpeg = true
    else if (arg === '--from-cache') options.fromCache = path.resolve(argv[(index += 1)] ?? '')
    else if (arg === '--ffprobe') options.ffprobePath = path.resolve(argv[(index += 1)] ?? '')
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
  const problem = pinnedProblem(pinned, label, options)
  if (problem) throw new Error(problem)
  if (!pinned.sha256) log(`${label} 没有固定 sha256：本次会算出来写进 RELEASE.json，记得回填 PINNED。`)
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

/**
 * 归档解包后，python 发行版可能就在 root 下，也可能在 root/python 下
 * （python-build-standalone 的 install_only 自带一层 `python/`）。返回真正
 * 含 `bin/python3` 的那一层——拷贝时要拷它的**内容**，否则会变成
 * `resources/python/python/bin/python3`，和 RUNTIME_LAYOUT 对不上。
 */
function runtimeRoot(dir) {
  const nested = path.join(dir, PINNED.python.archiveRoot)
  return fs.existsSync(path.join(nested, 'bin', 'python3')) ? nested : dir
}

/** 刚拷完的二进制偶尔第一次 spawn 拿不到输出（会被系统短暂拦一下），重试一次。 */
function versionOfWithRetry(command) {
  const first = versionOf(command)
  if (first) return first
  const started = Date.now()
  while (Date.now() - started < 1000) {
    const retry = versionOf(command)
    if (retry) return retry
  }
  return null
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

async function writeManifest(pythonRoot, components, storydbPath) {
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
  release.storydbSource = storydbSourceRevision(storydbPath)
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
    log(`StoryDB 源码：${path.relative(ROOT, options.storydbPath)}`)
    if (await exists(path.join(RUNTIME_DIR, RUNTIME_LAYOUT.manifest))) {
      log(`已有产物：${path.relative(ROOT, path.join(RUNTIME_DIR, RUNTIME_LAYOUT.manifest))}`)
    } else {
      log('还没有产物；上面是真跑时要做的五步。')
    log('要真跑：pnpm run prepare:python --download')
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
  const root = runtimeRoot(staging)
  const python = path.join(root, 'bin', 'python3')
  if (!fs.existsSync(python)) throw new Error('解包后找不到 bin/python3')
  log(`python：${versionOf(python)}`)

  // 依赖装进这个 python 自己：wheel 装，不用 -e（editable 指向本机路径，发出去就废了）。
  const requirement = `${options.storydbPath.replace(/\/$/, '')}[serve,video]`
  log(`安装 ${requirement}`)
  execFileSync(python, ['-m', 'pip', 'install', '--no-input', '--disable-pip-version-check', requirement], {
    stdio: 'inherit',
  })

  await fsp.rm(RUNTIME_DIR, { recursive: true, force: true })
  await fsp.mkdir(RUNTIME_DIR, { recursive: true })
  // 拷内容而不是拷目录：见 runtimeRoot 的注释。
  //
  // dereference 是必须的：install_only 里的 `bin/python3` 等是指向解包目录的
  // **绝对**符号链接，原样拷走就会在 staging 被删之后变成悬空链接（应用启动时
  // 报 `E_STORY_PYTHON_NOT_FOUND`，而 prepare 自己还显示成功）。解引用后是实体文件。
  await fsp.cp(root, RUNTIME_DIR, { recursive: true, dereference: true })
  await fsp.rm(staging, { recursive: true, force: true })

  // ffmpeg：不再单独下载，直接用 [video] extra 里 imageio-ffmpeg 自带的二进制，
  // 和 python 一起发。ffprobe 不在那个 wheel 里，只能由调用方用 --ffprobe 提供。
  await fsp.mkdir(path.join(RUNTIME_DIR, 'bin'), { recursive: true })
  const components = {
    python: versionOf(path.join(RUNTIME_DIR, RUNTIME_LAYOUT.python)) ?? 'unknown',
    ffmpeg: '',
    ffprobe: '',
    storydb: '',
  }
  if (!options.skipFfmpeg) {
    const bundled = spawnSync(
      path.join(RUNTIME_DIR, RUNTIME_LAYOUT.python),
      ['-c', `import ${FFMPEG_SOURCE.module} as m; print(m.get_ffmpeg_exe())`],
      { encoding: 'utf8' },
    )
    const source = bundled.status === 0 ? bundled.stdout.trim() : ''
    if (source && (await exists(source))) {
      const target = path.join(RUNTIME_DIR, FFMPEG_SOURCE.target)
      await fsp.copyFile(source, target)
      await fsp.chmod(target, 0o755)
      // 版本号只是记账用；拿不到就退回文件名里的 vX.Y（imageio 的命名带版本）。
      const fromName = /-v(\d+(?:\.\d+)*)/.exec(path.basename(source))?.[1]
      components.ffmpeg = versionOfWithRetry(target) ?? (fromName ? `ffmpeg ${fromName}` : 'unknown')
      log(`${FFMPEG_SOURCE.label}：${source} → ${FFMPEG_SOURCE.target}`)
    } else {
      log('警告：{0} 里找不到 ffmpeg——bin/ffmpeg 缺失，视频作业会在 preflight 阶段被拒（E_FFMPEG_MISSING）。'.replace('{0}', FFMPEG_SOURCE.module))
    }
  }
  if (options.ffprobePath) {
    if (!(await exists(options.ffprobePath))) throw new Error(`--ffprobe 指向的文件不存在：${options.ffprobePath}`)
    const target = path.join(RUNTIME_DIR, RUNTIME_LAYOUT.ffprobe)
    await fsp.copyFile(options.ffprobePath, target)
    await fsp.chmod(target, 0o755)
    components.ffprobe = versionOf(target) ?? 'unknown'
    log(`ffprobe：${options.ffprobePath} → ${RUNTIME_LAYOUT.ffprobe}`)
  } else {
    components.ffprobe = 'missing'
    log('ffprobe 没提供（可用 --ffprobe 指定）：视频探测走 OpenCV 兜底。')
  }
  if (!components.ffmpeg) components.ffmpeg = 'missing'

  // 自检必须跑最终目录里的 python（staging 此刻已经删了）；否则悬空链接会蒙混过关。
  const storydbCheck = spawnSync(
    path.join(RUNTIME_DIR, RUNTIME_LAYOUT.python),
    ['-c', 'import storydb, mcp; print(storydb.__version__)'],
    { encoding: 'utf8' },
  )
  if (storydbCheck.status !== 0) throw new Error(`自检失败：import storydb, mcp\n${storydbCheck.stderr}`)
  components.storydb = storydbCheck.stdout.trim()

  const release = await writeManifest(RUNTIME_DIR, components, options.storydbPath)
  log(`写出 ${path.relative(ROOT, path.join(RUNTIME_DIR, RUNTIME_LAYOUT.manifest))}（${release.files.length} 个文件记账）`)
  const size = await du(RUNTIME_DIR)
  log(`体积约 ${size}MB`)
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
