'use strict'

/**
 * 代理agent 插件主进程模块。
 *
 * 职责：dsh 进程池、ACP 会话映射、流式转写、权限审批、代理/对话持久化、剪贴板。
 * 界面状态全部走 agent-state.json；这里不做 UI 判断。
 */

const fs = require('node:fs/promises')
const path = require('node:path')
const { AcpClient } = require('./lib/acp-client')
const { AgentState, newId, PERMISSIONS } = require('./lib/agent-state')
const { detectDsh } = require('./lib/dsh')
const { resolveStoryMcpServers } = require('./lib/story-mcp')

const DIALOG_TIMEOUT_MS = 5 * 60_000
const APPROVAL_TIMEOUT_MS = 120_000
const CANCEL_TIMEOUT_MS = 15_000

const fail = (code, message, details) => Object.assign(new Error(message), { code, details })

const PERMISSION_LABEL = {
  'read-only': '只读',
  'workspace-write': '工作区可写',
  'danger-full-access': '完全访问',
}

function userDataDir(ctx) {
  if (typeof ctx.paths?.userData === 'string' && ctx.paths.userData) return ctx.paths.userData
  if (process.env.STORYMAKER_AGENT_STATE_DIR) return process.env.STORYMAKER_AGENT_STATE_DIR
  try {
    // 插件主模块跑在 Electron 主进程里，userData 就是 StoryMaker 自己的。
    return require('electron').app.getPath('userData')
  } catch {
    return path.join(process.cwd(), '.storymaker-agent')
  }
}

function textOfToolContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const inner = block.content ?? block
    if (inner && inner.type === 'text' && typeof inner.text === 'string') parts.push(inner.text)
    else if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function configValue(options, configId) {
  const option = (options ?? []).find((item) => item && item.id === configId)
  return option ? { option, value: option.currentValue } : null
}

function modelLabel(value) {
  if (typeof value !== 'string' || !value) return ''
  try {
    const parsed = JSON.parse(value)
    if (Array.isArray(parsed)) return parsed[parsed.length - 1]
  } catch {
    // 不是 JSON 就用原值。
  }
  return value
}

/** file:// 里保留路径里的中文和空格。 */
function fileUri(target) {
  const encoded = target
    .split(path.sep)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  return `file://${encoded}`
}

