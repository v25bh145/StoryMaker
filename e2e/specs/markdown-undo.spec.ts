import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'

test('打开 Markdown 后撤销保留文件内容和窗口', async ({ sm, tmpDir }) => {
  const file = path.join(tmpDir, 'note.md')
  const original = '# 标题\n\n正文内容\n'
  fs.writeFileSync(file, original, 'utf8')

  const opened = await sm.createWindow({
    typeId: 'markdown',
    params: { filePath: file },
    dedupeKey: `md:${file}`,
  })
  const group = await sm.waitForReady(opened.id)
  await expect(sm.frame(group.id).locator('.md-prose')).toContainText('正文内容')

  await sm.command('app.undo')

  expect(await sm.windows({ typeId: 'markdown' })).toHaveLength(1)
  await expect(sm.frame(group.id).locator('.md-prose')).toContainText('正文内容')
  expect(fs.readFileSync(file, 'utf8')).toBe(original)
})

test('关闭同组 Markdown 标签后，撤销只应用到当前 Markdown 文档', async ({ sm, tmpDir }) => {
  const fileA = path.join(tmpDir, 'a.md')
  const fileB = path.join(tmpDir, 'b.md')
  const textA = '# A\n\nA 的内容\n'
  const textB = '# B\n\nB 的内容\n'
  fs.writeFileSync(fileA, textA, 'utf8')
  fs.writeFileSync(fileB, textB, 'utf8')

  const opened = await sm.createWindow({
    typeId: 'markdown',
    params: { filePath: fileA },
    dedupeKey: `md:${fileA}`,
  })
  const group = await sm.waitForReady(opened.id)
  await sm.createWindow({
    typeId: 'markdown',
    params: { filePath: fileB },
    dedupeKey: `md:${fileB}`,
  })
  await expect.poll(async () => (await sm.windowById(group.id))!.tabs.length).toBe(2)

  const tabB = (await sm.windowById(group.id))!.tabs[1]!
  const tabA = (await sm.windowById(group.id))!.tabs[0]!
  await sm.focusWindow(tabA.id)
  const prose = sm.frame(group.id).locator('.md-prose')
  await prose.press('End')
  await sm.page.keyboard.insertText(' edited')
  await expect(prose).toContainText(' edited')

  await sm.closeWindow(tabB.id)
  await expect.poll(async () => (await sm.windowById(group.id))!.tabs.length).toBe(1)
  await sm.command('app.undo')
  await expect(prose).toContainText('A 的内容')
  await expect(prose).not.toContainText(' edited')
  expect((await sm.windowById(group.id))!.tabs).toHaveLength(1)
  await sm.command('app.redo')
  await expect(prose).toContainText(' edited')
  expect(fs.readFileSync(fileA, 'utf8')).toBe(textA)
  expect(fs.readFileSync(fileB, 'utf8')).toBe(textB)
})
