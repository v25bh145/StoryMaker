'use strict'

/**
 * 代理配置与对话记录的持久化。文件放在 StoryMaker 的 userData 里、和 workspace.json 同级
 * （`agent-state.json`），不塞进项目文件夹。
 *
 * 形状见 docs/specs/agent-window.md：唯一写入口是 mutate()，400ms 防抖后原子落盘。
 */

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')

const VERSION = 1
const SAVE_DEBOUNCE_MS = 400
const TITLE_LIMIT = 60

const PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']

function newId(prefix) {
  return `${prefix}-${crypto.randomUUID().slice(0, 12)}`
}

function emptyState() {
  return {
    version: VERSION,
    selectedAgentId: null,
    activeConversationId: null,
    lastFolderPath: null,
    folders: [],
    agents: [],
    conversations: [],
  }
}

function oneLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function deriveTitle(text) {
  const line = oneLine(text)
  if (!line) return '新对话'
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line
}

function normalizeOption(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name ? raw.name : raw.id,
    description: typeof raw.description === 'string' ? raw.description : '',
    currentValue: typeof raw.currentValue === 'string' ? raw.currentValue : '',
    options: (Array.isArray(raw.options) ? raw.options : [])
      .filter((item) => item && typeof item.value === 'string')
      .map((item) => ({
        value: item.value,
        name: typeof item.name === 'string' && item.name ? item.name : item.value,
        description: typeof item.description === 'string' ? item.description : '',
      })),
  }
}

function normalizeDefaults(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  return {
    model: typeof value.model === 'string' ? value.model : '',
    effort: typeof value.effort === 'string' ? value.effort : '',
    permission: PERMISSIONS.includes(value.permission) ? value.permission : 'workspace-write',
  }
}

function normalizeAgent(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) return null
  const name = oneLine(raw.name) || '未命名代理'
  return {
    id,
    name,
    command: typeof raw.command === 'string' ? raw.command : '',
    permission: PERMISSIONS.includes(raw.permission) ? raw.permission : 'workspace-write',
    model: typeof raw.model === 'string' ? raw.model : '',
    effort: typeof raw.effort === 'string' ? raw.effort : '',
    options: (Array.isArray(raw.options) ? raw.options : []).map(normalizeOption).filter(Boolean),
    defaults: normalizeDefaults(raw.defaults),
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  }
}

function normalizeMessage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const role = raw.role === 'user' || raw.role === 'system' ? raw.role : 'assistant'
  return {
    id: typeof raw.id === 'string' ? raw.id : newId('m'),
    role,
    text: typeof raw.text === 'string' ? raw.text : '',
    thoughts: Array.isArray(raw.thoughts) ? raw.thoughts : [],
    tools: Array.isArray(raw.tools) ? raw.tools : [],
    usageAtEnd: raw.usageAtEnd ?? null,
    status: ['streaming', 'done', 'cancelled', 'error'].includes(raw.status) ? raw.status : 'done',
    error: typeof raw.error === 'string' ? raw.error : undefined,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    finishedAt: Number.isFinite(raw.finishedAt) ? raw.finishedAt : undefined,
  }
}

function normalizeConversation(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) return null
  const messages = (Array.isArray(raw.messages) ? raw.messages : [])
    .map(normalizeMessage)
    .filter(Boolean)
  const folderPath = typeof raw.folderPath === 'string' ? raw.folderPath : ''
  return {
    id,
    agentId: typeof raw.agentId === 'string' ? raw.agentId : '',
    folderPath,
    title: oneLine(raw.title) || '新对话',
    customTitle: typeof raw.customTitle === 'string' && raw.customTitle.trim() ? oneLine(raw.customTitle) : null,
    permission: PERMISSIONS.includes(raw.permission) ? raw.permission : 'workspace-write',
    model: typeof raw.model === 'string' ? raw.model : '',
    effort: typeof raw.effort === 'string' ? raw.effort : '',
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : null,
    pinned: raw.pinned === true,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    usage: raw.usage && typeof raw.usage === 'object' ? raw.usage : null,
    messages,
  }
}

