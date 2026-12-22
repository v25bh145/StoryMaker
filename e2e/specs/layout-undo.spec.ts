import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'

test('拖动窗口后撤销和重做保持窗口位置', async ({ sm }) => {
  const before = (await sm.windowById('g1'))!.geometry

  await sm.dragWindow('g1', 90, 60)
  const moved = (await sm.windowById('g1'))!.geometry
  expect(moved.x).toBeGreaterThan(before.x + 20)

  await sm.command('app.undo')
  await expect
    .poll(async () => (await sm.windowById('g1'))!.geometry)
    .toEqual(moved)

  await sm.command('app.redo')
  await expect.poll(async () => (await sm.windowById('g1'))!.geometry).toEqual(moved)
})

test('打开窗口后撤销和重做仍保留同一个窗口', async ({ sm, tmpDir }) => {
  const file = path.join(tmpDir, 'note.txt')
  fs.writeFileSync(file, 'hello', 'utf8')

  const editor = await sm.openEditor(file)
  for (const action of ['app.undo', 'app.redo']) {
    await sm.command(action)
    expect((await sm.windows()).length).toBe(2)
    expect((await sm.windows({ typeId: 'editor' }))[0]!.id).toBe(editor.id)
    await expect(sm.frame(editor.id).locator('.cm-content')).toContainText('hello')
  }
})

test('合并窗口后撤销保持合并', async ({ sm, tmpDir }) => {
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
  expect(await sm.windows()).toHaveLength(1)
  expect((await sm.windowById(folder.id))!.tabs).toHaveLength(2)
})

test('只有焦点回到文本窗口后才能撤销和重做文本编辑', async ({ sm, tmpDir }) => {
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
  await expect(content).toContainText(' world')

  await sm.focusWindow(editor.activeTabId)
  await sm.command('app.undo')
  await expect(content).toHaveText('hello')
  await sm.command('app.redo')
  await expect(content).toHaveText('hello world')
  expect(await sm.windows()).toHaveLength(2)
})

test('编辑撤销和重做不恢复删除的布局预设', async ({ sm }) => {
  const first = await sm.request<{ id: string }>('main', 'layout.presets.save')
  const getPresets = () => sm.request<Array<{ id: string }>>('main', 'layout.presets.list')
  await sm.request('main', 'layout.presets.delete', { id: first.id })
  expect(await getPresets()).toHaveLength(0)

  await sm.command('app.undo')
  expect(await getPresets()).toHaveLength(0)
  await sm.command('app.redo')
  expect(await getPresets()).toHaveLength(0)
})
