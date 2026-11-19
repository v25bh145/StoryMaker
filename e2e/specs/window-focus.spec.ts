import fs from 'node:fs'
import path from 'node:path'
import type { WorkspaceSnapshot } from '@storymaker/manifest'
import { expect, test, StoryMakerApp } from '../support/fixtures'

/**
 * 焦点切换不能让插件 iframe 重新加载。
 *
 * 之前窗口按 z 排序渲染，焦点一变数组顺序就变，React 会把带 iframe 的节点在
 * DOM 里挪位置，而移动 iframe 会重新加载文档：插件整个界面重挂、会话状态退回
 * 建窗那一刻的快照，肉眼看到的就是「点一下窗口整屏闪一下」。
 */

function seedWorkspace(root: string): WorkspaceSnapshot {
  return {
    version: 1,
    zCounter: 1,
    focusedId: 'w1',
    windows: [
      {
        id: 'w1',
        typeId: 'folder',
        pluginId: 'folder',
        title: '文件夹',
        geometry: { x: 40, y: 40, width: 420, height: 640 },
        displayState: 'normal',
        z: 1,
        dedupeKey: null,
        sessionState: {
          stateVersion: 1,
          roots: [root],
          expanded: { [root]: true },
          selected: null,
          showHidden: false,
        },
      },
    ],
  }
}

test('folder 窗口切走再切回来，树还在', async ({ tmpDir }) => {
  const root = path.join(tmpDir, 'work')
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'a.txt'), 'a')

  const sm = await StoryMakerApp.launch({
    prepare: (dir) => {
      fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(seedWorkspace(root)), 'utf8')
    },
  })
  try {
    await sm.waitForReady('w1')
    const tree = sm.frame('w1')
    await expect(tree.locator('.toolbar-count')).toHaveText('1 个位置')

    await expect(tree.locator(`.tree-row[title="${path.join(root, 'a.txt')}"]`)).toBeVisible()

    // 点文件打开 editor，再把焦点在两个窗口之间来回切
    await tree.locator(`.tree-row[title="${path.join(root, 'a.txt')}"]`).click()
    const editor = await expect
      .poll(async () => (await sm.windows({ typeId: 'editor' }))[0], { timeout: 10_000 })
      .toBeTruthy()
      .then(async () => (await sm.windows({ typeId: 'editor' }))[0]!)
    await sm.waitForReady(editor.id)

    // 焦点切换期间不允许有任何导航：iframe 重新加载就是「整屏闪一下」的根因
    const navigations: string[] = []
    sm.page.on('framenavigated', (frame) => {
      if (frame.url().startsWith('plugin://')) navigations.push(frame.url())
    })

    await sm.page.locator(`[data-window-id="${editor.id}"] .window-titlebar`).click()
    await sm.page.locator('[data-window-id="w1"] .window-titlebar').click()

    // 重新加载过的话，这里会退回建窗时的空状态
    await expect(tree.locator(`.tree-row[title="${path.join(root, 'a.txt')}"]`)).toBeVisible()
    await expect(tree.locator('.toolbar-count')).toHaveText('1 个位置')
    expect(navigations).toEqual([])
  } finally {
    await sm.dispose()
  }
})

test('editor 窗口切走再切回来，内容与脏标记都还在', async ({ sm, tmpDir }) => {
  const file = path.join(tmpDir, 'notes.txt')
  fs.writeFileSync(file, 'hello')

  const editor = await sm.openEditor(file)
  const content = sm.frame(editor.id).locator('.cm-content')
  await content.click()
  await content.press('End')
  await content.pressSequentially(' world')
  await expect.poll(async () => (await sm.windowById(editor.id))!.title).toContain('•')

  const folder = (await sm.windows({ typeId: 'folder' }))[0]!
  await sm.page.locator(`[data-window-id="${folder.id}"] .window-titlebar`).click()
  await sm.page.locator(`[data-window-id="${editor.id}"] .window-titlebar`).click()

  await expect.poll(async () => (await sm.windowById(editor.id))!.title).toContain('•')
  await expect(await content.innerText()).toContain('world')
})
