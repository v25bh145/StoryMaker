import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRelease, sha256, validateRelease } from './lib/python-runtime.mjs'
import { storydbSourceRevision } from './lib/storydb-source.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const version = '3.13.3'
const archiveName = `python-${version}-embed-amd64.zip`
const archiveHash = '59ff76e16e6597de47474fb22be69e7191a89116910d728ab735079b078e52db'
const cacheDir = path.join(root, '.cache', 'python-runtime')
const output = path.join(root, 'resources', 'python-win-x64')
const storydb = path.resolve(root, process.env.STORYMAKER_STORYDB_SOURCE || 'plugins/story/storydb')
const uv = process.env.STORYMAKER_UV || 'uv'

function run(command, args, options) {
  execFileSync(command, args, { cwd: root, stdio: 'inherit', ...options })
}

function pnpm(args) {
  run('pnpm', args, { shell: process.platform === 'win32' })
}

function pythonArchive() {
  fs.mkdirSync(cacheDir, { recursive: true })
  const archive = path.join(cacheDir, archiveName)
  if (fs.existsSync(archive) && sha256(fs.readFileSync(archive)) === archiveHash) return archive
  const scratch = fs.mkdtempSync(path.join(cacheDir, '.download-'))
  try {
    const temp = path.join(scratch, archiveName)
    run('curl', ['-fL', '--retry', '3', '-o', temp, `https://www.python.org/ftp/python/${version}/${archiveName}`])
    if (sha256(fs.readFileSync(temp)) !== archiveHash) throw new Error('Windows Python 归档的 SHA-256 校验失败')
    fs.rmSync(archive, { force: true })
    fs.renameSync(temp, archive)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
  return archive
}

function writeRelease(runtime, site) {
  const binaries = path.join(site, 'imageio_ffmpeg', 'binaries')
  const ffmpeg = fs.readdirSync(binaries).find((name) => /^ffmpeg-win-x86_64-.*\.exe$/.test(name))
  if (!ffmpeg) throw new Error('Windows x64 wheel 中缺少 FFmpeg')
  const tracked = [
    path.join(runtime, 'bin', 'python.exe'),
    path.join(runtime, 'bin', 'python313.dll'),
    path.join(site, 'storydb', '__init__.py'),
    path.join(binaries, ffmpeg),
  ]
  const files = tracked.map((file) => {
    const bytes = fs.readFileSync(file)
    return { path: path.relative(runtime, file).split(path.sep).join('/'), size: bytes.length, sha256: sha256(bytes) }
  })
  const storyVersion = fs.readdirSync(site).find((name) => /^storydb-.*\.dist-info$/.test(name))
  if (!storyVersion) throw new Error('Windows 运行时中缺少 StoryDB 安装信息')
  const release = buildRelease({ pythonVersion: version, components: {
    ffmpeg, storydb: storyVersion.slice('storydb-'.length, -'.dist-info'.length),
  }, files })
  release.storydbSource = storydbSourceRevision(storydb)
  const checked = validateRelease(release)
  if (!checked.ok) throw new Error(checked.errors.join('；'))
  fs.writeFileSync(path.join(runtime, 'RELEASE.json'), `${JSON.stringify(release, null, 2)}\n`)
}

function prepareRuntime() {
  const archive = pythonArchive()
  fs.mkdirSync(path.dirname(output), { recursive: true })
  const scratch = fs.mkdtempSync(path.join(path.dirname(output), '.python-win-x64-'))
  try {
    const runtime = path.join(scratch, 'python')
    const bin = path.join(runtime, 'bin')
    const site = path.join(bin, 'Lib', 'site-packages')
    fs.mkdirSync(bin, { recursive: true })
    run('tar', ['-xf', archive, '-C', bin])
    fs.writeFileSync(path.join(bin, 'python313._pth'), 'python313.zip\n.\nLib/site-packages\nimport site\n')

    run(uv, ['build', '--wheel', '--out-dir', scratch, storydb])
    const wheel = fs.readdirSync(scratch).find((file) => /^storydb-.*\.whl$/.test(file))
    if (!wheel) throw new Error('未找到构建的 StoryDB wheel')
    run(uv, ['pip', 'install', '--target', site, '--python-version', '3.13',
      '--python-platform', 'x86_64-pc-windows-msvc', '--only-binary', ':all:', `${path.join(scratch, wheel)}[serve,video]`])
    writeRelease(runtime, site)
    fs.rmSync(output, { recursive: true, force: true })
    fs.renameSync(runtime, output)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

try {
  run(uv, ['--version'])
  prepareRuntime()
  if (!process.argv.includes('--runtime-only')) {
    pnpm(['run', 'build'])
    // pnpm dlx 的嵌套路径可能超出 NSIS 编译器可处理的长度。
    run('npx', ['--yes', 'electron-builder@26.18.0', '--win', 'nsis', '--x64', '--publish', 'never'],
      { shell: process.platform === 'win32' })
  }
} catch (error) {
  console.error(`[dist:win] ${error.message}`)
  process.exitCode = 1
}
