import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'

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

test('文本编辑后焦点切到另一窗口，撤销仍先回退文本', async ({ sm, tmpDir }) => {
  const file = path.join(tmpDir, 'b.txt')
  fs.writeFileSync(file, 'hello', 'utf8')

  const editor = await sm.openEditor(file)
  const content = sm.frame(editor.id).locator('.cm-content')
  await content.click()
  await content.press('End')
  await content.pressSequentially(' world')
  await expect(content).toContainText(' world')
  await sm.request('main', 'window.focus', { id: 'g1' })

  await sm.command('app.undo')
  await expect.poll(async () => content.textContent()).not.toContain(' world')
  // 编辑和打开窗口按时间排序。
  expect((await sm.windows()).length).toBe(2)

  // 再撤销一步时回退打开窗口。
  await sm.command('app.undo')
  await expect.poll(async () => (await sm.windows()).length).toBe(1)
})


test('保存和删除布局预设可撤销和重做', async ({ sm }) => {
  const first = await sm.request<{ id: string }>('main', 'layout.presets.save')
  const getPresets = () => sm.request<Array<{ id: string }>>('main', 'layout.presets.list')
  await sm.request('main', 'layout.presets.delete', { id: first.id })
  expect(await getPresets()).toHaveLength(0)

  await sm.command('app.undo')
  expect(await getPresets()).toMatchObject([{ id: first.id }])
  await sm.command('app.undo')
  expect(await getPresets()).toHaveLength(0)
  await sm.command('app.redo')
  expect(await getPresets()).toMatchObject([{ id: first.id }])
  await sm.command('app.redo')
  expect(await getPresets()).toHaveLength(0)
})
