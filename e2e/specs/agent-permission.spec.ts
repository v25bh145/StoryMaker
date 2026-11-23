import fs from 'node:fs'
import path from 'node:path'
import { expect, folderWorkspace, StoryMakerApp, test } from '../support/fixtures'

const fixture = path.join(process.cwd(), 'plugins/agent/test/fixtures/fake-acp-server.js')

interface Conversation {
  id: string
  permission: string
}

/**
 * 完全访问是进程级环境变量，等于把整台机器交出去：切它之前要先问一句。
 *
 * 这里把确认框的答案预置成「取消 / 本次启动内默许」两个，第三个切换如果还
 * 弹框就会绕回「取消」而失败——正好用来验证「默许」真的记住了。
 */
test('切到完全访问要先确认：取消不动，默许之后不再问', async ({ tmpDir }) => {
  const root = path.join(tmpDir, 'root')
  fs.mkdirSync(root, { recursive: true })
  const workspace = folderWorkspace({ roots: [root], expanded: { [root]: true } })
  const app = await StoryMakerApp.launch({
    env: {
      STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`,
      STORYMAKER_TEST_CONFIRM: '0,2',
    },
    prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
  })
  try {
    await app.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
    await app.request('plugin:agent', 'agent.folders.add', { paths: [root] })
    const created = await app.request<{ conversation: Conversation }>(
      'plugin:agent',
      'agent.conversations.create',
      { folderPath: root },
    )
    expect(created.conversation.permission).toBe('workspace-write')

    const cancelled = await app.request<Conversation>(
      'plugin:agent',
      'agent.conversations.setPermission',
      { id: created.conversation.id, permission: 'danger-full-access' },
    )
    expect(cancelled.permission).toBe('workspace-write')

    const confirmed = await app.request<Conversation>(
      'plugin:agent',
      'agent.conversations.setPermission',
      { id: created.conversation.id, permission: 'danger-full-access' },
    )
    expect(confirmed.permission).toBe('danger-full-access')

    // 第二次选了「本次启动内默许」：换一个对话再切，不该再弹框。
    const another = await app.request<{ conversation: Conversation }>(
      'plugin:agent',
      'agent.conversations.create',
      { folderPath: root },
    )
    const quiet = await app.request<Conversation>(
      'plugin:agent',
      'agent.conversations.setPermission',
      { id: another.conversation.id, permission: 'danger-full-access' },
    )
    expect(quiet.permission).toBe('danger-full-access')
  } finally {
    await app.dispose()
  }
})
