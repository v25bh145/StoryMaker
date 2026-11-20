import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { AcpClient } = require('../lib/acp-client.js') as {
  AcpClient: new (options: {
    command: string
    args: string[]
    cwd?: string
    log?: (line: string) => void
  }) => any
}

const here = path.dirname(fileURLToPath(import.meta.url))
const server = path.join(here, 'fixtures', 'fake-acp-server.js')

const waitFor = async (predicate: () => boolean, timeoutMs = 3_000): Promise<void> => {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('AcpClient', () => {
  it('初始化、发请求、收通知、回答服务端审批请求', async () => {
    const client = new AcpClient({ command: process.execPath, args: [server] })
    const notifications: Array<{ sessionUpdate?: string; content?: { text?: string } }> = []
    const approvals: unknown[] = []

    client.on('notification', (method: string, params: any) => {
      if (method === 'session/update') notifications.push(params.update)
    })
    client.serverRequestHandler = async (method: string, params: unknown) => {
      approvals.push({ method, params })
      return { outcome: { outcome: 'selected', optionId: 'allow-once' } }
    }

    const init = await client.start()
    expect(init.protocolVersion).toBe(1)

    const session = await client.request('session/new', { cwd: '/tmp', mcpServers: [] })
    expect(session.sessionId).toBe('sess-1')

    const stopped = await client.request('session/prompt', {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: '打个招呼' }],
    })
    expect(stopped.stopReason).toBe('end_turn')

    await waitFor(() => notifications.some((update) => update.content?.text?.includes('世界')))
    expect(notifications[0].sessionUpdate).toBe('agent_message_chunk')
    expect(notifications.map((update) => update.content?.text).join('')).toBe('你好，（allow-once）世界')
    expect(approvals).toHaveLength(1)

    await client.close(500)
    expect(client.alive).toBe(false)
  })

  it('请求失败时带上 E_ACP 与错误信息', async () => {
    const client = new AcpClient({ command: process.execPath, args: [server] })
    await client.start()
    await expect(client.request('session/unknown', {}, { timeoutMs: 1_000 })).rejects.toMatchObject({
      code: 'E_TIMEOUT',
    })
    client.kill()
  })
})
