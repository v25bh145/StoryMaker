#!/usr/bin/env node
'use strict'

/**
 * 测试用的假 ACP 服务：答案固定、行为可预测。
 * 覆盖 initialize / session/new / session/resume / session/prompt /
 * session/set_config_option / session/close / 服务端反向请求 / 通知。
 */

const readline = require('node:readline')

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

/** 让 e2e 能断言「会话是怎么被建起来的」：设了 FAKE_ACP_LOG 就把 params 追加成 jsonl。 */
const callLog = process.env.FAKE_ACP_LOG
const record = (method, params) => {
  if (!callLog) return
  try {
    require('node:fs').appendFileSync(callLog, `${JSON.stringify({ method, params })}\n`)
  } catch {
    // 记录失败不影响协议。
  }
}

const MODELS = [
  { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash', description: '' },
  { value: '["deepseek-official","deepseek-v4-pro"]', name: 'deepseek-v4-pro', description: '' },
]
const EFFORTS = [
  { value: 'off', name: 'off', description: '' },
  { value: 'low', name: 'low', description: '' },
  { value: 'high', name: 'high', description: '' },
  { value: 'max', name: 'max', description: '' },
]

const configOptions = (model, effort) => [
  { id: 'model', name: 'Model', description: '', currentValue: model, options: MODELS },
  { id: 'reasoning_effort', name: 'Reasoning effort', description: '', currentValue: effort, options: EFFORTS },
]

const sessions = new Map()
let sessionSeq = 0
let pendingPrompt = null

const newSession = () => {
  sessionSeq += 1
  const session = {
    sessionId: `sess-${sessionSeq}`,
    model: '["deepseek-official","deepseek-v4-flash"]',
    effort: 'high',
  }
  sessions.set(session.sessionId, session)
  return session
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }

  // 客户端对 session/request_permission 的回复（没有 method）。
  if (!message.method && message.id === 'perm-1') {
    if (!pendingPrompt) return
    const chosen = message.result?.outcome?.optionId ?? 'reject_once'
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: pendingPrompt.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `（${chosen}）世界` },
        },
      },
    })
    send({ jsonrpc: '2.0', id: pendingPrompt.id, result: { stopReason: 'end_turn' } })
    pendingPrompt = null
    return
  }

  // 取消是通知，没有 id。
  if (message.method === 'session/cancel') {
    if (pendingPrompt) {
      send({ jsonrpc: '2.0', id: pendingPrompt.id, result: { stopReason: 'cancelled' } })
      pendingPrompt = null
    }
    return
  }

  if (message.method === 'initialize') {
    record('initialize', message.params)
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      },
    })
    return
  }

  if (message.method === 'session/new') {
    record('session/new', message.params)
    const session = newSession()
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        sessionId: session.sessionId,
        configOptions: configOptions(session.model, session.effort),
      },
    })
    return
  }

  if (message.method === 'session/resume') {
    record('session/resume', message.params)
    const session = sessions.get(message.params?.sessionId)
    if (!session) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'unknown session' } })
      return
    }
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { configOptions: configOptions(session.model, session.effort) },
    })
    return
  }

  if (message.method === 'session/set_config_option') {
    const session = sessions.get(message.params?.sessionId)
    if (!session) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'unknown session' } })
      return
    }
    if (message.params?.configId === 'model') session.model = message.params.value
    if (message.params?.configId === 'reasoning_effort') session.effort = message.params.value
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { configOptions: configOptions(session.model, session.effort) },
    })
    return
  }

  if (message.method === 'session/close') {
    sessions.delete(message.params?.sessionId)
    send({ jsonrpc: '2.0', id: message.id, result: {} })
    return
  }

  if (message.method === 'session/prompt') {
    const promptText = (message.params?.prompt ?? [])
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('')
    // 附件链路用：把 resource_link 的名字念回来，e2e 才有得断言。
    const links = (message.params?.prompt ?? []).filter((part) => part.type === 'resource_link')
    if (links.length > 0) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `附件：${links.map((part) => part.name).join('、')}` },
          },
        },
      })
      send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })
      return
    }
    // 冒烟用：这一轮故意什么都不说，验证「空回复」占位而不是一条空白消息。
    if (promptText.includes('markdown')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '## 标题\n\n- 一\n- **二**\n\n```js\nconst a = 1\n```\n',
            },
          },
        },
      })
      send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })
      return
    }
    if (promptText.includes('空回复')) {
      send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })
      return
    }
    pendingPrompt = { id: message.id, sessionId: message.params.sessionId }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: pendingPrompt.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '你好，' },
        },
      },
    })
    send({
      jsonrpc: '2.0',
      id: 'perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: pendingPrompt.sessionId,
        toolCall: { title: 'bash', kind: 'other' },
        options: [{ optionId: 'allow-once', name: '允许一次', kind: 'allow_once' }],
      },
    })
  }
})
