import fs from 'node:fs'
import path from 'node:path'
import type { FrameLocator } from '@playwright/test'
import { expect, test, StoryMakerApp, type WorkspaceSnapshot } from '../support/fixtures'

/** 预置一个 folder 窗口，roots 可以给多个。 */
function seedWorkspace(roots: string[], expanded: Record<string, boolean> = {}): WorkspaceSnapshot {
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
        sessionState: { stateVersion: 1, roots, expanded, selected: null, showHidden: false },
      },
    ],
  }
}

/** folder 树里的一行。状态栏 .status-path 也有同样的 title，所以要限定在 .tree-row 上。 */
function row(frame: FrameLocator, target: string) {
  return frame.locator(`.tree-row[title="${target}"]`)
}

/** 根目录行尾的 ×：默认 visibility:hidden，hover 之后才出现。 */
async function removeRoot(frame: FrameLocator, target: string): Promise<void> {
  const rootRow = row(frame, target)
  await rootRow.hover()
  await rootRow.locator('.row-close').click()
}

async function launchWithFolders(folders: string[]): Promise<StoryMakerApp> {
  return StoryMakerApp.launch({
    env: folders.length > 0 ? { STORYMAKER_TEST_FOLDERS: folders.join(path.delimiter) } : {},
  })
}

