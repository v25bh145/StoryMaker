import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'

/**
 * 「编辑 → 撤销/重做」不只管文本，也管布局。
 *
 * 分流规则：先问焦点窗口（文本编辑器能撤就撤文本），它回 handled:false
 * 才回退到布局历史——移动/调整窗口、新建、关闭、合并、拆出、应用预设。
 */

test('拖窗口后撤销回到原位，重做再挪回去', async ({ sm }) => {
  const before = (await sm.windowById('g1'))!.geometry

  await sm.dragWindow('g1', 90, 60)
  const moved = (await sm.windowById('g1'))!.geometry
  expect(moved.x).toBeGreaterThan(before.x + 20)

  await sm.command('app.undo')
  await expect
    .poll(async () => (await sm.windowById('g1'))!.geometry)
    .toEqual(before)

  await sm.command('app.redo')
  await expect.poll(async () => (await sm.windowById('g1'))!.geometry).toEqual(moved)
})

test('撤销新建窗口把窗口收回去，重做能把同一个文件再打开', async ({ sm, tmpDir }) => {
  const file = path.join(tmpDir, 'note.txt')
  fs.writeFileSync(file, 'hello', 'utf8')

  const editor = await sm.openEditor(file)
  expect((await sm.windows()).length).toBe(2)

  await sm.command('app.undo')
  await expect.poll(async () => (await sm.windows()).length).toBe(1)
  expect(await sm.windows({ typeId: 'editor' })).toHaveLength(0)

  await sm.command('app.redo')
  await expect.poll(async () => (await sm.windows()).length).toBe(2)
  const restored = (await sm.windows({ typeId: 'editor' }))[0]!
  expect(restored.id).toBe(editor.id)
  expect(restored.tabs[0]!.dedupeKey).toBe(`file:${fs.realpathSync(file)}`)
  await sm.waitForReady(restored.id)
  await expect(sm.frame(restored.id).locator('.cm-content')).toContainText('hello')
})

test('合并窗口后撤销，两个组各自回来', async ({ sm, tmpDir }) => {
  const file = path.join(tmpDir, 'a.txt')
  fs.writeFileSync(file, 'a', 'utf8')

  const folder = (await sm.windows({ typeId: 'folder' }))[0]!
  const editor = await sm.openEditor(file)
  expect((await sm.windows()).length).toBe(2)

  // 拖到文件夹标题栏：松手就合并成一个组。
  await sm.dragWindowTo(editor.id, folder.geometry.x + 60, folder.geometry.y + 16)
  await expect.poll(async () => (await sm.windows()).length).toBe(1)
  expect((await sm.windowById(folder.id))!.tabs).toHaveLength(2)

  await sm.command('app.undo')
  await expect.poll(async () => (await sm.windows()).length).toBe(2)
  const restoredEditor = (await sm.windows({ typeId: 'editor' }))[0]!
  expect(restoredEditor.tabs).toHaveLength(1)
  await sm.waitForReady(restoredEditor.id)
})

test('焦点在文本编辑器时，撤销先撤文本、不动布局', async ({ sm, tmpDir }) => {
  const file = path.join(tmpDir, 'b.txt')
  fs.writeFileSync(file, 'hello', 'utf8')

  const editor = await sm.openEditor(file)
  const content = sm.frame(editor.id).locator('.cm-content')
  await content.click()
  await content.press('End')
  await content.pressSequentially(' world')
  await expect(content).toContainText(' world')

  await sm.command('app.undo')
  await expect.poll(async () => content.textContent()).not.toContain(' world')
  // 文本撤销没有动布局：两个窗口都还在。
  expect((await sm.windows()).length).toBe(2)

  // 文本撤销栈空了以后再撤，才轮到布局。
  await sm.command('app.undo')
  await expect.poll(async () => (await sm.windows()).length).toBe(1)
})
