import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'

test.describe('editor 插件', () => {
  test('输入 → 脏标记 → 命令保存 → 内容落盘', async ({ sm, tmpDir }) => {
    const file = path.join(tmpDir, 'edit.md')
    fs.writeFileSync(file, 'hello', 'utf8')

    const editor = await sm.openEditor(file)
    const content = sm.frame(editor.id).locator('.cm-content')
    // 键鼠都走这个 locator：`plugin://` 是跨进程 iframe，用 page.keyboard 偶尔会落到外层文档
    await content.click()
    await content.press('End')
    await content.pressSequentially(' world')

    // 脏标记是插件经 setContext 写回 main 的上下文
    await expect.poll(async () => (await sm.contextOf(editor.id))['focus.dirty']).toBe(true)
    await expect.poll(async () => (await sm.windowById(editor.id))!.title).toContain('•')

    // 走菜单同一条路：command.execute → focused-ui → 窗口里的 window.command
    await sm.command('editor.save')

    await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe('hello world')
    await expect.poll(async () => (await sm.contextOf(editor.id))['focus.dirty']).toBe(false)
    await expect.poll(async () => (await sm.windowById(editor.id))!.title).not.toContain('•')
  })
})
