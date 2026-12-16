import fs from 'node:fs'
import path from 'node:path'
import { expect, folderWorkspace, StoryMakerApp, test, type WindowGroupInfo } from '../support/fixtures'

function seed(tmpDir: string, names: string[] = ['a.txt', 'b.txt', 'c.txt']) {
  const root = path.join(tmpDir, 'root')
  fs.mkdirSync(root, { recursive: true })
  for (const name of names) fs.writeFileSync(path.join(root, name), `# ${name}\n`, 'utf8')
  return { root, workspace: folderWorkspace({ roots: [root], expanded: { [root]: true } }) }
}

async function open(
  sm: StoryMakerApp,
  root: string,
  names: string[],
): Promise<WindowGroupInfo> {
  await sm.waitForReady('g1')
  for (const name of names) {
    await sm.focusWindow('g1')
    await sm.frame('g1').getByTitle(path.join(root, name), { exact: true }).click()
    await expect.poll(async () => (await sm.windows({ typeId: 'editor' })).length).toBe(1)
    const editor = (await sm.windows({ typeId: 'editor' }))[0]!
    await sm.waitForReady(editor.id)
  }
  return (await sm.windows({ typeId: 'editor' }))[0]!
}

async function makeDirty(sm: StoryMakerApp, groupId: string, tabId: string, text: string): Promise<void> {
  await sm.page.locator(`[data-window-id="${groupId}"] .window-tab[data-tab-id="${tabId}"]`).click()
  const content = sm.frame(groupId).locator('.cm-content')
  await content.click()
  await content.press('End')
  await content.pressSequentially(text)
  await expect.poll(async () => (await sm.contextOf(tabId))['focus.dirty']).toBe(true)
}

