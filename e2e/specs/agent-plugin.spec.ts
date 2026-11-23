import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test, StoryMakerApp } from '../support/fixtures'

interface Snapshot {
  state: {
    selectedAgentId: string | null
    activeConversationId: string | null
    folders: Array<{ path: string; name: string }>
    agents: Array<{ id: string; name: string; defaults?: { model?: string } }>
    conversations: Array<{
      id: string
      title: string
      customTitle: string | null
      pinned: boolean
      permission: string
      model: string
      effort: string
      folderPath: string
      sessionId: string | null
      messages: Array<{ role: string; text: string; status: string }>
    }>
  }
  detection: { ok: boolean; source?: string; detail?: string }
}

const fixture = path.join(process.cwd(), 'plugins/agent/test/fixtures/fake-acp-server.js')
const MODEL_FLASH = '["deepseek-official","deepseek-v4-flash"]'

test.describe('agent 插件', () => {
  test('工作区/对话双窗口：树状目录、悬停新建、草稿发送、配置栏与文件夹删除', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-e2e-'))
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-folder-'))
    const folderName = path.basename(folder)
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`,
        STORYMAKER_TEST_FOLDERS: folder,
        STORYMAKER_TEST_CONFIRM: '1,0',
      },
    })
    const focusWindow = async (typeId: 'agent-workspace' | 'agent-conversation'): Promise<void> => {
      const src = await sm.page.locator(`iframe[src*="typeId=${typeId}"]`).getAttribute('src')
      const id = /windowId=([^&]+)/.exec(src ?? '')?.[1]
      if (id) await sm.focusWindow(id)
      await sm.page.waitForTimeout(80)
    }
    try {
      const initial = await sm.request<Snapshot>('plugin:agent', 'agent.state.get')
      // 全程只用本地假 ACP 服务，绝不触发真实 dsh / 真实模型调用。
      expect(initial.detection).toMatchObject({ ok: true, source: 'env' })
      expect(initial.detection.detail).toContain('fake-acp-server.js')

      await sm.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      const added = await sm.request<{ added: number }>('plugin:agent', 'agent.folders.add')
      expect(added.added).toBe(1)

      // 只开工作区窗口：菜单栏里没有「代理agent」顶级菜单。
      await sm.createWindow({ typeId: 'agent-workspace' })
      const topLabels = (await sm.menuTemplate()).map((item) => item.label)
      expect(topLabels).not.toContain('代理agent')
      const windowMenu = (await sm.menuTemplate()).find((item) => item.label === '窗口')
      expect(windowMenu?.submenu?.map((item) => item.label)).toEqual(
        expect.arrayContaining(['代理agent 工作区', '代理agent 对话']),
      )

      const ws = sm.page.frameLocator('iframe[src*="typeId=agent-workspace"]')
      await expect(ws.locator('.workspace-app')).toBeVisible()
      await expect(ws.locator('.folder-row')).toHaveCount(1)
      await expect(ws.locator('.folder-name')).toHaveText(folderName)
      await expect(ws.locator('.folder-count')).toHaveText('0')
      await expect(ws.locator('.agent-chip')).toContainText('E2E dsh')

      // 鼠标移上文件夹才出现 ＋；点它打开对话窗口的草稿。
      await ws.locator('.folder-row').hover()
      await expect(ws.locator('.folder-add')).toBeVisible()
      await ws.locator('.folder-add').click()

      const cv = sm.page.frameLocator('iframe[src*="typeId=agent-conversation"]')
      await expect(cv.locator('.conversation-app')).toBeVisible()
      await expect(cv.locator('.conversation-title-block h1')).toHaveText('新对话')
      await expect(cv.locator('.composer select')).toHaveCount(4)
      await expect(cv.locator('.chat-empty')).toBeVisible()

      // 模型有默认值；力度和权限可以在首次发送前直接改。
      const selects = cv.locator('.composer select')
      await expect(selects.nth(1)).toHaveValue(MODEL_FLASH)
      await selects.nth(2).selectOption('low')
      await selects.nth(3).selectOption('read-only')
      await expect(ws.locator('.folder-count')).toHaveText('0')

      await cv.locator('.composer-input').fill('打个招呼')
      await cv.getByRole('button', { name: '发送' }).click()
      await expect(cv.locator('.message-assistant')).toContainText('你好，')
      await expect(cv.locator('.approval')).toContainText('bash')
      await cv.getByRole('button', { name: '允许一次' }).click()
      await expect(cv.locator('.message-assistant')).toContainText('（allow-once）世界')
      await expect(cv.getByRole('button', { name: '暂停' })).toHaveCount(0)

      // 发送后才出现在树里，并带上配置与权限标记。
      await expect(ws.locator('.folder-count')).toHaveText('1')
      await expect(ws.locator('.conversation-row')).toContainText('打个招呼')
      await expect(ws.locator('.conversation-row')).toHaveClass(/is-active/)
      await expect(ws.locator('.conversation-badge')).toHaveText('只读')
      await expect(cv.locator('.conversation-title-block h1')).toHaveText('打个招呼')
      await expect(cv.locator('.composer select')).toHaveCount(3)

      const saved = await sm.request<Snapshot>('plugin:agent', 'agent.state.get')
      const conversation = saved.state.conversations[0]
      const statePath = path.join(userDataDir, 'agent-state.json')
      await expect
        .poll(() => {
          if (!fs.existsSync(statePath)) return null
          const data = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
            activeConversationId?: string | null
            conversations?: Array<{ title?: string }>
          }
          return `${data.activeConversationId ?? ''}|${data.conversations?.[0]?.title ?? ''}`
        })
        .toBe(`${conversation.id}|打个招呼`)
      expect(conversation).toMatchObject({ permission: 'read-only', effort: 'low', model: MODEL_FLASH, folderPath: folder })
      expect(conversation.sessionId).toBeTruthy()

      // 再点 ＋ 开一个新草稿，不发送；切回原对话后草稿消失、列表数量不变。
      await focusWindow('agent-workspace')
      await ws.locator('.folder-row').hover()
      await ws.locator('.folder-add').click()
      await expect(cv.locator('.conversation-title-block h1')).toHaveText('新对话')
      await expect(ws.locator('.folder-count')).toHaveText('1')
      await focusWindow('agent-workspace')
      await ws.locator('.conversation-row').click()
      await expect(cv.locator('.conversation-title-block h1')).toHaveText('打个招呼')
      await expect(ws.locator('.folder-count')).toHaveText('1')

      // 已有消息后仍能切换权限；下一次发送会换新会话并留下系统提示。
      await cv.locator('.composer select').nth(2).selectOption('danger-full-access')
      await expect(cv.locator('.system-notice')).toContainText('权限已切换')
      const afterSwitch = await sm.request<Snapshot>('plugin:agent', 'agent.state.get')
      expect(afterSwitch.state.conversations[0]).toMatchObject({ permission: 'danger-full-access', sessionId: null })

      // 右键文件夹删除：确认框由 STORYMAKER_TEST_CONFIRM 的第二个值 0 自动确认。
      await focusWindow('agent-workspace')
      await ws.locator('.folder-row').click({ button: 'right' })
      await expect(sm.page.locator('.context-menu')).toBeVisible()
      await sm.page.locator('.context-item', { hasText: '将文件夹从工作区移除' }).click()
      await expect
        .poll(async () => (await sm.request<Snapshot>('plugin:agent', 'agent.state.get')).state.folders.length)
        .toBe(0)
      await expect(ws.locator('.tree-empty')).toBeVisible()
      await expect(ws.locator('.folder-count')).toHaveCount(0)
    } finally {
      await sm.dispose()
      fs.rmSync(userDataDir, { recursive: true, force: true })
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })

  test('空回复不显示成一条空白消息', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-e2e-'))
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-folder-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`,
        STORYMAKER_TEST_FOLDERS: folder,
      },
    })
    try {
      await sm.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      await sm.request('plugin:agent', 'agent.folders.add')
      await sm.createWindow({ typeId: 'agent-workspace' })
      const ws = sm.page.frameLocator('iframe[src*="typeId=agent-workspace"]')
      await ws.locator('.folder-row').hover()
      await ws.locator('.folder-add').click()

      const cv = sm.page.frameLocator('iframe[src*="typeId=agent-conversation"]')
      await cv.locator('.composer-input').fill('空回复')
      await cv.getByRole('button', { name: '发送' }).click()
      await expect(cv.locator('.message-assistant')).toContainText('（这一轮没有文字输出）')
      await expect(cv.locator('.message-status')).toHaveCount(0)
    } finally {
      await sm.dispose()
      fs.rmSync(userDataDir, { recursive: true, force: true })
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })

  test('markdown 回复按块渲染', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-e2e-'))
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-folder-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`,
        STORYMAKER_TEST_FOLDERS: folder,
        STORYMAKER_TEST_CONFIRM: '0',
      },
    })
    try {
      await sm.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      await sm.request('plugin:agent', 'agent.folders.add')
      const draft = await sm.request<{ draft: { folderPath: string } }>('plugin:agent', 'agent.draft.start', {})
      expect(draft.draft.folderPath).toBe(folder)
      await sm.request('plugin:agent', 'agent.draft.send', { text: 'markdown 渲染看看', attachments: [] })

      await sm.createWindow({ typeId: 'agent-conversation' })
      const cv = sm.page.frameLocator('iframe[src*="typeId=agent-conversation"]')
      await expect(cv.locator('.markdown h2')).toHaveText('标题')
      await expect(cv.locator('.md-list li')).toHaveCount(2)
      await expect(cv.locator('.md-list strong')).toHaveText('二')
      await expect(cv.locator('pre.md-code code')).toContainText('const a = 1')
    } finally {
      await sm.close()
      fs.rmSync(userDataDir, { recursive: true, force: true })
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })

  test('输入 / 调出斜杠菜单，可插入工作区文件', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-e2e-'))
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-folder-'))
    const folderName = path.basename(folder)
    fs.writeFileSync(path.join(folder, 'note.md'), '# note\n', 'utf8')
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`,
        STORYMAKER_TEST_FOLDERS: folder,
        STORYMAKER_TEST_CONFIRM: '0',
      },
    })
    try {
      await sm.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      await sm.request('plugin:agent', 'agent.folders.add')
      await sm.createWindow({ typeId: 'agent-conversation' })

      const cv = sm.page.frameLocator('iframe[src*="typeId=agent-conversation"]')
      const input = cv.locator('.composer-input')

      await expect(cv.locator('.composer-folder select')).toHaveValue(folder)
      await expect(cv.locator('.composer-folder option', { hasText: folderName })).toHaveCount(1)
      await input.click()
      await input.fill('/')
      await expect(cv.locator('.slash-menu')).toBeVisible()
      const item = cv.locator('.slash-item', { hasText: 'note.md' })
      await expect(item).toBeVisible()
      await item.click()
      await expect(cv.locator('.attachment')).toContainText('note.md')
      await expect(input).toHaveValue('')
    } finally {
      await sm.close()
      fs.rmSync(userDataDir, { recursive: true, force: true })
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })

  test('删除对话后自动回到可发送的新对话', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-'))
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-folder-'))
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`,
        STORYMAKER_TEST_FOLDERS: folder,
      },
    })
    try {
      await sm.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      await sm.request('plugin:agent', 'agent.folders.add')
      await sm.request('plugin:agent', 'agent.draft.start', {})
      await sm.request('plugin:agent', 'agent.draft.send', { text: '打个招呼', attachments: [] })
      await sm.createWindow({ typeId: 'agent-conversation' })
      const cv = sm.page.frameLocator('iframe[src*="typeId=agent-conversation"]')
      await expect(cv.locator('.message-assistant')).toBeVisible()

      const snapshot = await sm.request<Snapshot>('plugin:agent', 'agent.state.get')
      const id = snapshot.state.conversations[0]?.id
      expect(id).toBeTruthy()
      await sm.request('plugin:agent', 'agent.conversations.delete', { id })

      await expect(cv.locator('.chat-empty')).toBeVisible()
      await expect(cv.locator('.composer-folder select')).toHaveValue(folder)
      await expect(cv.locator('.composer-config select').first()).toBeEnabled()
    } finally {
      await sm.close()
      fs.rmSync(userDataDir, { recursive: true, force: true })
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })

  test('斜杠菜单列出工作区 skills 目录里的技能', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-'))
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'storymaker-agent-folder-'))
    const skillDir = path.join(userDataDir, 'skills', 'demo.skill')
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: Demo Skill', 'description: 测试技能', '---', '', '# Demo', ''].join('\n'),
      'utf8',
    )
    const sm = await StoryMakerApp.launch({
      userDataDir,
      env: {
        STORYMAKER_AGENT_DSH: `${process.execPath} ${fixture}`,
        STORYMAKER_TEST_FOLDERS: folder,
      },
    })
    try {
      await sm.request('plugin:agent', 'agent.agents.create', { name: 'E2E dsh' })
      await sm.request('plugin:agent', 'agent.folders.add')
      await sm.createWindow({ typeId: 'agent-conversation' })
      const cv = sm.page.frameLocator('iframe[src*="typeId=agent-conversation"]')
      const input = cv.locator('.composer-input')
      await input.click()
      await input.fill('/')
      await expect(cv.locator('.slash-item', { hasText: 'Demo Skill' })).toBeVisible()
    } finally {
      await sm.close()
      fs.rmSync(userDataDir, { recursive: true, force: true })
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })
})
