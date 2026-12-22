import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PINNED, sha256 } from './lib/python-runtime.mjs'
import { storydbSourceRevision } from './lib/storydb-source.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const source = path.resolve(root, process.env.STORYMAKER_STORYDB_SOURCE || 'plugins/story/storydb')
const resources = path.join(root, 'resources')
const mac = path.join(resources, 'python')
const windows = path.join(resources, 'python-win-x64')
const macPython = path.join(mac, 'bin', 'python3')
const nativeManifest = process.platform === 'darwin' && process.arch === 'arm64' ? path.join(mac, 'RELEASE.json')
  : process.platform === 'win32' && process.arch === 'x64' ? path.join(windows, 'RELEASE.json') : null

function run(command, args) {
  execFileSync(command, args, { cwd: root, stdio: 'inherit' })
}

function refresh(python, wheel, runtime, site, manifest, fingerprint) {
  // Build and install the pure Python wheel in staging first. The target can be
  // the Windows distribution prepared on a Mac as well as the native runtime.
  const temporary = fs.mkdtempSync(path.join(site, '.storydb-refresh-'))
  const moved = []
  const installed = []
  try {
    run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', '--no-compile', '--target', temporary, wheel])
    const entries = fs.readdirSync(temporary).filter((entry) => entry === 'storydb' || /^storydb-.*\.dist-info$/.test(entry))
    const metadata = entries.find((entry) => entry.endsWith('.dist-info'))
    if (!metadata || !entries.includes('storydb')) throw new Error('StoryDB wheel 安装不完整')
    const backup = path.join(temporary, 'previous')
    fs.mkdirSync(backup)
    for (const entry of fs.readdirSync(site).filter((entry) => entry === 'storydb' || /^storydb-.*\.dist-info$/.test(entry))) {
      fs.renameSync(path.join(site, entry), path.join(backup, entry))
      moved.push(entry)
    }
    for (const entry of entries) {
      fs.renameSync(path.join(temporary, entry), path.join(site, entry))
      installed.push(entry)
    }
    manifest.storydbSource = fingerprint
    manifest.components.storydb = metadata.slice('storydb-'.length, -'.dist-info'.length)
    for (const entry of manifest.files.filter(({ path: file }) => file.endsWith('/site-packages/storydb/__init__.py'))) {
      const content = fs.readFileSync(path.join(runtime, entry.path))
      entry.size = content.length
      entry.sha256 = sha256(content)
    }
    const stagedManifest = path.join(temporary, 'RELEASE.json')
    fs.writeFileSync(stagedManifest, JSON.stringify(manifest, null, 2) + '\n')
    fs.renameSync(stagedManifest, path.join(runtime, 'RELEASE.json'))
  } catch (error) {
    for (const entry of installed) fs.rmSync(path.join(site, entry), { recursive: true, force: true })
    for (const entry of moved) fs.renameSync(path.join(temporary, 'previous', entry), path.join(site, entry))
    throw error
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

function main() {
  if (nativeManifest && !fs.existsSync(nativeManifest)) {
    if (process.platform === 'darwin') {
      run(process.execPath, ['scripts/prepare-python.mjs', '--download'])
    } else {
      run(process.execPath, ['scripts/dist-windows.mjs', '--runtime-only'])
    }
  }

  const fingerprint = storydbSourceRevision(source)
  const targets = [
    [mac, path.join(mac, 'lib', `python${PINNED.python.version.split('.').slice(0, 2).join('.')}`, 'site-packages')],
    [windows, path.join(windows, 'bin', 'Lib', 'site-packages')],
  ].flatMap(([runtime, site]) => {
    if (process.platform === 'win32' && runtime !== windows) return []
    const file = path.join(runtime, 'RELEASE.json')
    if (!fs.existsSync(file)) return []
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    return manifest.storydbSource === fingerprint && fs.existsSync(path.join(site, 'storydb', '__init__.py'))
      ? [] : [{ runtime, site, manifest }]
  })
  if (!targets.length) return console.log('[story-runtime] 运行时已是最新或由当前平台的外部 Python 提供')

  // Windows embedded Python deliberately has no pip. On Windows use the
  // packaging installer in that case, so the runtime also gets its dependencies.
  if (process.platform === 'win32') {
    run(process.execPath, ['scripts/dist-windows.mjs', '--runtime-only'])
    return
  }

  const python = process.env.STORYMAKER_BUILD_PYTHON || (process.platform === 'darwin' && process.arch === 'arm64' && fs.existsSync(macPython) ? macPython : 'python3')
  const staging = fs.mkdtempSync(path.join(resources, '.storydb-wheel-'))
  try {
    run(python, ['-m', 'pip', 'wheel', '--disable-pip-version-check', '--no-deps', '--wheel-dir', staging, source])
    const wheel = fs.readdirSync(staging).find((name) => /^storydb-.*-none-any\.whl$/.test(name))
    if (!wheel) throw new Error('未找到可跨平台安装的 StoryDB wheel')
    for (const { runtime, site, manifest } of targets) {
      refresh(python, path.join(staging, wheel), runtime, site, manifest, fingerprint)
      console.log(`[story-runtime] 已刷新 ${path.relative(root, runtime)}`)
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

main()