function normalizeState(raw) {
  const base = emptyState()
  if (!raw || typeof raw !== 'object') return base
  const agents = (Array.isArray(raw.agents) ? raw.agents : []).map(normalizeAgent).filter(Boolean)
  const conversations = (Array.isArray(raw.conversations) ? raw.conversations : [])
    .map(normalizeConversation)
    .filter(Boolean)
  const folders = []
  for (const item of Array.isArray(raw.folders) ? raw.folders : []) {
    if (!item || typeof item.path !== 'string' || !item.path) continue
    if (folders.some((folder) => folder.path === item.path)) continue
    folders.push({
      path: item.path,
      name: typeof item.name === 'string' && item.name ? item.name : path.basename(item.path) || item.path,
      addedAt: Number.isFinite(item.addedAt) ? item.addedAt : Date.now(),
    })
  }
  const selected = agents.some((agent) => agent.id === raw.selectedAgentId)
    ? raw.selectedAgentId
    : agents[0]?.id ?? null
  const activeConversation = conversations.some((item) => item.id === raw.activeConversationId)
    ? raw.activeConversationId
    : null
  return {
    version: VERSION,
    selectedAgentId: selected,
    activeConversationId: activeConversation,
    lastFolderPath: typeof raw.lastFolderPath === 'string' ? raw.lastFolderPath : folders[0]?.path ?? null,
    folders,
    agents,
    conversations,
  }
}

class AgentState {
  constructor(options) {
    this.filePath = options.filePath
    this.log = options.log ?? (() => {})
    this.data = emptyState()
    this.timer = null
    this.writeChain = Promise.resolve()
  }

