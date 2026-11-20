import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { AgentState } = require('../lib/agent-state.js') as {
  AgentState: new (options: { filePath: string }) => any
}

function makeState(): { state: any; dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-state-'))
  const filePath = path.join(dir, 'agent-state.json')
  return { state: new AgentState({ filePath }), dir, filePath }
}

function message(text: string, role: 'user' | 'assistant' = 'user') {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    role,
    text,
    thoughts: [],
    tools: [],
    usageAtEnd: null,
    status: 'done',
    createdAt: Date.now(),
  }
}

describe('AgentState', () => {
  it('首次加载给空状态，文件夹与代理可以增选', async () => {
    const { state } = makeState()
    await state.load()
    expect(state.snapshot().agents).toEqual([])

    state.addFolder('/tmp/project-a')
    const agent = state.createAgent({ name: '本地 dsh', permission: 'workspace-write' })
    state.selectAgent(agent.id)

    const snapshot = state.snapshot()
    expect(snapshot.folders.map((item: { path: string }) => item.path)).toEqual(['/tmp/project-a'])
    expect(snapshot.selectedAgentId).toBe(agent.id)
    expect(snapshot.agents[0].name).toBe('本地 dsh')
  })

  it('新对话用首条用户消息生成标题，自定义标题优先', async () => {
    const { state } = makeState()
    await state.load()
    const agent = state.createAgent({ name: 'dsh' })
    const conversation = state.createConversation({ agentId: agent.id, folderPath: '/tmp/project-a' })
    expect(conversation.title).toBe('新对话')

    state.appendMessage(conversation.id, message('修复登录页的样式问题，顺便把测试跑一遍'))
    expect(state.findConversation(conversation.id)?.title).toContain('修复登录页')

    state.renameConversation(conversation.id, '登录页收尾')
    expect(state.findConversation(conversation.id)?.customTitle).toBe('登录页收尾')
    state.appendMessage(conversation.id, message('再补一句'))
    expect(state.findConversation(conversation.id)?.title).toBe('登录页收尾')
  })

  it('置顶、配置与会话 id 都会落进快照', async () => {
    const { state } = makeState()
    await state.load()
    const agent = state.createAgent({ name: 'dsh' })
    const conversation = state.createConversation({ agentId: agent.id, folderPath: '/tmp/project-b' })

    state.setPinned(conversation.id, true)
    state.setConversationConfig(conversation.id, { model: '["deepseek-official","deepseek-v4-pro"]', effort: 'high' })
    state.setSessionId(conversation.id, 'session-abc')

    const stored = state.findConversation(conversation.id)
    expect(stored.pinned).toBe(true)
    expect(stored.model).toContain('deepseek-v4-pro')
    expect(stored.effort).toBe('high')
    expect(stored.sessionId).toBe('session-abc')
  })

  it('有消息之后权限仍可改（换会话由主进程负责）', async () => {
    const { state } = makeState()
    await state.load()
    const agent = state.createAgent({ name: 'dsh' })
    const conversation = state.createConversation({ agentId: agent.id, folderPath: '/tmp/project-c' })

    expect(state.setConversationPermission(conversation.id, 'read-only').permission).toBe('read-only')
    state.appendMessage(conversation.id, message('开始'))
    expect(state.setConversationPermission(conversation.id, 'danger-full-access').permission).toBe(
      'danger-full-access',
    )
    expect(state.findConversation(conversation.id)?.permission).toBe('danger-full-access')
  })

  it('活动对话会被记住，删掉对话或整个文件夹时清空', async () => {
    const { state } = makeState()
    await state.load()
    const agent = state.createAgent({ name: 'dsh' })
    state.addFolder('/tmp/project-e')
    const conversation = state.createConversation({ agentId: agent.id, folderPath: '/tmp/project-e' })
    state.setActiveConversation(conversation.id)
    expect(state.data.activeConversationId).toBe(conversation.id)

    expect(state.deleteFolder('/tmp/project-e')?.removed).toContain(conversation.id)
    expect(state.data.activeConversationId).toBeNull()
  })

  it('防抖落盘后能读回来，损坏文件会备份', async () => {
    const { state, filePath } = makeState()
    await state.load()
    const agent = state.createAgent({ name: 'dsh' })
    const conversation = state.createConversation({ agentId: agent.id, folderPath: '/tmp/project-d' })
    state.setPinned(conversation.id, true)
    await state.flush()

    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    expect(onDisk.version).toBe(1)
    expect(onDisk.conversations[0].pinned).toBe(true)

    const reloaded = new AgentState({ filePath })
    await reloaded.load()
    expect(reloaded.snapshot().conversations).toHaveLength(1)

    fs.writeFileSync(filePath, '{ 坏掉的 json', 'utf8')
    const broken = new AgentState({ filePath })
    await broken.load()
    expect(broken.snapshot().conversations).toEqual([])
    expect(fs.readdirSync(path.dirname(filePath)).some((name) => name.endsWith('.bak'))).toBe(true)
  })

  it('updateMessage 只改指定消息', async () => {
    const { state } = makeState()
    await state.load()
    const agent = state.createAgent({ name: 'dsh' })
    const conversation = state.createConversation({ agentId: agent.id, folderPath: '/tmp/project-e' })
    const first = message('你好', 'user')
    const second = message('', 'assistant')
    state.appendMessage(conversation.id, first)
    state.appendMessage(conversation.id, second)

    state.updateMessage(conversation.id, second.id, { text: '你好，有什么可以帮你？', status: 'done' })
    const messages = state.findConversation(conversation.id)?.messages ?? []
    expect(messages[0].text).toBe('你好')
    expect(messages[1].text).toContain('有什么可以帮你')
  })
})
