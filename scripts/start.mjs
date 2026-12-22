import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('..', import.meta.url))
const electron = require('electron')

function developmentExecutable() {
  if (process.platform !== 'darwin') return electron
  const source = path.resolve(electron, '../../..')
  const version = require('electron/package.json').version
  const revision = Math.trunc(statSync(electron).mtimeMs)
  const iconFile = 'storymaker-icon.icns'
  const icon = readFileSync(path.join(root, 'build', iconFile))
  const iconRevision = createHash('sha256').update(icon).digest('hex').slice(0, 12)
  const cache = path.join(root, '.cache', 'macos-app', `v2-${version}-${process.arch}-${revision}-${iconRevision}`)
  const bundle = path.join(cache, 'StoryMaker.app')
  const executable = path.join(bundle, 'Contents/MacOS/StoryMaker')
  if (existsSync(executable)) return executable

  mkdirSync(cache, { recursive: true })
  const staging = mkdtempSync(path.join(cache, '.build-'))
  try {
    const copy = path.join(staging, 'StoryMaker.app')
    execFileSync('/usr/bin/ditto', [source, copy])
    const info = path.join(copy, 'Contents/Info.plist')
    execFileSync('/usr/bin/plutil', [
      '-replace', 'CFBundleName', '-string', 'StoryMaker', info,
    ])
    execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleDisplayName', '-string', 'StoryMaker', info])
    execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleExecutable', '-string', 'StoryMaker', info])
    execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', 'dev.storymaker.app.development', info])
    execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIconFile', '-string', iconFile, info])
    writeFileSync(path.join(copy, 'Contents/Resources', iconFile), icon)
    renameSync(path.join(copy, 'Contents/MacOS', path.basename(electron)), path.join(copy, 'Contents/MacOS/StoryMaker'))
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', copy])
    try {
      renameSync(copy, bundle)
    } catch (error) {
      if (!existsSync(executable)) throw error
    }
    return executable
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

const child = spawn(developmentExecutable(), [path.join(root, 'apps/shell'), ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: true,
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { if (!child.killed) child.kill(signal) })
}
child.on('error', (error) => { console.error(error.message); process.exitCode = 1 })
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1) })
