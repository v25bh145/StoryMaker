import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'

/**
 * 打开 markdown 之后按撤销，不能把刚打开的内容清回空白。
 *
 * 载入文件时 TipTap 的 setContent 会进撤销栈，第一下撤销退回「空文档」，
 * 看起来就是文件被清空。载入后重建 state 把撤销栈清掉，撤销才会落到布局历史。
 */

test('打开 markdown 后撤销，撤的是「打开窗口」而不是把内容清空', async ({ sm, tmpDir }) => {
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

  // 打开窗口是上一步布局操作：撤销把它关掉，文件一个字节都不动。
  await expect.poll(async () => (await sm.windows({ typeId: 'markdown' })).length).toBe(0)
  expect(fs.readFileSync(file, 'utf8')).toBe(original)
})

test('同组两个 markdown，关掉一个再撤销，另一个的内容不被清空', async ({ sm, tmpDir }) => {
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
  await sm.closeWindow(tabB.id)
  await expect.poll(async () => (await sm.windowById(group.id))!.tabs.length).toBe(1)
  await expect(sm.frame(group.id).locator('.md-prose')).toContainText('A 的内容')

  await sm.command('app.undo')

  // 撤销恢复被关掉的那个标签；正在编辑的那个文件内容保持原样。
  await expect.poll(async () => (await sm.windowById(group.id))!.tabs.length).toBe(2)
  await expect(sm.frame(group.id).locator('.md-prose')).toContainText('B 的内容')
  expect(fs.readFileSync(fileA, 'utf8')).toBe(textA)
  expect(fs.readFileSync(fileB, 'utf8')).toBe(textB)

  // 从恢复出来的标签切回第一个，内容也还在。
  const tabA = (await sm.windowById(group.id))!.tabs.find((tab) => tab.id !== tabB.id)!
  await sm.command(`window.focus-tab:${tabA.id}`)
  await expect(sm.frame(group.id).locator('.md-prose')).toContainText('A 的内容')
})
