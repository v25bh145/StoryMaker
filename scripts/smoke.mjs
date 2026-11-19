import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const electron = require('electron')
const TIMEOUT_MS = 120_000

let finished = false
const env = { ...process.env, STORYMAKER_SMOKE: '1', ELECTRON_DISABLE_SECURITY_WARNINGS: '1' }
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electron, ['apps/shell'], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
})

const timer = setTimeout(() => {
  fail('smoke timed out')
}, TIMEOUT_MS)

function finish(code, message) {
  if (finished) return
  finished = true
  clearTimeout(timer)
  if (message) console.log(message)
  try {
    child.kill('SIGTERM')
  } catch {
    // ignore
  }
  setTimeout(() => process.exit(code), 50)
}

function fail(message) {
  finish(1, `SMOKE_ERROR: ${message}`)
}

let stdoutBuffer = ''
child.stdout.on('data', (chunk) => {
  stdoutBuffer += chunk.toString()
  for (const line of stdoutBuffer.split('\n')) {
    if (line.includes('SMOKE_OK')) finish(0, 'SMOKE_OK')
    else if (line.includes('SMOKE_FAIL')) finish(1, line.trim())
  }
  const lastNewline = stdoutBuffer.lastIndexOf('\n')
  if (lastNewline >= 0) stdoutBuffer = stdoutBuffer.slice(lastNewline + 1)
})

child.stderr.on('data', (chunk) => {
  const text = chunk.toString()
  for (const line of text.split('\n')) {
    if (line.trim()) console.error(`[electron] ${line}`)
  }
})

child.on('exit', (code, signal) => {
  if (finished) return
  if (code === 0) finish(1, 'SMOKE_ERROR: electron exited before reporting SMOKE_OK')
  else finish(1, `SMOKE_ERROR: electron exited with code ${code} (${signal ?? 'no signal'})`)
})

child.on('error', (error) => {
  fail(error.message)
})
