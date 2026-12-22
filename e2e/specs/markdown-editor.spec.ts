import fs from 'node:fs'
import path from 'node:path'
import { expect, folderWorkspace, test, StoryMakerApp } from '../support/fixtures'

/** 预置一个以 `root` 为根的 folder 窗口。 */
function seedWorkspace(root: string) {
  return folderWorkspace({ roots: [root], expanded: { [root]: true } })
}

async function launchWithFolder(tmpDir: string) {
  return StoryMakerApp.launch({
    prepare: (userDataDir) => {
      fs.writeFileSync(
        path.join(userDataDir, 'workspace.json'),
        JSON.stringify(seedWorkspace(tmpDir)),
        'utf8',
      )
    },
  })
}

/** 在 folder 树里点开一个文件，等 markdown 窗口就绪。 */
async function openMarkdown(
  sm: Awaited<ReturnType<typeof launchWithFolder>>,
  file: string,
): Promise<string> {
  const frame = sm.frame('g1')
  const row = frame.locator(`.tree-row[title="${file}"]`)
  await expect(row).toBeVisible()
  await row.click()

  await expect
    .poll(async () => (await sm.windows({ typeId: 'markdown' })).length, {
      message: 'folder 没有开出 markdown 窗口',
    })
    .toBe(1)

  const [group] = await sm.windows({ typeId: 'markdown' })
  await sm.waitForReady(group!.id)
  return group!.id
}

test.describe('markdown 编辑器', () => {
  test('点 .md 文件打开富文本窗口，正文按 Markdown 渲染', async ({ tmpDir }) => {
    const file = path.join(tmpDir, 'note.md')
    fs.writeFileSync(file, '# 标题\n\n正文里有 **粗体** 和 `行内代码`\n', 'utf8')
    const real = fs.realpathSync(file)

    const sm = await launchWithFolder(tmpDir)
    try {
      const groupId = await openMarkdown(sm, file)

      const group = (await sm.windowById(groupId))!
      expect(group.id).toBe('g1')
      expect(group.tabs.map(tab => tab.typeId)).toEqual(['folder', 'markdown'])
      expect(group.tabs[1]!.pluginId).toBe('markdown')
      expect(group.tabs[1]!.dedupeKey).toBe(`md:${real}`)
      await expect.poll(async () => (await sm.activeTab(groupId))!.title).toContain('note')

      const doc = sm.frame(groupId)
      // 富文本：`#` 不是字面文本，而是真正的标题节点。
      await expect(doc.locator('.md-prose h1')).toHaveText('标题')
      await expect(doc.locator('.md-prose strong')).toHaveText('粗体')
      await expect(doc.locator('.md-prose code')).toHaveText('行内代码')
      await expect(doc.locator('.md-prose')).not.toContainText('# 标题')
    } finally {
      await sm.dispose()
    }
  })

  test('改内容出现脏标记，保存后写回 Markdown 源码', async ({ tmpDir }) => {
    const file = path.join(tmpDir, 'edit.md')
    fs.writeFileSync(file, '# 原名\n', 'utf8')

    const sm = await launchWithFolder(tmpDir)
    try {
      const groupId = await openMarkdown(sm, file)
      const doc = sm.frame(groupId)
      const prose = doc.locator('.md-prose')
      await prose.click()

      await sm.page.keyboard.press('Meta+a')
      await sm.page.keyboard.type('## 新标题')
      await sm.page.keyboard.press('Enter')
      await sm.page.keyboard.type('正文新增')

      await expect(doc.locator('.md-status')).toContainText('未保存')
      await expect.poll(async () => (await sm.activeTab(groupId))!.title).toContain('•')

      await doc.locator('.md-save').click()

      await expect.poll(async () => fs.readFileSync(file, 'utf8'), { timeout: 10_000 }).toContain(
        '## 新标题',
      )
      const saved = fs.readFileSync(file, 'utf8')
      expect(saved).toContain('正文新增')
      expect(saved).not.toContain('# 原名')

      await expect(doc.locator('.md-status')).toContainText('已同步')
      await expect.poll(async () => (await sm.activeTab(groupId))!.title).not.toContain('•')
    } finally {
      await sm.dispose()
    }
  })

  test('非 Markdown 文本仍交给源码编辑器', async ({ tmpDir }) => {
    const txt = path.join(tmpDir, 'plain.txt')
    fs.writeFileSync(txt, 'plain text\n', 'utf8')
    const md = path.join(tmpDir, 'other.markdown')
    fs.writeFileSync(md, '# 另一个\n', 'utf8')

    const sm = await launchWithFolder(tmpDir)
    try {
      const frame = sm.frame('g1')
      await frame.locator(`.tree-row[title="${txt}"]`).click()
      await expect
        .poll(async () => (await sm.windows({ typeId: 'editor' })).length, {
          message: '.txt 没有交给源码编辑器',
        })
        .toBe(1)
      expect((await sm.windows({ typeId: 'markdown' })).length).toBe(0)

      // 关闭编辑器标签，回到同组的文件夹。
      const [editor] = await sm.windows({ typeId: 'editor' })
      await sm.closeWindow(editor!.activeTabId)
      await expect.poll(async () => (await sm.windows()).length).toBe(1)

      // .markdown 扩展名也算 Markdown，并且与源码编辑器分开去重。
      await frame.locator(`.tree-row[title="${md}"]`).click()
      await expect
        .poll(async () => (await sm.windows({ typeId: 'markdown' })).length, {
          message: '.markdown 没有打开 markdown 窗口',
        })
        .toBe(1)
    } finally {
      await sm.dispose()
    }
  })
})
