import fs from 'node:fs'
import path from 'node:path'

import type { NativeMenuItem } from '@storymaker/manifest'
import { expect, folderWorkspace, test, StoryMakerApp } from '../support/fixtures'

const editMenu = (items: NativeMenuItem[]): NativeMenuItem[] =>
  items.find((item) => item.label === '编辑')?.submenu ?? []

test.describe('撤销与重做', () => {
  test('Markdown 与源码编辑器都使用编辑菜单里的撤销和重做', async ({ tmpDir }) => {
    const markdown = path.join(tmpDir, 'note.md')
    const text = path.join(tmpDir, 'note.txt')
    fs.writeFileSync(markdown, '', 'utf8')
    fs.writeFileSync(text, '', 'utf8')

    const sm = await StoryMakerApp.launch({
      prepare: (dir) =>
        fs.writeFileSync(
          path.join(dir, 'workspace.json'),
          JSON.stringify(folderWorkspace({ roots: [tmpDir], expanded: { [tmpDir]: true } })),
          'utf8',
        ),
    })
    try {
      const items = await sm.menuTemplate()
      const menu = editMenu(items)
      const undo = menu.find((item) => item.id === 'app.undo')
      const redo = menu.find((item) => item.id === 'app.redo')
      expect(undo?.label).toBe('撤销')
      expect(undo?.accelerator).toBe('CmdOrCtrl+Z')
      expect(redo?.label).toBe('重做')
      expect(redo?.accelerator).toBe('CmdOrCtrl+Shift+Z')

      // Markdown：打字 → 撤销 → 重做。
      await sm.frame('g1').locator(`.tree-row[title="${markdown}"]`).click()
      await expect.poll(async () => (await sm.windows({ typeId: 'markdown' })).length).toBe(1)
      const [mdGroup] = await sm.windows({ typeId: 'markdown' })
      await sm.waitForReady(mdGroup!.id)
      const prose = sm.frame(mdGroup!.id).locator('.md-prose')
      await prose.click()
      await sm.page.keyboard.type('abc')
      await expect.poll(async () => (await prose.innerText()).trim()).toBe('abc')

      await sm.command('app.undo')
      await expect.poll(async () => (await prose.innerText()).trim()).not.toBe('abc')
      await sm.command('app.redo')
      await expect.poll(async () => (await prose.innerText()).trim()).toBe('abc')

      // 先存掉，否则关窗会弹「未保存」确认。
      await sm.frame(mdGroup!.id).locator('.md-save').click()
      await expect.poll(async () => fs.readFileSync(markdown, 'utf8')).toContain('abc')

      // 源码编辑器：同样的命令，走 CodeMirror 自己的历史栈。
      await sm.closeWindow(mdGroup!.activeTabId)
      await expect.poll(async () => (await sm.windows({ typeId: 'markdown' })).length).toBe(0)
      await sm.frame('g1').locator(`.tree-row[title="${text}"]`).click()
      await expect.poll(async () => (await sm.windows({ typeId: 'editor' })).length).toBe(1)
      const [editorGroup] = await sm.windows({ typeId: 'editor' })
      await sm.waitForReady(editorGroup!.id)
      const content = sm.frame(editorGroup!.id).locator('.cm-content')
      await content.click()
      await sm.page.keyboard.type('xyz')
      await expect.poll(async () => (await content.innerText()).trim()).toBe('xyz')

      await sm.command('app.undo')
      await expect.poll(async () => (await content.innerText()).trim()).not.toBe('xyz')
      await sm.command('app.redo')
      await expect.poll(async () => (await content.innerText()).trim()).toBe('xyz')
    } finally {
      await sm.dispose()
    }
  })
})
