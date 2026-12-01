import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'
import { StoryMakerApp } from '../support/driver'

test.describe('退出守卫', () => {
  test('取消退出：应用保留，脏标记仍在', async ({ tmpDir }) => {
    const sm = await StoryMakerApp.launch({ env: { STORYMAKER_TEST_CONFIRM: '0' } })
    try {
      const file = path.join(tmpDir, 'quit-cancel.txt')
      fs.writeFileSync(file, 'hello', 'utf8')
      const editor = await sm.openEditor(file)
      const content = sm.frame(editor.id).locator('.cm-content')
      await content.click()
      await content.press('End')
      await content.pressSequentially(' world')
      await expect.poll(async () => (await sm.contextOf(editor.id))['focus.dirty']).toBe(true)

      await sm.app.evaluate(({ app }) => app.quit())
      await sm.page.waitForTimeout(800)

      expect(await sm.app.windows().length).toBeGreaterThan(0)
      expect((await sm.contextOf(editor.id))['focus.dirty']).toBe(true)
      expect(fs.readFileSync(file, 'utf8')).toBe('hello')
    } finally {
      // 取消退出后应用仍在；app.close() 会再走一次守卫而挂起，直接强制退出。
      try {
        await sm.app.evaluate(({ app }) => app.exit(0))
      } catch {
        // 应用可能已经关了。
      }
      await sm.dispose()
    }
  })

  test('关闭原生窗口时执行退出守卫：先落盘再关闭', async ({ tmpDir }) => {
    const sm = await StoryMakerApp.launch({ env: { STORYMAKER_TEST_CONFIRM: '1' } })
    const file = path.join(tmpDir, 'quit-save.txt')
    fs.writeFileSync(file, 'hello', 'utf8')
    try {
      const editor = await sm.openEditor(file)
      const content = sm.frame(editor.id).locator('.cm-content')
      await content.click()
      await content.press('End')
      await content.pressSequentially(' world')
      await expect.poll(async () => (await sm.contextOf(editor.id))['focus.dirty']).toBe(true)

      const closed = sm.app.waitForEvent('close')
      await sm.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
      await closed
      expect(fs.readFileSync(file, 'utf8')).toBe('hello world')
    } finally {
      await sm.dispose()
    }
  })

  test('关闭 Markdown 标签后立即退出：只恢复仍打开的标签', async ({ tmpDir }) => {
    const create = async (sm: StoryMakerApp, name: string) => {
      const filePath = path.join(tmpDir, name)
      fs.writeFileSync(filePath, '# Markdown\n', 'utf8')
      const window = await sm.createWindow({ typeId: 'markdown', params: { filePath }, dedupeKey: `md:${filePath}` })
      await sm.waitForReady(window.id)
      return window.tabId
    }
    const userDataDir = path.join(tmpDir, 'profile')
    const sm = await StoryMakerApp.launch({ userDataDir })
    try {
      const removed = await create(sm, 'closed.md')
      const kept = await create(sm, 'open.md')
      expect(await sm.saveNow()).toBe(true)
      await sm.closeWindow(removed)
      const workspace = JSON.parse(fs.readFileSync(path.join(userDataDir, 'workspace.json'), 'utf8'))
      expect(workspace.groups.flatMap((group: { tabs: Array<{ id: string }> }) => group.tabs.map(({ id }) => id))).not.toContain(removed)
      const closed = sm.app.waitForEvent('close')
      await sm.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
      await closed
      const restarted = await StoryMakerApp.launch({ userDataDir })
      try {
        const groups = await restarted.windows({ typeId: 'markdown' })
        expect(groups.flatMap(({ tabs }) => tabs.map(({ id }) => id))).toEqual([kept])
      } finally {
        await restarted.dispose()
      }
    } finally {
      await sm.dispose()
    }
  })
})

test.describe('退出守卫（补充路径）', () => {
  test('无未保存内容：直接退出', async () => {
    const sm = await StoryMakerApp.launch()
    const closed = sm.app.waitForEvent('close')
    await sm.app.evaluate(({ app }) => app.quit())
    await closed
    await sm.dispose()
  })

  test('不保存退出：不写盘，应用关闭', async ({ tmpDir }) => {
    const sm = await StoryMakerApp.launch({ env: { STORYMAKER_TEST_CONFIRM: '2' } })
    const file = path.join(tmpDir, 'quit-discard.txt')
    fs.writeFileSync(file, 'hello', 'utf8')
    try {
      const editor = await sm.openEditor(file)
      const content = sm.frame(editor.id).locator('.cm-content')
      await content.click()
      await content.press('End')
      await content.pressSequentially(' world')
      await expect.poll(async () => (await sm.contextOf(editor.id))['focus.dirty']).toBe(true)

      const closed = sm.app.waitForEvent('close')
      await sm.app.evaluate(({ app }) => app.quit())
      await closed
      expect(fs.readFileSync(file, 'utf8')).toBe('hello')
    } finally {
      await sm.dispose()
    }
  })

  test('保存失败：不退出，指出失败窗口', async ({ tmpDir }) => {
    const sm = await StoryMakerApp.launch({ env: { STORYMAKER_TEST_CONFIRM: '1' } })
    const file = path.join(tmpDir, 'quit-fail.txt')
    fs.writeFileSync(file, 'hello', 'utf8')
    try {
      const editor = await sm.openEditor(file)
      const content = sm.frame(editor.id).locator('.cm-content')
      await content.click()
      await content.press('End')
      await content.pressSequentially(' world')
      await expect.poll(async () => (await sm.contextOf(editor.id))['focus.dirty']).toBe(true)

      // 制造外部修改：editor.save 会以 mtime 冲突失败，shell 应回 save-failed。
      fs.writeFileSync(file, 'outside', 'utf8')
      await sm.app.evaluate(({ dialog }) => {
        dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox
      })

      await sm.app.evaluate(({ app }) => app.quit())
      await sm.page.waitForTimeout(1200)
      expect(await sm.app.windows().length).toBeGreaterThan(0)
      expect((await sm.contextOf(editor.id))['focus.dirty']).toBe(true)
      expect(fs.readFileSync(file, 'utf8')).toBe('outside')
    } finally {
      try {
        await sm.app.evaluate(({ app }) => app.exit(0))
      } catch {
        // 应用可能已经关了。
      }
      await sm.dispose()
    }
  })
})
