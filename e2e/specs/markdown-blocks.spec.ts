import fs from 'node:fs'
import path from 'node:path'
import { expect, folderWorkspace, test, StoryMakerApp } from '../support/fixtures'

function seedWorkspace(root: string) {
  return folderWorkspace({ roots: [root], expanded: { [root]: true } })
}

async function openMarkdownFile(tmpDir: string, name: string, content: string) {
  const file = path.join(tmpDir, name)
  fs.writeFileSync(file, content, 'utf8')
  const sm = await StoryMakerApp.launch({
    prepare: (userDataDir) => {
      fs.writeFileSync(
        path.join(userDataDir, 'workspace.json'),
        JSON.stringify(seedWorkspace(tmpDir)),
        'utf8',
      )
    },
  })
  const frame = sm.frame('g1')
  await frame.locator(`.tree-row[title="${file}"]`).click()
  await expect
    .poll(async () => (await sm.windows({ typeId: 'markdown' })).length)
    .toBe(1)
  const [group] = await sm.windows({ typeId: 'markdown' })
  await sm.waitForReady(group!.id)
  return { sm, groupId: group!.id, file }
}

test.describe('markdown 块编辑', () => {
  test('斜杠菜单：输入 / 过滤并插入任务列表', async ({ tmpDir }) => {
    const { sm, groupId } = await openMarkdownFile(tmpDir, 'slash.md', '')
    try {
      const doc = sm.frame(groupId)
      await doc.locator('.md-prose').click()
      await sm.page.keyboard.type('/')

      const menu = doc.locator('[data-slash-menu="true"]')
      await expect(menu).toBeVisible()
      await expect(menu.locator('.md-slash-item')).toHaveCount(13)

      await sm.page.keyboard.type('任务')
      await expect(menu.locator('.md-slash-item')).toHaveCount(1)
      await expect(menu.locator('.md-slash-item')).toHaveText('任务列表- [ ] ')

      await sm.page.keyboard.press('Enter')
      await expect(menu).toHaveCount(0)
      await expect(doc.locator('.md-prose ul[data-type="taskList"]')).toHaveCount(1)

      await sm.page.keyboard.type('待办事项')
      await expect(doc.locator('.md-prose ul[data-type="taskList"] li')).toContainText('待办事项')
    } finally {
      await sm.dispose()
    }
  })

  test('输入规则：## 变标题、``` 变代码块', async ({ tmpDir }) => {
    const { sm, groupId } = await openMarkdownFile(tmpDir, 'rules.md', '')
    try {
      const doc = sm.frame(groupId)
      const prose = doc.locator('.md-prose')
      await prose.click()

      await sm.page.keyboard.type('## ')
      await sm.page.keyboard.type('二级标题')
      await expect(prose.locator('h2')).toHaveText('二级标题')

      await sm.page.keyboard.press('Enter')
      await sm.page.keyboard.press('Enter')

      await sm.page.keyboard.type('```')
      await sm.page.keyboard.press('Enter')
      await expect(prose.locator('pre code')).toHaveCount(1)
      await sm.page.keyboard.type('const answer = 42')
      await expect(prose.locator('pre code')).toContainText('const answer = 42')
    } finally {
      await sm.dispose()
    }
  })

  test('选中文字用气泡工具栏加粗与行内代码', async ({ tmpDir }) => {
    const { sm, groupId } = await openMarkdownFile(tmpDir, 'bubble.md', '一段普通文字\n')
    try {
      const doc = sm.frame(groupId)
      const prose = doc.locator('.md-prose')
      await prose.click()
      await expect(prose.locator('p')).toContainText('一段普通文字')

      // 全选正文段落
      await sm.page.keyboard.press('Meta+a')
      const bubble = doc.locator('[data-bubble-menu="true"]')
      await expect(bubble).toBeVisible()
      await bubble.locator('[data-command="bold"]').click()
      await expect(prose.locator('strong')).toHaveCount(1)

      await sm.page.keyboard.press('Meta+a')
      await bubble.locator('[data-command="code"]').click()
      await expect(prose.locator('code')).toHaveCount(1)
    } finally {
      await sm.dispose()
    }
  })

  test('斜杠插入表格，保存后是 Markdown 表格', async ({ tmpDir }) => {
    const { sm, groupId, file } = await openMarkdownFile(tmpDir, 'table.md', '')
    try {
      const doc = sm.frame(groupId)
      const prose = doc.locator('.md-prose')
      await prose.click()
      await sm.page.keyboard.type('/')
      await sm.page.keyboard.type('表格')
      await sm.page.keyboard.press('Enter')

      await expect(prose.locator('table')).toHaveCount(1)
      await expect(prose.locator('table th')).toHaveCount(3)

      await sm.page.keyboard.type('甲')
      await sm.page.keyboard.press('Tab')
      await sm.page.keyboard.type('乙')
      await expect(prose.locator('table th').first()).toHaveText('甲')

      await doc.locator('.md-save').click()
      await expect
        .poll(async () => fs.readFileSync(file, 'utf8'), { timeout: 10_000 })
        .toMatch(/\|\s*甲\s*\|\s*乙\s*\|/)
      await expect.poll(async () => fs.readFileSync(file, 'utf8')).toMatch(/\|\s*---\s*\|/)
    } finally {
      await sm.dispose()
    }
  })

  test('斜杠插入行内公式，保存后是 $…$', async ({ tmpDir }) => {
    const { sm, groupId, file } = await openMarkdownFile(tmpDir, 'math.md', '')
    try {
      const doc = sm.frame(groupId)
      const prose = doc.locator('.md-prose')
      await prose.click()
      await sm.page.keyboard.type('/')
      await sm.page.keyboard.type('行内公式')
      await sm.page.keyboard.press('Enter')

      const dialog = doc.locator('.md-prompt')
      await expect(dialog).toBeVisible()
      await dialog.locator('.md-prompt-input').fill('x^2 + y^2')
      await dialog.locator('.md-prompt-primary').click()

      await expect(prose.locator('.katex')).toHaveCount(1)

      await doc.locator('.md-save').click()
      await expect.poll(async () => fs.readFileSync(file, 'utf8'), { timeout: 10_000 }).toContain('$x^2 + y^2$')
    } finally {
      await sm.dispose()
    }
  })

  test('斜杠菜单在屏幕下方时向上翻，不越过视口底部', async ({ tmpDir }) => {
    const file = path.join(tmpDir, 'long.md')
    fs.writeFileSync(file, Array.from({ length: 40 }, (_, index) => `第 ${index} 段`).join('\n\n') + '\n', 'utf8')

    const sm = await StoryMakerApp.launch({
      prepare: (dir) =>
        fs.writeFileSync(
          path.join(dir, 'workspace.json'),
          JSON.stringify(folderWorkspace({ roots: [tmpDir], expanded: { [tmpDir]: true } })),
          'utf8',
        ),
    })
    try {
      await sm.frame('g1').locator(`.tree-row[title="${file}"]`).click()
      await expect.poll(async () => (await sm.windows({ typeId: 'markdown' })).length).toBe(1)
      const [group] = await sm.windows({ typeId: 'markdown' })
      await sm.waitForReady(group!.id)
      const doc = sm.frame(group!.id)

      // 在文末新起一段再输入 `/`：Suggestion 默认只认「行首或空白之后」。
      await doc.locator('.md-prose p').last().click()
      await sm.page.keyboard.press('End')
      await sm.page.keyboard.press('Enter')
      await sm.page.keyboard.type('/')

      const menu = doc.locator('.md-slash')
      await expect(menu).toBeVisible()
      // 坐标要在 iframe 自己的视口里比：boundingBox() 给的是主窗口坐标。
      const fit = await menu.evaluate((element) => {
        const box = element.getBoundingClientRect()
        return { top: box.top, bottom: box.bottom, viewport: window.innerHeight }
      })
      expect(fit.bottom).toBeLessThanOrEqual(fit.viewport - 7)
      expect(fit.top).toBeGreaterThanOrEqual(7)
    } finally {
      await sm.dispose()
    }
  })
})
