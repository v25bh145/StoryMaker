import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'

/**
 * agent 与故事服务的接线：`session/new` 带不带 `mcpServers`。
 *
 * 用假 ACP 服务把 params 记进 jsonl，断言的是**真正发出去的那一帧**，不是我们自己的中间变量。
 */

const fixture = path.join(process.cwd(), 'plugins/agent/test/fixtures/fake-acp-server.js')
const venvPython =
  process.env.STORYMAKER_TEST_STORY_PYTHON ?? '/Users/v25bh145/Documents/storyDB/.venv/bin/python'

interface Call {
  method: string
  params?: {
    mcpServers?: Array<{ type?: string; name?: string; url?: string; headers?: Array<{ name: string; value: string }> }>
  }
}

function readCalls(file: string): Call[] {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call)
}

async function setupApp(options: { log: string; withPython: boolean }) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-story-'))
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-story-folder-'))
  const env: Record<string, string> = {
    STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`,
    FAKE_ACP_LOG: options.log,
    STORYMAKER_AGENT_MCP: '1',
    STORYMAKER_TEST_FOLDERS: folder,
    STORYMAKER_TEST_CONFIRM: '1,0',
  }
  if (options.withPython) env.STORYMAKER_STORY_PYTHON = venvPython
  else env.STORYMAKER_STORY_PYTHON = '/definitely/not/here/python'
  const sm = await StoryMakerApp.launch({ userDataDir, env })
  await sm.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
  await sm.request('plugin:agent', 'agent.folders.add')
  return { sm, folder, userDataDir }
}

test.describe('agent 注入故事工具', () => {
  test('故事服务就绪时，session/new 带 story 的 http MCP 与 Bearer 头', async () => {
    test.skip(!fs.existsSync(venvPython), `没有 ${venvPython}，跳过真实守护进程用例`)
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-acp-calls-')), 'calls.jsonl')
    const { sm, userDataDir } = await setupApp({ log, withPython: true })
    try {
      await sm.request('plugin:story', 'story.service.ensure')
      await expect
        .poll(
          async () => {
            const payload = (await sm.request<{ status: { state: string } }>('plugin:story', 'story.service.status')) as {
              status: { state: string }
            }
            return payload.status.state
          },
          { timeout: 60_000 },
        )
        .toBe('running')

      const created = (await sm.request('plugin:agent', 'agent.conversations.create', {})) as {
        conversation: { id: string }
      }
      await sm.request('plugin:agent', 'agent.messages.send', {
        conversationId: created.conversation.id,
        text: '这一轮只验证接线',
      })

      await expect.poll(() => readCalls(log).filter((call) => call.method === 'session/new').length, { timeout: 30_000 }).toBeGreaterThan(0)
      const call = readCalls(log).find((item) => item.method === 'session/new')
      const servers = call?.params?.mcpServers ?? []
      expect(servers).toHaveLength(1)
      expect(servers[0].name).toBe('story')
      expect(servers[0].type).toBe('http')
      expect(servers[0].url).toContain('/mcp')
      expect(servers[0].headers?.[0]).toEqual({
        name: 'Authorization',
        value: expect.stringMatching(/^Bearer .+/) as unknown as string,
      })

      // 同一个守护进程：注入的端口就是 serve.json 里的端口，作业表当然是同一份。
      const serveJson = JSON.parse(
        fs.readFileSync(path.join(userDataDir, 'story', 'serve.json'), 'utf8'),
      ) as { port: number; token: string }
      expect(servers[0].url).toBe(`http://127.0.0.1:${serveJson.port}/mcp`)
      expect(servers[0].headers?.[0].value).toBe(`Bearer ${serveJson.token}`)
    } finally {
      await sm.close()
    }
  })

  test('故事服务不可用时传 []，会话照建，并插一条可见提示', async () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-acp-calls-')), 'calls.jsonl')
    const { sm } = await setupApp({ log, withPython: false })
    try {
      const created = (await sm.request('plugin:agent', 'agent.conversations.create', {})) as {
        conversation: { id: string }
      }
      await sm.request('plugin:agent', 'agent.messages.send', {
        conversationId: created.conversation.id,
        text: '没有故事服务也要能聊',
      })

      await expect.poll(() => readCalls(log).filter((call) => call.method === 'session/new').length, { timeout: 30_000 }).toBeGreaterThan(0)
      const call = readCalls(log).find((item) => item.method === 'session/new')
      expect(call?.params?.mcpServers ?? []).toEqual([])

      const state = (await sm.request('plugin:agent', 'agent.state.get')) as {
        state: { conversations: Array<{ id: string; messages: Array<{ role: string; text: string }> }> }
      }
      const conversation = state.state.conversations.find((item) => item.id === created.conversation.id)
      const notice = conversation?.messages.find((message) => message.role === 'system')
      expect(notice?.text ?? '').toContain('故事服务未就绪')
      expect(notice?.text ?? '').toContain('storyDB 工具')
    } finally {
      await sm.close()
    }
  })
})