  async load() {
    let text
    try {
      text = await fsp.readFile(this.filePath, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') this.log(`读取 agent-state 失败: ${error.message}`)
      this.data = emptyState()
      return this.data
    }
    try {
      this.data = normalizeState(JSON.parse(text))
    } catch (error) {
      this.log(`agent-state 损坏，已备份: ${error.message}`)
      const backup = `${this.filePath}.${Date.now()}.bak`
      try {
        await fsp.rename(this.filePath, backup)
      } catch {
        // 备份失败也继续，别让坏文件挡住窗口。
      }
      this.data = emptyState()
    }
    return this.data
  }

  /** 所有写操作的入口：改完内存，排一次防抖落盘。 */
  mutate(fn) {
    const result = fn(this.data)
    this.scheduleSave()
    return result
  }

  scheduleSave() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, SAVE_DEBOUNCE_MS)
    this.timer.unref?.()
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.writeChain = this.writeChain.then(() => this.#write()).catch((error) => {
      this.log(`写入 agent-state 失败: ${error.message}`)
    })
    return this.writeChain
  }

  async #write() {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(this.data), 'utf8')
    await fsp.rename(tmp, this.filePath)
  }

  findConversation(id) {
    return this.data.conversations.find((item) => item.id === id) ?? null
  }

  findAgent(id) {
    return this.data.agents.find((item) => item.id === id) ?? null
  }

  selectedAgent() {
    return this.findAgent(this.data.selectedAgentId)
  }

  addFolder(folderPath) {
    const resolved = path.resolve(folderPath)
    return this.mutate((data) => {
      let folder = data.folders.find((item) => item.path === resolved)
      if (!folder) {
        folder = { path: resolved, name: path.basename(resolved) || resolved, addedAt: Date.now() }
        data.folders.push(folder)
      }
      data.lastFolderPath = resolved
      return folder
    })
  }

  createAgent(input) {
    return this.mutate((data) => {
      const now = Date.now()
      const agent = {
        id: newId('a'),
        name: oneLine(input.name) || `dsh ${data.agents.length + 1}`,
        command: oneLine(input.command),
        permission: PERMISSIONS.includes(input.permission) ? input.permission : 'workspace-write',
        model: typeof input.model === 'string' ? input.model : '',
        effort: typeof input.effort === 'string' ? input.effort : '',
        options: [],
        defaults: {
          model: typeof input.model === 'string' ? input.model : '',
          effort: typeof input.effort === 'string' ? input.effort : '',
          permission: PERMISSIONS.includes(input.permission) ? input.permission : 'workspace-write',
        },
        createdAt: now,
        updatedAt: now,
      }
      data.agents.push(agent)
      data.selectedAgentId = agent.id
      return agent
    })
  }

  updateAgent(id, patch) {
    return this.mutate((data) => {
      const agent = data.agents.find((item) => item.id === id)
      if (!agent) return null
      if (patch.name !== undefined) agent.name = oneLine(patch.name) || agent.name
      if (patch.command !== undefined) agent.command = oneLine(patch.command)
      if (patch.permission !== undefined && PERMISSIONS.includes(patch.permission)) {
        agent.permission = patch.permission
        agent.defaults.permission = patch.permission
      }
      if (patch.model !== undefined) agent.model = typeof patch.model === 'string' ? patch.model : ''
      if (patch.effort !== undefined) agent.effort = typeof patch.effort === 'string' ? patch.effort : ''
      agent.options = []
      agent.updatedAt = Date.now()
      return agent
    })
  }

  deleteAgent(id) {
    return this.mutate((data) => {
      const index = data.agents.findIndex((item) => item.id === id)
      if (index < 0) return false
      const [removed] = data.agents.splice(index, 1)
      for (const conversation of data.conversations) {
        if (conversation.agentId === removed.id) conversation.agentId = ''
      }
      if (data.selectedAgentId === removed.id) data.selectedAgentId = data.agents[0]?.id ?? null
      return true
    })
  }

  setActiveConversation(id) {
    return this.mutate((data) => {
      data.activeConversationId =
        typeof id === 'string' && data.conversations.some((item) => item.id === id) ? id : null
      return data.activeConversationId
    })
  }

  selectAgent(id) {
    return this.mutate((data) => {
      if (!data.agents.some((item) => item.id === id)) return null
      data.selectedAgentId = id
      return id
    })
  }

  createConversation(input) {
    return this.mutate((data) => {
      const now = Date.now()
      const conversation = {
        id: newId('c'),
        agentId: input.agentId ?? data.selectedAgentId ?? '',
        folderPath: path.resolve(input.folderPath),
        title: '新对话',
        customTitle: null,
        permission: PERMISSIONS.includes(input.permission) ? input.permission : 'workspace-write',
        model: typeof input.model === 'string' ? input.model : '',
        effort: typeof input.effort === 'string' ? input.effort : '',
        sessionId: null,
        pinned: false,
        createdAt: now,
        updatedAt: now,
        usage: null,
        messages: [],
      }
      data.conversations.push(conversation)
      data.lastFolderPath = conversation.folderPath
      return conversation
    })
  }

  renameConversation(id, title) {
    return this.mutate((data) => {
      const conversation = data.conversations.find((item) => item.id === id)
      if (!conversation) return null
      const next = oneLine(title)
      conversation.customTitle = next || null
      conversation.title = next || deriveTitle(conversation.messages.find((m) => m.role === 'user')?.text)
      conversation.updatedAt = Date.now()
      return conversation
    })
  }

  setPinned(id, pinned) {
    return this.mutate((data) => {
      const conversation = data.conversations.find((item) => item.id === id)
      if (!conversation) return null
      conversation.pinned = pinned === true
      return conversation
    })
  }

  deleteConversation(id) {
    return this.mutate((data) => {
      const index = data.conversations.findIndex((item) => item.id === id)
      if (index < 0) return false
      data.conversations.splice(index, 1)
      if (data.activeConversationId === id) data.activeConversationId = null
      return true
    })
  }

  touchConversation(id) {
    return this.mutate((data) => {
      const conversation = data.conversations.find((item) => item.id === id)
      if (!conversation) return null
      conversation.updatedAt = Date.now()
      if (!conversation.customTitle) {
        const firstUser = conversation.messages.find((message) => message.role === 'user')
        if (firstUser) conversation.title = deriveTitle(firstUser.text)
      }
      return conversation
    })
  }

  setConversationConfig(id, patch) {
    return this.mutate((data) => {
      const conversation = data.conversations.find((item) => item.id === id)
      if (!conversation) return null
      if (patch.model !== undefined) conversation.model = typeof patch.model === 'string' ? patch.model : ''
      if (patch.effort !== undefined) conversation.effort = typeof patch.effort === 'string' ? patch.effort : ''
      conversation.updatedAt = Date.now()
      return conversation
    })
  }

  setConversationPermission(id, permission) {
    return this.mutate((data) => {
      const conversation = data.conversations.find((item) => item.id === id)
      if (!conversation) return null
      if (!PERMISSIONS.includes(permission)) return null
      conversation.permission = permission
      return conversation
    })
  }

  /** 缓存 dsh 报告的模型/力度选项，以及给新对话用的默认选择。 */
  setAgentConfig(id, options, defaults) {
    return this.mutate((data) => {
      const agent = data.agents.find((item) => item.id === id)
      if (!agent) return null
      const normalized = (Array.isArray(options) ? options : []).map(normalizeOption).filter(Boolean)
      if (normalized.length > 0) agent.options = normalized
      if (defaults && typeof defaults === 'object') {
        agent.defaults = {
          ...agent.defaults,
          ...normalizeDefaults({ ...agent.defaults, ...defaults }),
        }
      }
      return agent
    })
  }

  /** 删工作区文件夹：连同里面的对话记录一起删掉，返回被删的对话 id。 */
  deleteFolder(folderPath) {
    return this.mutate((data) => {
      const index = data.folders.findIndex((folder) => folder.path === folderPath)
      if (index < 0) return null
      data.folders.splice(index, 1)
      const removed = data.conversations.filter((item) => item.folderPath === folderPath).map((item) => item.id)
      if (data.activeConversationId && removed.includes(data.activeConversationId)) data.activeConversationId = null
      data.conversations = data.conversations.filter((item) => item.folderPath !== folderPath)
      if (data.lastFolderPath === folderPath) data.lastFolderPath = data.folders[0]?.path ?? null
      return { removed, lastFolderPath: data.lastFolderPath }
    })
  }

  setSessionId(id, sessionId) {
    return this.mutate((data) => {
      const conversation = data.conversations.find((item) => item.id === id)
      if (!conversation) return null
      conversation.sessionId = sessionId || null
      return conversation
    })
  }

  setUsage(id, usage) {
    return this.mutate((data) => {
      const conversation = data.conversations.find((item) => item.id === id)
      if (!conversation) return null
      conversation.usage = usage && typeof usage === 'object' ? usage : null
      return conversation
    })
  }

  appendMessage(id, message) {
    return this.mutate((data) => {
      const conversation = data.conversations.find((item) => item.id === id)
      if (!conversation) return null
      conversation.messages.push(message)
      conversation.updatedAt = Date.now()
      if (!conversation.customTitle) {
        const firstUser = conversation.messages.find((item) => item.role === 'user')
        if (firstUser) conversation.title = deriveTitle(firstUser.text)
      }
      return message
    })
  }

  updateMessage(conversationId, messageId, patch) {
    return this.mutate((data) => {
      const conversation = data.conversations.find((item) => item.id === conversationId)
      if (!conversation) return null
      const message = conversation.messages.find((item) => item.id === messageId)
      if (!message) return null
      Object.assign(message, patch)
      conversation.updatedAt = Date.now()
      return message
    })
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.data))
  }
}

module.exports = {
  AgentState,
  normalizeState,
  deriveTitle,
  emptyState,
  newId,
  PERMISSIONS,
  VERSION,
}