test.describe('folder 根目录', () => {
  test('反复添加文件夹：每次点击都过一遍原生选择器，重复的不会出现两次', async ({ tmpDir }) => {
    const a = path.join(tmpDir, 'a')
    const b = path.join(tmpDir, 'b')
    const c = path.join(tmpDir, 'c')
    fs.mkdirSync(path.join(a, 'a-sub'), { recursive: true })
    fs.mkdirSync(b)
    fs.writeFileSync(path.join(b, 'b.txt'), 'b')
    fs.mkdirSync(c)

    const sm = await launchWithFolders([a, b, c])
    try {
      const [folder] = await sm.windows({ typeId: 'folder' })
      await sm.waitForReady(folder!.id)
      const frame = sm.frame(folder!.id)

      const count = frame.locator('.toolbar-count')
      const add = frame.locator('.toolbar .tool-button').nth(0)
      const rootRows = frame.locator('.tree-row.root')

      await expect(count).toHaveText('0 个位置')

      await add.click()
      await expect(count).toHaveText('1 个位置')
      await expect(row(frame, a)).toBeVisible()
      // 新根目录默认展开，第一层子项跟着渲染出来
      await expect(frame.getByText('a-sub')).toBeVisible()

      await add.click()
      await expect(count).toHaveText('2 个位置')
      await expect(frame.getByText('b.txt')).toBeVisible()

      await add.click()
      await expect(count).toHaveText('3 个位置')
      await expect(frame.getByText('空文件夹')).toBeVisible()

      // 第四次点到的是 a（选择器循环取用），UI 去重后仍然是 3 个
      await add.click()
      await expect(count).toHaveText('3 个位置')
      await expect(rootRows).toHaveCount(3)

      // 删掉 b 再加一次：这次拿到的又是 b，说明每一下点击都真的往返过 main
      await removeRoot(frame, b)
      await expect(count).toHaveText('2 个位置')
      await add.click()
      await expect(count).toHaveText('3 个位置')
      await expect(row(frame, b)).toBeVisible()

      // 会话状态由 UI 防抖回写：轮询到插件把 roots 报上来为止
      await expect
        .poll(async () => {
          const view = (await sm.snapshot()).windows.find((w) => w.id === folder!.id)
          const state = view?.sessionState as { roots?: string[] } | null | undefined
          return state?.roots ?? null
        })
        .toEqual([a, c, b])
    } finally {
      await sm.dispose()
    }
  })

  test('反复移除根目录：删到空状态后还能重新加回来', async ({ tmpDir }) => {
    const a = path.join(tmpDir, 'a')
    const b = path.join(tmpDir, 'b')
    const c = path.join(tmpDir, 'c')
    for (const dir of [a, b, c]) fs.mkdirSync(dir)

    const sm = await StoryMakerApp.launch({
      env: { STORYMAKER_TEST_FOLDERS: a },
      prepare: (userDataDir) => {
        fs.writeFileSync(
          path.join(userDataDir, 'workspace.json'),
          JSON.stringify(seedWorkspace([a, b, c])),
          'utf8',
        )
      },
    })
    try {
      const frame = sm.frame('w1')
      await sm.waitForReady('w1')
      const count = frame.locator('.toolbar-count')

      await expect(count).toHaveText('3 个位置')
      await removeRoot(frame, c)
      await expect(count).toHaveText('2 个位置')
      await removeRoot(frame, b)
      await expect(count).toHaveText('1 个位置')
      await removeRoot(frame, a)
      await expect(count).toHaveText('0 个位置')
      await expect(frame.getByText('还没有添加文件夹')).toBeVisible()

      // 空状态下也能从空态里的按钮加回来
      await frame.locator('.empty .tool-button').click()
      await expect(count).toHaveText('1 个位置')
      await expect(row(frame, a)).toBeVisible()

      await expect
        .poll(async () => {
          const state = (await sm.snapshot()).windows[0]!.sessionState as { roots?: string[] }
          return state.roots
        })
        .toEqual([a])
      await sm.saveNow()
      const saved = await sm.readWorkspace()
      const state = saved!.windows[0]!.sessionState as { roots?: string[] }
      expect(state.roots).toEqual([a])
    } finally {
      await sm.dispose()
    }
  })

  test('反复勾选文件夹：选择与展开交替，展开状态进会话', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'work')
    const d1 = path.join(root, 'd1')
    fs.mkdirSync(d1, { recursive: true })
    fs.writeFileSync(path.join(root, 'f.txt'), 'f')
    fs.writeFileSync(path.join(d1, 'g.txt'), 'g')

    const sm = await StoryMakerApp.launch({
      prepare: (userDataDir) => {
        fs.writeFileSync(
          path.join(userDataDir, 'workspace.json'),
          JSON.stringify(seedWorkspace([root], { [root]: true })),
          'utf8',
        )
      },
    })
    try {
      const frame = sm.frame('w1')
      await sm.waitForReady('w1')

      const rootRow = row(frame, root)
      const childRows = frame.locator('.tree-row:not(.root)')
      const selected = frame.locator('.tree-row.selected')

      // 根目录展开 → 收起 循环三次：子行跟着出现/消失，选中项始终是它
      for (let round = 0; round < 3; round += 1) {
        await rootRow.click()
        await expect(childRows).toHaveCount(0)
        await expect(selected).toHaveCount(1)
        await expect(rootRow).toHaveClass(/selected/)
        await rootRow.click()
        await expect(childRows).toHaveCount(2)
        await expect(rootRow).toHaveClass(/selected/)
      }

      // 子文件夹展开/收起 三次：只有它展开时孙项才出现
      const dir = row(frame, d1)
      for (let round = 0; round < 3; round += 1) {
        await dir.click()
        await expect(childRows).toHaveCount(3)
        await expect(frame.getByText('g.txt')).toBeVisible()
        await dir.click()
        await expect(childRows).toHaveCount(2)
        await expect(frame.getByText('g.txt')).toBeHidden()
      }
      await dir.click()
      await expect(childRows).toHaveCount(3)
      await expect(selected).toHaveCount(1)
      await expect(dir).toHaveClass(/selected/)

      await expect
        .poll(async () => {
          const state = (await sm.snapshot()).windows[0]!.sessionState as {
            expanded?: Record<string, boolean>
          }
          return state.expanded?.[d1]
        })
        .toBe(true)
      await sm.saveNow()
      const saved = await sm.readWorkspace()
      const state = saved!.windows[0]!.sessionState as {
        expanded?: Record<string, boolean>
        selected?: string | null
      }
      expect(state.expanded?.[root]).toBe(true)
      expect(state.expanded?.[d1]).toBe(true)
      expect(state.selected).toBe(d1)
    } finally {
      await sm.dispose()
    }
  })

  test('反复切换显示隐藏文件：👁 开关来回拨，隐藏项跟着出现/消失', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'hidden-work')
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, 'visible.txt'), 'v')
    fs.writeFileSync(path.join(root, '.hidden.txt'), 'h')

    const sm = await StoryMakerApp.launch({
      prepare: (userDataDir) => {
        fs.writeFileSync(
          path.join(userDataDir, 'workspace.json'),
          JSON.stringify(seedWorkspace([root])),
          'utf8',
        )
      },
    })
    try {
      const frame = sm.frame('w1')
      await sm.waitForReady('w1')

      const eye = frame.locator('.toolbar .tool-button').nth(2)
      const childRows = frame.locator('.tree-row:not(.root)')

      await expect(childRows).toHaveCount(1)
      await expect(frame.getByText('visible.txt')).toBeVisible()

      for (let round = 0; round < 3; round += 1) {
        await eye.click()
        await expect(eye).toHaveClass(/active/)
        await expect(childRows).toHaveCount(2)
        await expect(frame.getByText('.hidden.txt')).toBeVisible()

        await eye.click()
        await expect(eye).not.toHaveClass(/active/)
        await expect(childRows).toHaveCount(1)
        await expect(frame.getByText('.hidden.txt')).toBeHidden()
      }

      await expect
        .poll(async () => {
          const state = (await sm.snapshot()).windows[0]!.sessionState as { showHidden?: boolean }
          return state.showHidden
        })
        .toBe(false)
    } finally {
      await sm.dispose()
    }
  })

  test('展开/折叠图标是实心三角，方向跟着展开状态', async ({ tmpDir }) => {
    const root = path.join(tmpDir, 'tri')
    fs.mkdirSync(path.join(root, 'd1'), { recursive: true })

    const sm = await StoryMakerApp.launch({
      prepare: (userDataDir) => {
        fs.writeFileSync(
          path.join(userDataDir, 'workspace.json'),
          JSON.stringify(seedWorkspace([root], { [root]: false })),
          'utf8',
        )
      },
    })
    try {
      const frame = sm.frame('w1')
      await sm.waitForReady('w1')

      const rootRow = row(frame, root)
      await expect(rootRow).toBeVisible()
      const chevron = rootRow.locator('.chevron')

      // 收起：伪元素画的是指右实心三角（左 8px、上下各 5px 的边框）
      const triangle = () =>
        chevron.evaluate((element) => {
          const style = getComputedStyle(element, '::before')
          return {
            left: style.borderLeftWidth,
            top: style.borderTopWidth,
            bottom: style.borderBottomWidth,
            topColor: style.borderTopColor,
            leftColor: style.borderLeftColor,
          }
        })
      const collapsed = await triangle()
      expect(collapsed).toMatchObject({ left: '9px', top: '6px', bottom: '6px' })
      // 竖边有颜色、上下透明 → 指右
      expect(collapsed.topColor).toBe('rgba(0, 0, 0, 0)')
      expect(collapsed.leftColor).not.toBe('rgba(0, 0, 0, 0)')

      // 展开：换成指下的实心三角（上 6px、左右各 5px）
      await rootRow.click()
      await expect(chevron).toHaveClass(/open/)
      const expanded = await triangle()
      expect(expanded).toMatchObject({ top: '7px', left: '6px' })
      expect(expanded.topColor).not.toBe('rgba(0, 0, 0, 0)')

      // 折叠回去后方向还原
      await rootRow.click()
      await expect(chevron).not.toHaveClass(/open/)
      expect(await triangle()).toMatchObject({ left: '9px', top: '6px' })
    } finally {
      await sm.dispose()
    }
  })
})