test.describe('标签菜单与组关闭', () => {
  test('标签右键四项按左右是否存在启用/禁用，执行「关闭右侧」后标签正确', async ({ tmpDir }) => {
    const { root, workspace } = seed(tmpDir)
    const sm = await StoryMakerApp.launch({
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
    })
    try {
      const editor = await open(sm, root, ['a.txt', 'b.txt', 'c.txt'])
      const tab = (id: string) =>
        sm.page.locator(`[data-window-id="${editor.id}"] .window-tab[data-tab-id="${id}"]`)
      const items = sm.page.locator('.context-menu .context-item')

      // 中间那个标签：左右都有人，「关闭其他」也可用。
      await tab(editor.tabs[1]!.id).click({ button: 'right' })
      await expect(items).toHaveCount(4)
      await expect(items.nth(0)).toHaveText('关闭当前')
      await expect(items.nth(1)).toHaveText('关闭右侧')
      await expect(items.nth(2)).toHaveText('关闭左侧')
      await expect(items.nth(3)).toHaveText('关闭其他')
      await expect(items.nth(1)).toBeEnabled()
      await expect(items.nth(2)).toBeEnabled()
      await expect(items.nth(3)).toBeEnabled()

      await items.nth(1).click()
      await expect
        .poll(async () => (await sm.windowById(editor.id))!.tabs.map((item) => item.title))
        .toEqual(['a.txt', 'b.txt'])

      // 最后一个标签：右边没人。
      await tab((await sm.windowById(editor.id))!.tabs[1]!.id).click({ button: 'right' })
      await expect(items.nth(1)).toBeDisabled()
      await expect(items.nth(2)).toBeEnabled()
      await expect(items.nth(3)).toBeEnabled()

      // 第一个标签：左边没人。
      await sm.page.keyboard.press('Escape')
      await tab((await sm.windowById(editor.id))!.tabs[0]!.id).click({ button: 'right' })
      await expect(items.nth(2)).toBeDisabled()
    } finally {
      await sm.dispose()
    }
  })

  test('组里没有脏标签时直接关闭，不弹汇总框', async ({ tmpDir }) => {
    const { root, workspace } = seed(tmpDir, ['a.txt', 'b.txt'])
    const sm = await StoryMakerApp.launch({
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
    })
    try {
      const editor = await open(sm, root, ['a.txt', 'b.txt'])
      await sm.page.locator(`[data-window-id="${editor.id}"] [aria-label="关闭"]`).click()
      await expect.poll(async () => (await sm.windows()).length).toBe(1)
      expect((await sm.windows())[0]!.tabs.map((tab) => tab.typeId)).toEqual(['folder'])
    } finally {
      await sm.dispose()
    }
  })

  test('脏组的汇总框：先取消一个都不关，再选保存全部则落盘并关组', async ({ tmpDir }) => {
    const { root, workspace } = seed(tmpDir, ['a.txt', 'b.txt'])
    const sm = await StoryMakerApp.launch({
      env: { STORYMAKER_TEST_CONFIRM: '0,1' },
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
    })
    try {
      const editor = await open(sm, root, ['a.txt', 'b.txt'])
      await makeDirty(sm, editor.id, editor.tabs[0]!.id, ' first-edit')
      await makeDirty(sm, editor.id, editor.tabs[1]!.id, ' second-edit')

      // 第一次弹框返回 0（取消）：组和内容都留着。
      await sm.page.locator(`[data-window-id="${editor.id}"] [aria-label="关闭"]`).click()
      await expect.poll(async () => (await sm.windowById(editor.id))!.tabs.length).toBe(2)
      expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('# a.txt\n')

      // 第二次返回 1（保存全部并关闭）：两个文件都落盘，组消失。
      await sm.page.locator(`[data-window-id="${editor.id}"] [aria-label="关闭"]`).click()
      await expect.poll(async () => (await sm.windows()).length).toBe(1)
      expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toContain('first-edit')
      expect(fs.readFileSync(path.join(root, 'b.txt'), 'utf8')).toContain('second-edit')
    } finally {
      await sm.dispose()
    }
  })

  test('组里有不支持保存的插件：只剩两个选项，选「不保存关闭」不落盘', async ({ tmpDir }) => {
    const { root, workspace } = seed(tmpDir, ['a.txt'])
    const sm = await StoryMakerApp.launch({
      env: { STORYMAKER_TEST_CONFIRM: '1' },
      prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
    })
    try {
      const editor = await open(sm, root, ['a.txt'])
      // 把编辑器标签并进 folder 组，并把 folder 标签标记成脏：folder 没实现 window.save。
      await sm.createWindow({ typeId: 'editor', params: { filePath: path.join(root, 'a.txt') }, groupId: 'g1' })
      const group = await sm.windowById('g1')
      expect(group!.tabs.map((tab) => tab.typeId)).toEqual(['folder', 'editor'])
      await sm.page.evaluate(() => {
        const sm2 = window.__sm as unknown as {
          patchTab: (id: string, patch: { context: Record<string, unknown> }) => void
        }
        sm2.patchTab('w1', { context: { 'focus.dirty': true } })
      })
      await makeDirty(sm, 'g1', group!.tabs[1]!.id, ' unsaved')

      // 脚本给的是 1：三按钮时它是「保存全部并关闭」，两按钮时是「不保存关闭」。
      // 文件没变就说明确实只剩两个选项。
      await sm.page.locator('[data-window-id="g1"] [aria-label="关闭"]').click()
      await expect.poll(async () => (await sm.windows()).length).toBe(1)
      expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('# a.txt\n')
    } finally {
      await sm.dispose()
    }
  })
})

test('关闭 D 返回最近使用的 B，撤销和重做保持切页顺序', async ({ tmpDir }) => {
  const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt']
  const { root, workspace } = seed(tmpDir, names)
  const sm = await StoryMakerApp.launch({
    prepare: (dir) => fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(workspace)),
  })
  try {
    const editor = await open(sm, root, names)
    const [a, b, c, d] = editor.tabs.map((tab) => tab.id)
    const tab = (id: string) => sm.page.locator(`.window-tab[data-tab-id="${id}"]`)
    const active = () => expect.poll(async () => (await sm.windowById(editor.id))?.activeTabId)
    await tab(b!).click()
    await tab(d!).click()
    await tab(d!).click()
    await tab(d!).locator('.window-tab-close').click()
    await active().toBe(b)
    await sm.command('app.undo')
    await active().toBe(d)
    await sm.command('app.undo')
    await active().toBe(b)
    await sm.command('app.redo')
    await active().toBe(d)
    await sm.command('app.redo')
    await active().toBe(b)
    await sm.focusWindow(a!)
    await sm.focusWindow(c!)
    await sm.closeWindow(a!)
    await active().toBe(c)
    await sm.closeWindow(c!)
    await active().toBe(b)
  } finally {
    await sm.dispose()
  }
})
