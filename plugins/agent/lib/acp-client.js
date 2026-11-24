'use strict'

/**
 * ACP 的 stdio 客户端：一行一个 JSON-RPC 帧（见 DSH 的 `--profile acp` 文档）。
 *
 * 只做传输层：请求、通知、服务端反向请求、进程退出。会话语义在 main.js。
 */

const { spawn } = require('node:child_process')
const readline = require('node:readline')
const { EventEmitter } = require('node:events')

const DEFAULT_TIMEOUT_MS = 60_000
const STDERR_KEEP = 80

class AcpError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.details = details
  }
}

class AcpClient extends EventEmitter {
  constructor(options) {
    super()
    this.command = options.command
    this.args = Array.isArray(options.args) ? options.args : []
    this.env = options.env ?? process.env
    this.cwd = options.cwd
    this.log = options.log ?? (() => {})
    this.clientInfo = options.clientInfo ?? { name: 'storymaker-agent', version: '1.0.0' }
    // 这个 CLI 认哪些扩展位（ADR-0014 的能力位）。缺省全关：猜错会让 session/new 直接失败。
    this.capabilities = { externalMcpInjection: false, ...(options.capabilities ?? {}) }

    this.child = null
    this.nextId = 1
    this.pending = new Map()
    this.stderrLines = []
    this.closed = false
    this.closing = false
    this.exitInfo = null
    this.serverRequestHandler = null
  }

  get alive() {
    return Boolean(this.child && !this.closed)
  }

  /** 能力位查询，供会话语义决定拼不拼某个字段。 */
  supports(name) {
    return Boolean(this.capabilities && this.capabilities[name])
  }

  /** 拉起进程并完成 initialize。 */
  start() {
    if (this.child) return Promise.resolve(this.initializeResult)
    this.child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    this.child.on('error', (error) => {
      this.#failAll(new AcpError('E_SPAWN', `无法启动 ${this.command}: ${error.message}`, error))
    })

    const out = readline.createInterface({ input: this.child.stdout })
    out.on('line', (line) => this.#onLine(line))

    const err = readline.createInterface({ input: this.child.stderr })
    err.on('line', (line) => {
      const text = line.trim()
      if (!text) return
      this.stderrLines.push(text)
      if (this.stderrLines.length > STDERR_KEEP) this.stderrLines.shift()
      this.log(`[acp:stderr] ${text}`)
    })

    this.child.on('close', (code, signal) => {
      this.closed = true
      this.exitInfo = { code, signal, stderr: this.stderrLines.slice(-8).join('\n') }
      this.#failAll(
        new AcpError(
          'E_PROCESS_EXIT',
          `dsh 进程已退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`,
          this.exitInfo,
        ),
      )
      this.emit('exit', this.exitInfo)
    })

    return this.initialize().then((result) => {
      this.initializeResult = result
      return result
    })
  }

  initialize() {
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: this.clientInfo,
    })
  }

  request(method, params, options = {}) {
    if (this.closed || !this.child) {
      return Promise.reject(new AcpError('E_PROCESS_EXIT', 'dsh 进程未运行'))
    }
    const id = this.nextId++
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    return new Promise((resolve, reject) => {
      let timer = null
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new AcpError('E_TIMEOUT', `ACP 请求 ${method} 超时（${timeoutMs}ms）`))
        }, timeoutMs)
        timer.unref?.()
      }
      this.pending.set(id, { resolve, reject, timer, method })
      this.#send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method, params) {
    if (this.closed || !this.child) return
    this.#send({ jsonrpc: '2.0', method, params })
  }

  #send(message) {
    if (!this.child?.stdin?.writable) return
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch (error) {
      this.log(`[acp] 写入失败: ${error.message}`)
    }
  }

  #onLine(line) {
    const text = line.trim()
    if (!text) return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      this.log(`[acp] 无法解析的行: ${text.slice(0, 300)}`)
      return
    }
    if (message && typeof message === 'object' && message.method) {
      if (message.id !== undefined && message.id !== null) {
        this.#onServerRequest(message)
      } else {
        this.emit('notification', message.method, message.params ?? {})
      }
      return
    }
    if (!message || message.id === undefined || message.id === null) return
    const waiter = this.pending.get(message.id)
    if (!waiter) return
    this.pending.delete(message.id)
    if (waiter.timer) clearTimeout(waiter.timer)
    if (message.error) {
      waiter.reject(
        new AcpError(
          'E_ACP',
          message.error.message ?? `${waiter.method} 失败`,
          message.error,
        ),
      )
    } else {
      waiter.resolve(message.result ?? null)
    }
  }

  async #onServerRequest(message) {
    let result
    let error
    try {
      if (!this.serverRequestHandler) {
        throw new AcpError('E_UNSUPPORTED', `客户端不支持 ${message.method}`)
      }
      result = await this.serverRequestHandler(message.method, message.params ?? {}, message)
    } catch (caught) {
      error = {
        code: -32000,
        message: caught instanceof Error ? caught.message : String(caught),
      }
    }
    if (this.closed) return
    this.#send(
      error
        ? { jsonrpc: '2.0', id: message.id, error }
        : { jsonrpc: '2.0', id: message.id, result: result ?? {} },
    )
  }

  #failAll(error) {
    for (const [, waiter] of this.pending) {
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.pending.clear()
  }

  /** 先关 stdin 让 dsh 自己收尾；超时才升级成信号。 */
  close(graceMs = 2_000) {
    if (!this.child || this.closing) return Promise.resolve()
    this.closing = true
    const child = this.child
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolve()
      }
      child.once('close', finish)
      try {
        child.stdin.end()
      } catch {
        // 已经关了就算了。
      }
      setTimeout(() => {
        if (done) return
        try {
          child.kill('SIGTERM')
        } catch {
          // 进程可能已经没了。
        }
        setTimeout(() => {
          if (done) return
          try {
            child.kill('SIGKILL')
          } catch {
            // 同上。
          }
          finish()
        }, 1_000)
      }, graceMs)
    })
  }

  kill() {
    try {
      this.child?.kill('SIGKILL')
    } catch {
      // 忽略。
    }
  }
}

module.exports = { AcpClient, AcpError }
