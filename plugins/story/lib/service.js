'use strict'

/**
 * 故事服务的生命周期：懒启动、复用已跑实例、健康轮询、有限重启、优雅退出。
 *
 * 约定：所有对外的异步方法自己吞掉异常并收敛成 `{code, message}`；
 * 插件主模块崩溃 = 应用崩溃，所以这里不允许有未捕获的 rejection。
 */

const fs = require('node:fs/promises')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { storyError } = require('./errors')
const { createClient } = require('./api')

const DEFAULT_HEALTH_TIMEOUT_MS = process.platform === 'win32' ? 20_000 : 8_000
const DEFAULT_POLL_MS = 100
const DEFAULT_RESTART_DELAYS = [1_000, 3_000, 9_000]
const DISPOSE_BUDGET_MS = 2_500
const STDERR_TAIL = 20

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function defaultSpawn(command, args, options) {
  return spawn(command, args, options)
}

async function defaultReadState(file) {
  const text = await fs.readFile(file, 'utf8')
  return JSON.parse(text)
}

class StoryService {
  constructor(options = {}) {
    this.python = options.python
    this.stateDir = options.stateDir
    this.env = options.env ?? process.env
    this.log = options.log ?? (() => {})
    this.onStatus = options.onStatus ?? (() => {})
    this.redact = options.redact ?? ((text) => String(text ?? ''))
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? defaultSleep
    this.spawn = options.spawn ?? defaultSpawn
    this.readState = options.readState ?? defaultReadState
    this.clientFactory = options.clientFactory ?? ((clientOptions) => createClient(clientOptions))
    this.healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS
    this.restartDelays = options.restartDelays ?? DEFAULT_RESTART_DELAYS
    this.onClient = options.onClient ?? (() => {})

    this.child = null
    this.client = null
    this.state = 'idle'
    this.port = 0
    this.version = ''
    this.schema = 0
    this.error = null
    this.restarts = 0
    this.stopping = false
    this.stderrTail = []
    this._pending = null
    this._restartPromise = null
  }

  get stateFilePath() {
    return path.join(this.stateDir, 'serve.json')
  }

  status() {
    return {
      state: this.state,
      port: this.port,
      version: this.version,
      schema: this.schema,
      restarts: this.restarts,
      error: this.error ? { code: this.error.code ?? 'E_STORY', message: this.error.message } : null,
    }
  }

  /** 已就绪时的 HTTP 端点（含 token）。没起来返回 null，**不会**顺手拉起守护进程。 */
  endpoint() {
    if (!this.client || this.state !== 'running') return null
    if (!this.client.port || !this.client.token) return null
    return { port: this.client.port, token: this.client.token }
  }

