/**
 * python 运行时的纯函数部分：下载清单、sha256、Mach-O 探测、签名/公证参数、
 * RELEASE.json 的生成与校验。
 *
 * 这里**不做** IO 副作用（下载、解包、codesign），那些在 `prepare-python.mjs`
 * 与 `sign-macos.mjs` 里；这样单测不需要网络、也不需要真二进制。
 */
import { createHash } from 'node:crypto'

/**
 * 固定的下载清单。
 *
 * `sha256` 留空表示「允许跑一次再回填」：`prepare-python.mjs` 只有在带
 * `--allow-unpinned` 时才会继续，并把算出来的哈希写进 RELEASE.json。CI 与
 * 正式发布必须先把 sha256 填进来，否则构建不可复现。
 */
export const PINNED = {
  python: {
    version: '3.13.3',
    url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20250409/cpython-3.13.3%2B20250409-aarch64-apple-darwin-install_only.tar.gz',
    sha256: '',
    archiveRoot: 'python',
    home: 'python',
  },
  ffmpeg: {
    name: 'ffmpeg',
    url: 'https://evermeet.cx/ffmpeg/getrelease/zip',
    sha256: '',
    binary: 'ffmpeg',
  },
  ffprobe: {
    name: 'ffprobe',
    url: 'https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip',
    sha256: '',
    binary: 'ffprobe',
  },
}

const MACHO_MAGIC = new Set([
  0xfeedface, // 32 位小端
  0xfeedfacf, // 64 位小端
  0xcefaedfe, // 32 位大端
  0xcffaedfe, // 64 位大端
  0xcafebabe, // universal
  0xbebafeca,
])

/** 这段字节像不像 Mach-O（universal / 64 / 32 位都算）。 */
export function isMachO(header) {
  if (!header || header.length < 4) return false
  return MACHO_MAGIC.has(header.readUInt32BE(0)) || MACHO_MAGIC.has(header.readUInt32LE(0))
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * 逐文件签名参数。
 *
 * `--deep` 官方文档写明不可靠（会跳过某些嵌套代码），所以对 `resources/python`
 * 下的每个 Mach-O 逐个签，先深后浅。
 */
export function codesignArgs(file, options = {}) {
  const identity = options.identity ?? '-'
  const args = ['--force', '--timestamp', '--sign', identity]
  if (options.hardenedRuntime !== false) args.push('--options', 'runtime')
  if (options.entitlements) args.push('--entitlements', options.entitlements)
  args.push(file)
  return args
}

export function verifyCodesignArgs(file, options = {}) {
  const args = ['--verify', '--strict', '--verbose=2']
  if (options.deep) args.push('--deep')
  args.push(file)
  return args
}

/** 公证之后 Gatekeeper 的验收命令；`--type execute` 才是评估 `app` 的正确姿势。 */
export function spctlArgs(appPath) {
  return ['-a', '-vv', '--type', 'execute', appPath]
}

export function notarytoolArgs({ appleId, teamId, password, file }) {
  return [
    'notarytool',
    'submit',
    file,
    '--apple-id',
    appleId,
    '--team-id',
    teamId,
    '--password',
    password,
    '--wait',
    '--output-format',
    'json',
  ]
}

/** RELEASE.json：一个文件一份 sha256，外加组件版本，供 verify 与排障用。 */
export function buildRelease({ pythonVersion, components, files, generatedAt }) {
  return {
    schema: 1,
    generatedAt: generatedAt ?? new Date().toISOString(),
    python: { version: pythonVersion },
    components: { ...components },
    files: [...files].sort((left, right) => left.path.localeCompare(right.path)),
  }
}

/** 校验 RELEASE.json 的形状与自洽性（不碰磁盘）。 */
export function validateRelease(release) {
  const errors = []
  if (!release || typeof release !== 'object') return { ok: false, errors: ['不是对象'] }
  if (release.schema !== 1) errors.push(`schema 必须是 1，实际 ${String(release.schema)}`)
  if (typeof release.generatedAt !== 'string' || Number.isNaN(Date.parse(release.generatedAt))) {
    errors.push('generatedAt 不是合法时间')
  }
  if (!release.python || typeof release.python.version !== 'string' || !release.python.version) {
    errors.push('缺少 python.version')
  }
  for (const name of ['ffmpeg', 'ffprobe']) {
    if (typeof release.components?.[name] !== 'string' || !release.components[name]) {
      errors.push(`缺少 components.${name}`)
    }
  }
  if (!Array.isArray(release.files) || release.files.length === 0) {
    errors.push('files 为空')
  } else {
    const seen = new Set()
    for (const entry of release.files) {
      if (!entry || typeof entry.path !== 'string' || !entry.path) errors.push('files[].path 非法')
      else if (seen.has(entry.path)) errors.push(`重复的 path：${entry.path}`)
      else seen.add(entry.path)
      if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
        errors.push(`files[].sha256 非法：${String(entry?.path)}`)
      }
      if (!Number.isInteger(entry.size) || entry.size <= 0) errors.push(`files[].size 非法：${String(entry?.path)}`)
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * 运行时目录树的相对路径约定（prepare 与 verify 共用，免得两处各写一份）：
 *
 * ```
 * resources/python/            python 发行版的根（python/bin/python3、lib/python3.13/site-packages）
 * resources/python/bin/ffmpeg
 * resources/python/bin/ffprobe
 * resources/python/RELEASE.json
 * ```
 */
export const RUNTIME_LAYOUT = {
  dir: 'resources/python',
  manifest: 'RELEASE.json',
  python: 'bin/python3',
  ffmpeg: 'bin/ffmpeg',
  ffprobe: 'bin/ffprobe',
}

/** 自检要跑的几条命令（RELEASE.json 里也记一份，排障时能对照）。 */
export function selfChecks(pythonPath) {
  return [
    { name: 'import storydb, mcp', command: pythonPath, args: ['-c', 'import storydb, mcp; print(storydb.__version__)'] },
    { name: 'ffmpeg -version', command: 'ffmpeg', args: ['-version'] },
    { name: 'ffprobe -version', command: 'ffprobe', args: ['-version'] },
    { name: 'python -m storydb.serve --selftest', command: pythonPath, args: ['-m', 'storydb.serve', '--selftest'] },
  ]
}

/** dry-run 的人话计划。 */
export function describePlan({ pinned = PINNED, layout = RUNTIME_LAYOUT } = {}) {
  return [
    `1. 下载 python ${pinned.python.version}（${pinned.python.url}）并校验 sha256`,
    `2. 解包到 ${layout.dir}，把依赖装进它的 site-packages：storydb[serve,video]`,
    `3. 下载 ${pinned.ffmpeg.name}/${pinned.ffprobe.name} 静态二进制 → ${layout.dir}/bin`,
    `4. 自检：import storydb, mcp / ffmpeg -version / ffprobe -version / storydb.serve --selftest`,
    `5. 写 ${layout.dir}/${layout.manifest}（每个文件的 sha256 + 组件版本）`,
  ]
}