module.exports = {
  activate(ctx) {
    const log = (...args) => ctx.log(...args)
    const state = new AgentState({
      filePath: path.join(userDataDir(ctx), 'agent-state.json'),
      log,
    })
    const ready = state.load().then(async () => {
      // 上次退出时还在 streaming 的消息没有进程可续了，统一收成 error，避免 UI 永久转圈。
      for (const conversation of state.data.conversations) {
        for (const message of conversation.messages) {
          if (message.status === 'streaming') {
            message.status = 'error'
            message.error = '应用退出前未完成'
          }
        }
      }
      await state.flush()
    })

    /** key = `${agentId}|${permission}`，因为权限模式是进程级环境变量。 */
    const pools = new Map()
    /** conversationId → {poolKey, messageId, usage, cancelled, done, resolveDone} */
    const running = new Map()
    /** approvalId → {resolve, timer} */
    const approvals = new Map()
    let seq = 0

    const nextEventId = () => `ev-${++seq}`

    const agentWindows = () =>
      ctx.windows.list().filter((window) => window.typeId === 'agent-workspace' || window.typeId === 'agent-conversation')

    const broadcast = (type, payload) => {
      const event = { id: nextEventId(), type, ...payload }
      for (const window of agentWindows()) {
        ctx.bus.emit(`win:${window.id}`, 'agent.event', event)
      }
    }

    /** 对话窗口当前显示的内容：编辑中的草稿优先，否则是 state 里记着的活动对话。 */
    const active = { draft: null }
    const activeSnapshot = () => ({
      conversationId: state.data.activeConversationId ?? null,
      draft: active.draft,
    })
    const broadcastActive = () => broadcast('active', activeSnapshot())

    const openConversationWindow = async () => {
      try {
        await ctx.windows.open('agent-conversation')
      } catch (error) {
        log(`打开对话窗口失败：${error.message}`)
      }
    }

    const draftDefaults = (agent) => ({
      agentId: agent.id,
      folderPath: state.data.lastFolderPath ?? state.data.folders[0]?.path ?? null,
      model: agent.defaults?.model ?? agent.model ?? '',
      effort: agent.defaults?.effort ?? agent.effort ?? '',
      permission: agent.defaults?.permission ?? agent.permission ?? 'workspace-write',
    })

    const emitConversation = (conversation) => broadcast('conversation', { conversation })

    const conversationBySession = (sessionId) =>
      state.data.conversations.find((item) => item.sessionId === sessionId) ?? null

    const agentOf = (conversation) =>
      state.findAgent(conversation?.agentId) ?? state.selectedAgent() ?? null

    const detectionOf = (agent) => {
      const detected = detectDsh({ configured: agent?.command })
      return detected.ok
        ? { ok: true, source: detected.source, detail: detected.detail }
        : { ok: false, error: detected.error, tried: detected.tried }
    }

    const snapshot = () => ({
      state: state.snapshot(),
      detection: detectionOf(state.selectedAgent()),
    })

    const closePool = async (key, reason) => {
      const pool = pools.get(key)
      if (!pool) return
      pools.delete(key)
      for (const [conversationId, entry] of running) {
        if (entry.poolKey !== key) continue
        finishMessage(conversationId, 'error', reason ?? '连接已断开')
      }
      await pool.client?.close().catch(() => {})
    }

    const closeAll = async () => {
      const keys = [...pools.keys()]
      await Promise.all(keys.map((key) => closePool(key, '应用正在退出')))
      await state.flush()
    }

    ctx.onDispose(() => {
      void closeAll()
    })

    // 对话窗口关掉时草稿没有容身之处，清掉它（工作区窗口不受影响）。
    ctx.windows.onClosed((window) => {
      if (window.typeId !== 'agent-conversation' || !active.draft) return
      active.draft = null
      broadcastActive()
    })

    // ---- 事件转写 ---------------------------------------------------------

    const findRunningMessage = (entry, conversationId) => {
      const conversation = state.findConversation(conversationId)
      return conversation?.messages.find((item) => item.id === entry.messageId) ?? null
    }

    const handleSessionUpdate = (pool, params) => {
      const update = params?.update
      const sessionId = params?.sessionId
      if (!update || !sessionId) return
      const conversation = conversationBySession(sessionId)
      if (!conversation) return
      const entry = running.get(conversation.id)
      if (!entry) return

      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          const text = update.content?.type === 'text' ? update.content.text ?? '' : ''
          if (!text) return
          const message = findRunningMessage(entry, conversation.id)
          if (!message) return
          entry.lastKind = 'text'
          state.updateMessage(conversation.id, message.id, { text: `${message.text}${text}` })
          broadcast('message-delta', {
            conversationId: conversation.id,
            messageId: message.id,
            text,
          })
          return
        }
        case 'agent_thought_chunk': {
          const text = update.content?.type === 'text' ? update.content.text ?? '' : ''
          if (!text) return
          const message = findRunningMessage(entry, conversation.id)
          if (!message) return
          const thoughts = message.thoughts.slice()
          if (entry.lastKind === 'thought' && thoughts.length > 0) {
            thoughts[thoughts.length - 1] = {
              ...thoughts[thoughts.length - 1],
              text: `${thoughts[thoughts.length - 1].text}${text}`,
            }
          } else {
            thoughts.push({ id: newId('t'), text, at: Date.now() })
          }
          entry.lastKind = 'thought'
          state.updateMessage(conversation.id, message.id, { thoughts })
          broadcast('thought-delta', {
            conversationId: conversation.id,
            messageId: message.id,
            thoughts,
          })
          return
        }
        case 'tool_call': {
          const message = findRunningMessage(entry, conversation.id)
          if (!message) return
          const tool = {
            id: update.toolCallId ?? newId('tool'),
            title: update.title ?? 'tool',
            kind: update.kind ?? 'other',
            status: update.status ?? 'in_progress',
            input: update.rawInput ?? null,
            output: '',
          }
          entry.lastKind = 'tool'
          const tools = [...message.tools.filter((item) => item.id !== tool.id), tool]
          state.updateMessage(conversation.id, message.id, { tools })
          broadcast('tool', { conversationId: conversation.id, messageId: message.id, tool })
          return
        }
        case 'tool_call_update': {
          const message = findRunningMessage(entry, conversation.id)
          if (!message || !update.toolCallId) return
          const existing = message.tools.find((item) => item.id === update.toolCallId)
          if (!existing) return
          const output = textOfToolContent(update.content)
          const tool = {
            ...existing,
            status: update.status ?? existing.status,
            output: output || existing.output,
          }
          const tools = message.tools.map((item) => (item.id === tool.id ? tool : item))
          state.updateMessage(conversation.id, message.id, { tools })
          broadcast('tool', { conversationId: conversation.id, messageId: message.id, tool })
          return
        }
        case 'usage_update': {
          const usage = {
            used: Number(update.used) || 0,
            size: Number(update.size) || 0,
          }
          entry.usage = usage
          state.setUsage(conversation.id, usage)
          broadcast('usage', { conversationId: conversation.id, usage })
          return
        }
        default:
          // config_option_update / available_commands_update 之类先不往 UI 推。
          return
      }
    }

    const handleNotification = (pool, method, params) => {
      if (method === 'session/update') handleSessionUpdate(pool, params)
    }

    // ---- 消息收尾 ---------------------------------------------------------

    function finishMessage(conversationId, status, errorText) {
      const entry = running.get(conversationId)
      if (!entry) return
      running.delete(conversationId)
      const conversation = state.findConversation(conversationId)
      if (!conversation) {
        entry.resolveDone?.()
        return
      }
      const message = conversation.messages.find((item) => item.id === entry.messageId)
      if (message) {
        const finished = {
          status,
          finishedAt: Date.now(),
          usageAtEnd: entry.usage ?? conversation.usage ?? null,
        }
        if (errorText) finished.error = errorText
        if (status === 'cancelled' && !message.text) finished.text = '（已暂停）'
        state.updateMessage(conversationId, message.id, finished)
        state.touchConversation(conversationId)
        broadcast('message-end', {
          conversationId,
          message: state.findConversation(conversationId)?.messages.find((item) => item.id === entry.messageId),
        })
      }
      entry.resolveDone?.()
    }

    // ---- 进程池 / 会话 ----------------------------------------------------

    const ensurePool = async (agent, permission) => {
      const key = `${agent.id}|${permission}`
      const existing = pools.get(key)
      if (existing?.client?.alive) return existing
      if (existing?.booting) {
        await existing.booting
        return pools.get(key) ?? existing
      }
      const detected = detectDsh({ configured: agent.command })
      if (!detected.ok) {
        throw fail('E_NO_DSH', detected.error)
      }
      const capabilities = detected.capabilities ?? { externalMcpInjection: false }
      const client = new AcpClient({
        command: detected.command,
        args: detected.args,
        capabilities,
        env: {
          ...process.env,
          ...detected.env,
          DSH_PERMISSION_MODE: permission,
          NO_COLOR: '1',
        },
        cwd: userDataDir(ctx),
        log,
      })
      const pool = {
        key,
        agentId: agent.id,
        permission,
        capabilities,
        client,
        sessions: new Set(),
        configs: new Map(),
        booting: null,
      }
      client.serverRequestHandler = (method, params) => handleApprovalRequest(pool, method, params)
      client.on('notification', (method, params) => handleNotification(pool, method, params))
      client.on('exit', (info) => {
        log(`dsh 退出：${JSON.stringify(info)}`)
        if (pools.get(key) === pool) pools.delete(key)
        for (const [conversationId, entry] of running) {
          if (entry.poolKey !== key) continue
          finishMessage(
            conversationId,
            entry.cancelled ? 'cancelled' : 'error',
            entry.cancelled ? undefined : `dsh 连接中断${info?.stderr ? `：${info.stderr}` : ''}`,
          )
        }
      })
      pool.booting = client
        .start()
        .then(() => {
          pools.set(key, pool)
          return pool
        })
        .catch(async (error) => {
          pools.delete(key)
          await client.close().catch(() => {})
          throw fail('E_DSH_START', `启动 dsh 失败：${error.message}`)
        })
        .finally(() => {
          pool.booting = null
        })
      return pool.booting
    }

    const applyConfig = async (pool, conversation) => {
      const model = conversation.model
      const effort = conversation.effort
      if (model) {
        const result = await pool.client.request('session/set_config_option', {
          sessionId: conversation.sessionId,
          configId: 'model',
          value: model,
        })
        if (Array.isArray(result?.configOptions)) {
          pool.configs.set(conversation.sessionId, result.configOptions)
        }
      }
      if (effort) {
        await pool.client
          .request('session/set_config_option', {
            sessionId: conversation.sessionId,
            configId: 'reasoning_effort',
            value: effort,
          })
          .catch((error) => log(`设置 reasoning_effort 失败：${error.message}`))
      }
    }

    /** 给对话插一条可见的系统提示；同文重复时不刷屏。 */
    const appendNotice = (conversation, text) => {
      const last = conversation.messages[conversation.messages.length - 1]
      if (last && last.role === 'system' && last.text === text) return
      const notice = {
        id: newId('m'),
        role: 'system',
        text,
        thoughts: [],
        tools: [],
        usageAtEnd: null,
        status: 'done',
        createdAt: Date.now(),
      }
      state.appendMessage(conversation.id, notice)
      broadcast('message', { conversationId: conversation.id, message: notice })
      emitConversation(conversation)
    }

    /**
     * 这次 `session/new` 带不带故事服务的 MCP。
     *
     * 两个门都得过：CLI 声明支持 `mcpServers`（能力位），且故事服务此刻健康。
     * 探测失败**绝不抛**——dsh 那边 `failOnStartupError: true`，一个起不来的 server
     * 会让整个会话建不出来，用户连「普通对话」都用不了。
     */
    const storyInjection = async (pool) => {
      if (!pool.capabilities?.externalMcpInjection) return { servers: [] }
      const resolved = await resolveStoryMcpServers({ bus: ctx.bus, log })
      if (resolved.servers.length > 0) return { servers: resolved.servers }
      return {
        servers: [],
        notice: `故事服务未就绪（${resolved.reason}），这轮没有 storyDB 工具。打开故事窗口、等服务起来后，下一条消息会带上。`,
      }
    }

    const ensureSession = async (pool, agent, conversation) => {
      if (conversation.sessionId && pool.sessions.has(conversation.sessionId)) return conversation.sessionId
      const cwd = conversation.folderPath
      try {
        await require('node:fs/promises').access(cwd)
      } catch {
        throw fail('E_NO_FOLDER', `工作区文件夹不存在或不可访问：${cwd}`)
      }
      if (conversation.sessionId) {
        try {
          const resumed = await pool.client.request('session/resume', {
            sessionId: conversation.sessionId,
            cwd,
            mcpServers: [],
          })
          pool.sessions.add(conversation.sessionId)
          if (Array.isArray(resumed?.configOptions)) {
            pool.configs.set(conversation.sessionId, resumed.configOptions)
            adoptDefaults(conversation, resumed.configOptions)
            cacheAgentOptions(agent, conversation, resumed.configOptions)
          }
          return conversation.sessionId
        } catch (error) {
          log(`resume ${conversation.sessionId} 失败，改为新会话：${error.message}`)
          state.setSessionId(conversation.id, null)
          conversation.sessionId = null
        }
      }
      const injection = await storyInjection(pool)
      if (injection.notice) appendNotice(conversation, injection.notice)
      const created = await pool.client.request('session/new', { cwd, mcpServers: injection.servers })
      if (!created?.sessionId) throw fail('E_ACP', 'dsh 没有返回 sessionId')
      state.setSessionId(conversation.id, created.sessionId)
      conversation.sessionId = created.sessionId
      broadcast('conversation', { conversation: state.findConversation(conversation.id) ?? conversation })
      pool.sessions.add(created.sessionId)
      if (Array.isArray(created.configOptions)) {
        pool.configs.set(created.sessionId, created.configOptions)
        adoptDefaults(conversation, created.configOptions)
      }
      const wantModel = conversation.model
      const wantEffort = conversation.effort
      adoptDefaults(conversation, created.configOptions)
      if (wantModel) conversation.model = wantModel
      if (wantEffort) conversation.effort = wantEffort
      await applyConfig(pool, conversation)
      cacheAgentOptions(agent, conversation, created.configOptions)
      return conversation.sessionId
    }

    /** 新会话把 dsh 的当前选择记进对话，之后模型选择器才有东西可显示。 */
    function adoptDefaults(conversation, options) {
      const model = configValue(options, 'model')
      if (!conversation.model && model?.value) conversation.model = model.value
      const effort = configValue(options, 'reasoning_effort')
      if (!conversation.effort && effort?.value) conversation.effort = effort.value
      state.setConversationConfig(conversation.id, {
        model: conversation.model,
        effort: conversation.effort,
      })
    }

    /** 把 dsh 报告的选项缓存到代理上，草稿（还没建对话）也能显示真实模型列表。 */
    function cacheAgentOptions(agent, conversation, options) {
      if (!agent || !Array.isArray(options) || options.length === 0) return
      state.setAgentConfig(agent.id, options, {
        model: conversation?.model ?? agent.defaults?.model ?? '',
        effort: conversation?.effort ?? agent.defaults?.effort ?? '',
        permission: conversation?.permission ?? agent.permission ?? 'workspace-write',
      })
    }

    /** 草稿还没有会话，临时开一个探一下模型/力度列表，再关掉。 */
    const probeAgentConfig = async (agent) => {
      const pool = await ensurePool(agent, agent.permission)
      const folder = state.data.folders.find((item) => item.path === state.data.lastFolderPath) ?? state.data.folders[0]
      const created = await pool.client.request('session/new', {
        cwd: folder?.path ?? userDataDir(ctx),
        mcpServers: [],
      })
      if (!created?.sessionId) throw fail('E_ACP', 'dsh 没有返回 sessionId')
      await pool.client
        .request('session/close', { sessionId: created.sessionId }, { timeoutMs: 10_000 })
        .catch(() => {})
      pool.sessions.delete(created.sessionId)
      pool.configs.delete(created.sessionId)
      const options = Array.isArray(created.configOptions) ? created.configOptions : []
      const defaults = {
        model: configValue(options, 'model')?.value ?? agent.defaults?.model ?? '',
        effort: configValue(options, 'reasoning_effort')?.value ?? agent.defaults?.effort ?? '',
        permission: agent.defaults?.permission ?? agent.permission,
      }
      state.setAgentConfig(agent.id, options, defaults)
      return { options, defaults }
    }

    // ---- 审批 -------------------------------------------------------------

    const handleApprovalRequest = async (pool, method, params) => {
      if (method !== 'session/request_permission') {
        throw fail('E_UNSUPPORTED', `不支持的 ACP 请求：${method}`)
      }
      const conversation = conversationBySession(params?.sessionId)
      if (!conversation) {
        throw fail('E_UNKNOWN_SESSION', '审批请求对应的会话不在本地记录里')
      }
      const options = Array.isArray(params.options) ? params.options : []
      const requestId = newId('req')
      const answer = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          approvals.delete(requestId)
          resolve(null)
        }, APPROVAL_TIMEOUT_MS)
        timer.unref?.()
        approvals.set(requestId, { resolve, timer })
        broadcast('approval', {
          requestId,
          conversationId: conversation.id,
          toolCall: params.toolCall ?? null,
          options,
        })
      })
      if (!answer) {
        const fallback = options.find((item) => item.kind === 'reject_once') ?? options[0]
        return { outcome: { outcome: 'selected', optionId: fallback?.optionId ?? '' } }
      }
      return { outcome: { outcome: 'selected', optionId: answer } }
    }

    // ---- 发送 / 暂停 / 插入引导 ------------------------------------------

    const startRun = async (conversation, text, attachments) => {
      const agent = agentOf(conversation)
      if (!agent) throw fail('E_NO_AGENT', '还没有配置代理，先新增一个 dsh 代理。')
      const pool = await ensurePool(agent, conversation.permission)
      const sessionId = await ensureSession(pool, agent, conversation)
      // 记住这一轮的选择，新对话（草稿）默认沿用。
      state.setAgentConfig(agent.id, pool.configs.get(sessionId) ?? agent.options ?? [], {
        model: conversation.model,
        effort: conversation.effort,
        permission: conversation.permission,
      })

      const now = Date.now()
      const userMessage = {
        id: newId('m'),
        role: 'user',
        text,
        thoughts: [],
        tools: [],
        usageAtEnd: null,
        status: 'done',
        createdAt: now,
      }
      const assistantMessage = {
        id: newId('m'),
        role: 'assistant',
        text: '',
        thoughts: [],
        tools: [],
        usageAtEnd: null,
        status: 'streaming',
        createdAt: now + 1,
      }
      state.appendMessage(conversation.id, userMessage)
      state.appendMessage(conversation.id, assistantMessage)
      const updated = state.findConversation(conversation.id)
      if (updated) broadcast('conversation', { conversation: updated })
      broadcast('message', { conversationId: conversation.id, message: userMessage })
      broadcast('message-start', { conversationId: conversation.id, message: assistantMessage })

      let resolveDone = () => {}
      const done = new Promise((resolve) => {
        resolveDone = resolve
      })
      const entry = {
        poolKey: pool.key,
        messageId: assistantMessage.id,
        usage: null,
        cancelled: false,
        lastKind: null,
        done,
        resolveDone,
      }
      running.set(conversation.id, entry)

      const content = [{ type: 'text', text }]
      for (const attachment of attachments ?? []) {
        if (!attachment?.path) continue
        content.push({
          type: 'resource_link',
          uri: fileUri(attachment.path),
          name: attachment.name || path.basename(attachment.path),
          mimeType: attachment.mimeType || 'text/plain',
        })
      }

      pool.client
        .request('session/prompt', { sessionId, prompt: content }, { timeoutMs: 0 })
        .then((result) => {
          const stop = result?.stopReason
          if (entry.cancelled || stop === 'cancelled') finishMessage(conversation.id, 'cancelled')
          else if (stop && stop !== 'end_turn') {
            finishMessage(conversation.id, 'error', `本轮以 ${stop} 结束`)
          } else finishMessage(conversation.id, 'done')
        })
        .catch((error) => {
          if (entry.cancelled) finishMessage(conversation.id, 'cancelled')
          else finishMessage(conversation.id, 'error', error.message)
        })
      return { conversationId: conversation.id, messageId: assistantMessage.id }
    }

    const cancelRun = async (conversationId) => {
      const entry = running.get(conversationId)
      if (!entry) return { cancelled: false }
      entry.cancelled = true
      const pool = pools.get(entry.poolKey)
      const conversation = state.findConversation(conversationId)
      if (pool?.client?.alive && conversation?.sessionId) {
        pool.client.notify('session/cancel', { sessionId: conversation.sessionId })
      }
      // prompt 自己会以 cancelled 收尾；留个兜底，别让 UI 一直转。
      const timeout = new Promise((resolve) => setTimeout(resolve, CANCEL_TIMEOUT_MS))
      await Promise.race([entry.done, timeout])
      if (running.get(conversationId)) finishMessage(conversationId, 'cancelled')
      return { cancelled: true }
    }

    // ---- 对外 handler -----------------------------------------------------

    /**
     * 切到完全访问前问一句。
     *
     * 完全访问是进程级环境变量（DSH_PERMISSION_MODE），等于把整台机器交出去，
     * 不该是一次下拉点击就完成的动作。「本次启动内默许」只记在这个模块里，
     * 重启就没了，也不落盘。
     */
    let fullAccessPermitted = false
    const ensureFullAccess = async (options = {}) => {
      if (fullAccessPermitted) return true
      const detail = typeof options.detail === 'string' ? options.detail : ''
      let answer = 0
      try {
        answer = await ctx.bus.request(
          'main',
          'dialog.confirm',
          {
            title: '切换到完全访问？',
            message: '这个 agent 将能读写这台机器上的任何文件。',
            ...(detail ? { detail } : {}),
            buttons: ['取消', '确认', '本次启动内默许'],
            cancelId: 0,
            defaultId: 0,
          },
          { timeoutMs: DIALOG_TIMEOUT_MS },
        )
      } catch {
        return false
      }
      if (answer === 1) return true
      if (answer === 2) {
        fullAccessPermitted = true
        return true
      }
      return false
    }

    ctx.bus.onRequest('agent.state.get', async () => {
      await ready
      return snapshot()
    })

    ctx.bus.onRequest('agent.active.get', async () => {
      await ready
      return activeSnapshot()
    })

    ctx.bus.onRequest('agent.conversations.activate', async (payload = {}) => {
      await ready
      const conversation = state.findConversation(payload.id)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      active.draft = null
      state.setActiveConversation(conversation.id)
      broadcastActive()
      await openConversationWindow()
      return { conversation, active: activeSnapshot() }
    })

    ctx.bus.onRequest('agent.draft.start', async (payload = {}) => {
      await ready
      let agent = state.selectedAgent()
      if (!agent) throw fail('E_NO_AGENT', '先新增一个 dsh 代理。')
      // 草稿要能直接显示默认模型和力度；没有缓存时先探一次。
      if (!agent.defaults?.model && (agent.options ?? []).length === 0) {
        try {
          await probeAgentConfig(agent)
          agent = state.findAgent(agent.id) ?? agent
        } catch (error) {
          log(`新对话探测模型列表失败：${error.message}`)
        }
      }
      const folderPath =
        (typeof payload.folderPath === 'string' ? payload.folderPath : null) ??
        state.data.lastFolderPath ??
        state.data.folders[0]?.path ??
        null
      active.draft = { ...draftDefaults(agent), folderPath }
      broadcastActive()
      await openConversationWindow()
      return activeSnapshot()
    })

    ctx.bus.onRequest('agent.draft.update', async (payload = {}) => {
      await ready
      if (!active.draft) throw fail('E_NO_DRAFT', '没有正在编辑的新对话')
      if (payload.folderPath !== undefined) {
        const folderPath = typeof payload.folderPath === 'string' ? payload.folderPath : null
        if (folderPath && !state.data.folders.some((folder) => folder.path === folderPath)) {
          throw fail('E_NO_FOLDER', '这个文件夹不在工作区里')
        }
        active.draft.folderPath = folderPath
      }
      if (payload.model !== undefined) active.draft.model = String(payload.model)
      if (payload.effort !== undefined) active.draft.effort = String(payload.effort)
      if (payload.permission !== undefined) {
        if (!PERMISSIONS.includes(payload.permission)) throw fail('E_INVALID', '权限值不合法')
        if (payload.permission === 'danger-full-access' && active.draft.permission !== payload.permission) {
          if (!(await ensureFullAccess())) throw fail('E_CANCELLED', '已取消切换到完全访问')
        }
        active.draft.permission = payload.permission
      }
      broadcastActive()
      return activeSnapshot()
    })

    ctx.bus.onRequest('agent.draft.discard', async () => {
      await ready
      active.draft = null
      broadcastActive()
      return activeSnapshot()
    })

    ctx.bus.onRequest('agent.draft.send', async (payload = {}) => {
      await ready
      const draft = active.draft
      if (!draft) throw fail('E_NO_DRAFT', '没有正在编辑的新对话')
      const text = String(payload.text ?? '').trim()
      if (!text) throw fail('E_EMPTY', '消息不能为空')
      if (!draft.folderPath) throw fail('E_NO_FOLDER', '先选一个工作区文件夹')
      const agent = state.findAgent(draft.agentId) ?? state.selectedAgent()
      if (!agent) throw fail('E_NO_AGENT', '先新增一个 dsh 代理。')
      const conversation = state.createConversation({
        folderPath: draft.folderPath,
        agentId: agent.id,
        permission: draft.permission,
        model: draft.model,
        effort: draft.effort,
      })
      state.setActiveConversation(conversation.id)
      active.draft = null
      emitConversation(conversation)
      broadcastActive()
      await startRun(conversation, text, payload.attachments)
      return { conversation, active: activeSnapshot() }
    })

    ctx.bus.onRequest('agent.detect', async () => {
      await ready
      return detectionOf(state.selectedAgent())
    })

    // ---- 斜杠菜单：技能与文件 --------------------------------------------

    const dshHome = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

    const readSkill = async (dir, source) => {
      const file = path.join(dir, 'SKILL.md')
      let text = ''
      try {
        text = await fs.readFile(file, 'utf8')
      } catch {
        return null
      }
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.slice(0, 8000))
      const field = (key) => {
        if (!front) return ''
        const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(front[1])
        return match ? match[1].replace(/^["']|["']$/g, '').trim() : ''
      }
      const fallback = path.basename(dir).replace(/\.skill$/i, '')
      const name = field('name') || fallback
      return {
        id: file,
        name,
        description: field('description'),
        path: file,
        dir,
        source,
      }
    }

    const scanSkillRoot = async (root, source) => {
      let entries = []
      try {
        entries = await fs.readdir(root, { withFileTypes: true })
      } catch {
        return []
      }
      const found = []
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const skill = await readSkill(path.join(root, entry.name), source)
        if (skill) found.push(skill)
      }
      return found
    }

    const scanSkillPackages = async (nodeModules, source) => {
      let entries = []
      try {
        entries = await fs.readdir(nodeModules, { withFileTypes: true })
      } catch {
        return []
      }
      const found = []
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        if (entry.name.startsWith('@')) {
          const scope = await fs.readdir(path.join(nodeModules, entry.name), { withFileTypes: true }).catch(() => [])
          for (const pkg of scope) {
            if (!pkg.isDirectory()) continue
            found.push(...(await scanSkillRoot(path.join(nodeModules, entry.name, pkg.name, 'skills'), source)))
          }
          continue
        }
        found.push(...(await scanSkillRoot(path.join(nodeModules, entry.name, 'skills'), source)))
      }
      return found
    }

    const collectSkills = async () => {
      const skills = []
      const seen = new Set()
      const add = (items) => {
        for (const skill of items) {
          if (seen.has(skill.path)) continue
          seen.add(skill.path)
          skills.push(skill)
        }
      }
      add(await scanSkillRoot(path.join(dshHome(), 'skills'), 'dsh'))
      add(await scanSkillRoot(path.join(dshHome(), 'profiles', 'acp', 'skills'), 'profile'))
      add(await scanSkillPackages(path.join(dshHome(), 'profiles', 'acp', 'node_modules'), 'profile'))
      add(await scanSkillRoot(path.join(userDataDir(ctx), 'skills'), 'workspace'))
      return skills.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    }

    ctx.bus.onRequest('agent.skills.list', async () => {
      await ready
      return { skills: await collectSkills() }
    })

    ctx.bus.onRequest('agent.files.list', async (payload = {}) => {
      await ready
      const folderPath = typeof payload.folderPath === 'string' ? payload.folderPath : ''
      if (!folderPath) return { files: [] }
      let entries = []
      try {
        entries = await fs.readdir(folderPath, { withFileTypes: true })
      } catch (error) {
        throw fail('E_FS', `读不到文件夹：${error.message}`)
      }
      const files = entries
        .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
        .slice(0, 400)
        .map((entry) => ({ name: entry.name, path: path.join(folderPath, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
        .slice(0, 80)
      return { files }
    })

    ctx.bus.onRequest('agent.agents.create', async (payload = {}) => {
      await ready
      if (payload && payload.permission === 'danger-full-access') {
        if (!(await ensureFullAccess())) throw fail('E_CANCELLED', '已取消切换到完全访问')
      }
      const agent = state.createAgent(payload)
      broadcast('agents', { agents: state.data.agents, selectedAgentId: state.data.selectedAgentId })
      return { agent, state: snapshot() }
    })

    ctx.bus.onRequest('agent.agents.update', async (payload = {}) => {
      await ready
      if (payload && payload.permission === 'danger-full-access') {
        const current = state.data.agents.find((item) => item.id === payload.id)
        if (current?.permission !== 'danger-full-access') {
          if (!(await ensureFullAccess())) throw fail('E_CANCELLED', '已取消切换到完全访问')
        }
      }
      const agent = state.updateAgent(payload.id, payload)
      if (!agent) throw fail('E_NOT_FOUND', '代理不存在')
      // 改配置后旧进程不能再用，重新连接时才会按新命令拉起。
      await closePool(`${agent.id}|read-only`, '代理配置已更新')
      await closePool(`${agent.id}|workspace-write`, '代理配置已更新')
      await closePool(`${agent.id}|danger-full-access`, '代理配置已更新')
      broadcast('agents', { agents: state.data.agents, selectedAgentId: state.data.selectedAgentId })
      return { agent, state: snapshot() }
    })

    ctx.bus.onRequest('agent.agents.delete', async (payload = {}) => {
      await ready
      const removed = state.deleteAgent(payload.id)
      if (!removed) throw fail('E_NOT_FOUND', '代理不存在')
      await closePool(`${payload.id}|read-only`, '代理已删除')
      await closePool(`${payload.id}|workspace-write`, '代理已删除')
      await closePool(`${payload.id}|danger-full-access`, '代理已删除')
      broadcast('agents', { agents: state.data.agents, selectedAgentId: state.data.selectedAgentId })
      return snapshot()
    })

    ctx.bus.onRequest('agent.agents.select', async (payload = {}) => {
      await ready
      const id = state.selectAgent(payload.id)
      if (!id) throw fail('E_NOT_FOUND', '代理不存在')
      const agent = state.selectedAgent()
      if (active.draft && agent) {
        active.draft = { ...draftDefaults(agent), folderPath: active.draft.folderPath }
        await openConversationWindow()
        broadcastActive()
      }
      broadcast('agents', { agents: state.data.agents, selectedAgentId: id })
      return snapshot()
    })

    ctx.bus.onRequest('agent.folders.add', async (payload = {}) => {
      await ready
      // 拖进来的文件夹直接给路径；从「＋」进来的才弹选择器。
      const provided = Array.isArray(payload.paths)
        ? payload.paths.filter((item) => typeof item === 'string' && item)
        : []
      const selected =
        provided.length > 0
          ? provided
          : await ctx.bus.request('main', 'dialog.openFolder', {}, { timeoutMs: DIALOG_TIMEOUT_MS })
      const picks = Array.isArray(selected) ? selected.filter((item) => typeof item === 'string') : []
      const paths = picks
      if (paths.length === 0) return { added: 0, paths: [], state: snapshot() }
      const folders = paths.map((item) => state.addFolder(item))
      broadcast('folders', { folders: state.data.folders, lastFolderPath: state.data.lastFolderPath })
      return { added: paths.length, paths: folders.map((folder) => folder.path), state: snapshot() }
    })

    ctx.bus.onRequest('agent.folders.remove', async (payload = {}) => {
      await ready
      const target = typeof payload.path === 'string' ? payload.path : ''
      if (!target) throw fail('E_INVALID', '缺少文件夹路径')
      const doomed = state.data.conversations.filter((item) => item.folderPath === target)
      for (const conversation of doomed) {
        if (running.has(conversation.id)) await cancelRun(conversation.id).catch(() => {})
        const pool = pools.get(`${conversation.agentId}|${conversation.permission}`)
        if (conversation.sessionId && pool?.client?.alive) {
          await pool.client
            .request('session/close', { sessionId: conversation.sessionId }, { timeoutMs: 10_000 })
            .catch(() => {})
        }
      }
      const result = state.deleteFolder(target)
      if (!result) throw fail('E_NOT_FOUND', '工作区文件夹不存在')
      if (active.draft?.folderPath === target) active.draft.folderPath = null
      for (const conversationId of result.removed) {
        broadcast('conversation-removed', { conversationId })
      }
      broadcast('folders', { folders: state.data.folders, lastFolderPath: state.data.lastFolderPath })
      broadcastActive()
      return { removed: result.removed, state: snapshot() }
    })

    ctx.bus.onRequest('agent.agent.config', async (payload) => {
      await ready
      payload = payload ?? {}
      const agent = state.findAgent(payload.id) ?? state.selectedAgent()
      if (!agent) return { agentId: null, options: [], defaults: {} }
      let options = Array.isArray(agent.options) ? agent.options : []
      let defaults = agent.defaults
      if (options.length === 0) {
        try {
          const probed = await probeAgentConfig(agent)
          options = probed.options
          defaults = probed.defaults
        } catch (error) {
          log(`探测模型列表失败：${error.message}`)
        }
      }
      return { agentId: agent.id, options, defaults }
    })

    ctx.bus.onRequest('agent.conversations.create', async (payload = {}) => {
      await ready
      const folderPath = payload.folderPath || state.data.lastFolderPath
      if (!folderPath) throw fail('E_NO_FOLDER', '先添加一个工作区文件夹')
      const agent = agentOf({ agentId: payload.agentId ?? state.data.selectedAgentId })
      if (!agent) throw fail('E_NO_AGENT', '先配置一个代理')
      const conversation = state.createConversation({
        folderPath,
        agentId: agent.id,
        permission: payload.permission ?? agent.defaults?.permission ?? agent.permission,
        model: payload.model ?? agent.defaults?.model ?? agent.model ?? '',
        effort: payload.effort ?? agent.defaults?.effort ?? agent.effort ?? '',
      })
      emitConversation(conversation)
      return { conversation, state: snapshot() }
    })

    ctx.bus.onRequest('agent.conversations.open', async (payload = {}) => {
      await ready
      const conversation = state.findConversation(payload.id)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      return { conversation }
    })

    ctx.bus.onRequest('agent.conversations.rename', async (payload = {}) => {
      await ready
      const conversation = state.renameConversation(payload.id, payload.title)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      emitConversation(conversation)
      return conversation
    })

    ctx.bus.onRequest('agent.conversations.pin', async (payload = {}) => {
      await ready
      const conversation = state.setPinned(payload.id, payload.pinned)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      emitConversation(conversation)
      return conversation
    })

    ctx.bus.onRequest('agent.conversations.delete', async (payload = {}) => {
      await ready
      const conversation = state.findConversation(payload.id)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      if (running.has(conversation.id)) await cancelRun(conversation.id)
      const pool = pools.get(`${conversation.agentId}|${conversation.permission}`)
      if (conversation.sessionId && pool?.client?.alive) {
        await pool.client
          .request('session/close', { sessionId: conversation.sessionId }, { timeoutMs: 10_000 })
          .catch((error) => log(`关闭会话失败：${error.message}`))
      }
      const wasActive = state.data.activeConversationId === conversation.id
      state.deleteConversation(conversation.id)
      broadcast('conversation-removed', { conversationId: conversation.id })
      if (wasActive) broadcastActive()
      return { removed: true }
    })

    ctx.bus.onRequest('agent.conversations.setConfig', async (payload = {}) => {
      await ready
      const conversation = state.findConversation(payload.id)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      if (payload.model !== undefined) conversation.model = payload.model
      if (payload.effort !== undefined) conversation.effort = payload.effort
      state.setConversationConfig(conversation.id, {
        model: conversation.model,
        effort: conversation.effort,
      })
      const pool = pools.get(`${conversation.agentId}|${conversation.permission}`)
      if (pool?.client?.alive && conversation.sessionId && pool.sessions.has(conversation.sessionId)) {
        await applyConfig(pool, conversation).catch((error) => log(`应用模型失败：${error.message}`))
      }
      emitConversation(conversation)
      return conversation
    })

    ctx.bus.onRequest('agent.conversations.setPermission', async (payload = {}) => {
      await ready
      const conversation = state.findConversation(payload.id)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      if (!PERMISSIONS.includes(payload.permission)) throw fail('E_INVALID', '权限值不合法')
      const previous = conversation.permission
      if (previous === payload.permission) return conversation
      if (payload.permission === 'danger-full-access') {
        const hasMessages = Array.isArray(conversation.messages) && conversation.messages.length > 0
        const allowed = await ensureFullAccess({
          detail: hasMessages ? '该对话会换一个新会话。' : '',
        })
        // 取消就不动：UI 的下拉会 refresh 回原来的值，不用兜底改状态。
        if (!allowed) return conversation
      }
      if (running.has(conversation.id)) await cancelRun(conversation.id).catch(() => {})
      // 旧会话是按旧权限建的：resume 会沿用旧权限，所以换权限只能换一个新会话。
      if (conversation.sessionId) {
        const owner = agentOf(conversation)
        const pool = pools.get(`${owner?.id ?? conversation.agentId}|${previous}`)
        if (pool?.client?.alive) {
          await pool.client
            .request('session/close', { sessionId: conversation.sessionId }, { timeoutMs: 10_000 })
            .catch(() => {})
        }
        pool?.sessions.delete(conversation.sessionId)
        pool?.configs.delete(conversation.sessionId)
        state.setSessionId(conversation.id, null)
        conversation.sessionId = null
      }
      const updated = state.setConversationPermission(conversation.id, payload.permission)
      if (!updated) throw fail('E_INVALID', '权限值不合法')
      if (updated.messages.length > 0) {
        const notice = {
          id: newId('m'),
          role: 'system',
          text: `权限已切换为「${PERMISSION_LABEL[payload.permission] ?? payload.permission}」。下一条消息会用新会话发送，模型不再保留之前的上下文。`,
          thoughts: [],
          tools: [],
          usageAtEnd: null,
          status: 'done',
          createdAt: Date.now(),
        }
        state.appendMessage(updated.id, notice)
        broadcast('message', { conversationId: updated.id, message: notice })
      }
      emitConversation(updated)
      return updated
    })

    ctx.bus.onRequest('agent.conversations.config', async (payload = {}) => {
      await ready
      const conversation = state.findConversation(payload.id)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      const agent = agentOf(conversation)
      if (!agent) throw fail('E_NO_AGENT', '还没有配置代理')
      const pool = await ensurePool(agent, conversation.permission)
      const sessionId = await ensureSession(pool, agent, conversation)
      const options = pool.configs.get(sessionId)
      return {
        conversationId: conversation.id,
        configOptions: options ?? [
          {
            id: 'model',
            name: '模型',
            currentValue: conversation.model,
            options: [],
          },
        ],
        modelLabel: modelLabel(conversation.model),
      }
    })

    ctx.bus.onRequest('agent.messages.send', async (payload = {}) => {
      await ready
      const conversation = state.findConversation(payload.conversationId)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      if (running.has(conversation.id)) throw fail('E_BUSY', '这一轮还没结束，先暂停或等它回完。')
      const text = String(payload.text ?? '').trim()
      if (!text) throw fail('E_EMPTY', '消息不能为空')
      return startRun(conversation, text, payload.attachments)
    })

    ctx.bus.onRequest('agent.messages.steer', async (payload = {}) => {
      await ready
      const conversation = state.findConversation(payload.conversationId)
      if (!conversation) throw fail('E_NOT_FOUND', '对话不存在')
      const text = String(payload.text ?? '').trim()
      if (!text) throw fail('E_EMPTY', '消息不能为空')
      if (running.has(conversation.id)) await cancelRun(conversation.id)
      return startRun(conversation, text, payload.attachments)
    })

    ctx.bus.onRequest('agent.messages.cancel', async (payload = {}) => {
      await ready
      return cancelRun(payload.conversationId)
    })

    ctx.bus.onRequest('agent.messages.approval', async (payload = {}) => {
      const entry = approvals.get(payload.requestId)
      if (!entry) return { ok: false }
      approvals.delete(payload.requestId)
      clearTimeout(entry.timer)
      entry.resolve(payload.optionId)
      return { ok: true }
    })

    ctx.bus.onRequest('agent.clipboard.write', async (payload = {}) => {
      try {
        const { clipboard } = require('electron')
        clipboard.writeText(String(payload.text ?? ''))
        return { ok: true }
      } catch (error) {
        throw fail('E_CLIPBOARD', `写入剪贴板失败：${error.message}`)
      }
    })

    ctx.bus.onRequest('agent.conversations.reconnect', async () => {
      await ready
      const keys = [...pools.keys()]
      await Promise.all(keys.map((key) => closePool(key, '重新连接')))
      return { ok: true, state: snapshot() }
    })

    ctx.bus.onRequest('command.execute', async (payload = {}) => {
      if (payload.commandId === 'agent.open') {
        const workspaceId = await ctx.windows.open('agent-workspace')
        const conversationId = await ctx.windows.open('agent-conversation')
        return { ok: true, workspaceId, conversationId }
      }
      return { ok: false }
    })
  },
}