  #emitStatus() {
    try {
      this.onStatus(this.status())
    } catch (error) {
      this.log(`状态回调失败：${this.redact(error && error.message)}`)
    }
  }

  /** 幂等：并发调用共享同一个启动过程。 */
  async ensure() {
    if (this.client) return this.client
    if (this._pending) return this._pending
    const task = this.#ensureOnce().finally(() => {
      if (this._pending === task) this._pending = null
    })
    this._pending = task
    return task
  }

  async #ensureOnce() {
    if (this._restartPromise) {
      try {
        await this._restartPromise
      } catch {
        // 重启失败已经记在 this.error 里，下面会再试一次。
      }
      if (this.client) return this.client
    }
    if (this.state === 'down') {
      // 「再次操作可恢复」：手动重试清零计数。
      this.restarts = 0
      this.error = null
      this.state = 'idle'
    }
    const reused = await this.#tryReuse()
    if (reused) return this.client
    await this.#start()
    return this.client
  }

  async #tryReuse() {
    let state
    try {
      state = await this.readState(this.stateFilePath)
    } catch {
      return false
    }
    if (!state || !state.port || !state.token) return false
    try {
      const client = this.clientFactory({ port: state.port, token: state.token })
      await client.health()
      this.client = client
      this.port = state.port
      this.version = String(state.version ?? '')
      this.schema = Number(state.schema ?? 0)
      this.state = 'running'
      this.error = null
      this.log(`复用已在运行的故事服务（pid ${state.pid ?? '?'}，端口 ${state.port}）`)
      this.#emitStatus()
      this.onClient(this.client)
      return true
    } catch {
      // 有 serve.json 但探不通：当作残留，启动自己的实例（daemon 会接管锁）。
      this.log('serve.json 存在但探活失败，改为启动新实例')
      return false
    }
  }

  async #start() {
    if (!this.python || !this.python.command) {
      throw storyError('E_STORY_PYTHON_NOT_FOUND', '没有可用的 Python 运行时')
    }
    const args = [
      ...(this.python.args ?? []),
      '-m',
      'storydb.serve',
      '--port',
      '0',
      '--state-dir',
      this.stateDir,
    ]
    this.state = 'starting'
    this.error = null
    this.stderrTail = []
    this.#emitStatus()

    // stateDir 是 serve.json 的落点，也是守护进程的 cwd；首次使用时它还不存在。
    await fs.mkdir(this.stateDir, { recursive: true })
    const child = this.spawn(this.python.command, args, {
      cwd: this.stateDir,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    this.#attach(child)

    try {
      const ready = await this.#waitReady(child)
      this.client = ready.client
      this.port = ready.state.port
      this.version = String(ready.state.version ?? '')
      this.schema = Number(ready.state.schema ?? 0)
      this.state = 'running'
      this.error = null
      this.log(`故事服务已就绪（端口 ${this.port}，Python ${this.python.version}）`)
      this.#emitStatus()
      this.onClient(this.client)
      return this.client
    } catch (error) {
      this.client = null
      this.state = 'failed'
      this.error = error
      // 主动断开引用：这个进程的退出不该触发自动重启，失败已经交给调用方了。
      this.child = null
      try {
        child.kill('SIGKILL')
      } catch {
        // 已经退了。
      }
      this.#emitStatus()
      throw error
    }
  }

  #attach(child) {
    const stream = (chunk) => String(chunk ?? '')
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.setEncoding?.('utf8')
      child.stderr.on('data', (chunk) => {
        for (const line of stream(chunk).split('\n')) {
          const text = line.trim()
          if (!text) continue
          this.stderrTail.push(text)
          if (this.stderrTail.length > STDERR_TAIL) this.stderrTail.shift()
          this.log(`[storydb] ${this.redact(text)}`)
        }
      })
    }
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.setEncoding?.('utf8')
      child.stdout.on('data', (chunk) => {
        for (const line of stream(chunk).split('\n')) {
          const text = line.trim()
          if (!text) continue
          try {
            const payload = JSON.parse(text)
            if (payload && payload.event === 'ready') this.log('守护进程报告 ready')
            else if (payload && payload.event === 'reused') this.log('守护进程复用了已有实例')
          } catch {
            this.log(`[storydb] ${this.redact(text)}`)
          }
        }
      })
    }
    if (typeof child.on === 'function') {
      child.on('exit', (code, signal) => this.#onExit(child, code, signal))
      child.on('error', (error) => {
        this.log(`守护进程进程错误：${this.redact(error && error.message)}`)
      })
    }
  }

  async #waitReady(child) {
    const deadline = this.now() + this.healthTimeoutMs
    let exited = null
    const onExit = (code, signal) => {
      exited = { code, signal }
    }
    child.once('exit', onExit)
    try {
      while (this.now() < deadline) {
        if (exited) {
          throw storyError('E_STORY_SERVE_START', `守护进程启动后立刻退出（code=${exited.code}）`, {
            stderr: this.stderrTail.slice(-5),
          })
        }
        let state = null
        try {
          state = await this.readState(this.stateFilePath)
        } catch {
          state = null
        }
        if (state && state.port && state.token) {
          try {
            const client = this.clientFactory({ port: state.port, token: state.token })
            await client.health()
            return { state, client }
          } catch {
            // 还没起来，继续等。
          }
        }
        await this.sleep(this.pollMs)
      }
      throw storyError('E_STORY_SERVE_START', `守护进程 ${this.healthTimeoutMs}ms 内没有就绪`, {
        stderr: this.stderrTail.slice(-5),
      })
    } finally {
      if (typeof child.removeListener === 'function') child.removeListener('exit', onExit)
    }
  }

  #onExit(child, code, signal) {
    if (this.child !== child) return
    this.child = null
    this.client = null
    this.port = 0
    if (this.stopping) {
      this.state = 'stopped'
      this.#emitStatus()
      return
    }
    this.state = 'restarting'
    this.error = storyError('E_STORY_SERVE_DOWN', `故事服务退出了（code=${code}，signal=${signal}）`)
    this.log(`守护进程意外退出（code=${code}, signal=${signal}），准备重启`)
    this.#emitStatus()
    this.#scheduleRestart()
  }

  #scheduleRestart() {
    if (this.stopping || this._restartPromise) return
    const task = this.#restartLoop()
    this._restartPromise = task
    task
      .catch(() => {
        // #restartLoop 自己收尾，这里只是不让 rejection 逃逸。
      })
      .finally(() => {
        if (this._restartPromise === task) this._restartPromise = null
      })
  }

  async #restartLoop() {
    for (let index = 0; index < this.restartDelays.length; index += 1) {
      if (this.stopping) return
      await this.sleep(this.restartDelays[index])
      if (this.stopping) return
      try {
        await this.#start()
        this.restarts = index + 1
        return
      } catch (error) {
        this.restarts = index + 1
        this.error = error
        this.log(`第 ${index + 1}/${this.restartDelays.length} 次重启失败：${this.redact(error.message)}`)
      }
    }
    this.state = 'down'
    this.error = storyError('E_STORY_SERVE_DOWN', '故事服务连续起不来，点重试或检查设置', {
      attempts: this.restartDelays.length,
      cause: this.error ? this.error.message : undefined,
    })
    this.#emitStatus()
  }

  async #waitExit(child, ms) {
    return new Promise((resolve) => {
      let done = false
      const finish = (value) => {
        if (done) return
        done = true
        resolve(value)
      }
      if (typeof child.once === 'function') child.once('exit', () => finish(true))
      this.sleep(ms).then(() => finish(false), () => finish(false))
    })
  }

  /** Give the daemon time to persist paused jobs before terminating it. */
  async stop(budgetMs = DISPOSE_BUDGET_MS) {
    this.stopping = true
    const child = this.child
    const client = this.client
    this.child = null
    this.client = null

    if (client) {
      try {
        await Promise.race([client.shutdown(), this.sleep(Math.min(400, budgetMs / 3))])
      } catch {
        // 服务已经没了。
      }
    }
    if (child) {
      const exited = await this.#waitExit(child, Math.max(200, budgetMs - 400))
      if (!exited) {
        try {
          child.kill('SIGKILL')
        } catch {
          // 已经退了。
        }
        await this.#waitExit(child, 200)
      }
    }
    this.state = 'stopped'
    this.#emitStatus()
  }
}

module.exports = { StoryService, DISPOSE_BUDGET_MS, DEFAULT_RESTART_DELAYS }
