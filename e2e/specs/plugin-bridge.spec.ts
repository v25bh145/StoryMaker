import fs from 'node:fs'
import path from 'node:path'
import { expect, test, StoryMakerApp, type WorkspaceSnapshot } from '../support/fixtures'

/** 预置一个以 `root` 为根的 folder 窗口，用来测「folder 里点文件 → 开 editor」。 */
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
        sessionState: { stateVersion: 1, roots: [root], expanded: { [root]: true }, selected: null, showHidden: false },
      },
    ],
  }
}

test.describe('插件桥', () => {
  test('在 folder 树里点文件 → 经总线让主进程开 editor 窗口', async ({ tmpDir }) => {
    const file = path.join(tmpDir, 'bridge.md')
    fs.writeFileSync(file, '# bridge\n')
    const realFile = fs.realpathSync(file)

    const sm = await StoryMakerApp.launch({ prepare: (userDataDir) => {
      fs.writeFileSync(path.join(userDataDir, 'workspace.json'), JSON.stringify(seedWorkspace(tmpDir)), 'utf8')
    } })
    try {
      const frame = sm.frame('w1')
      await expect(frame.getByTitle(file, { exact: true })).toBeVisible()
      await frame.getByTitle(file, { exact: true }).click()

      await expect
        .poll(async () => (await sm.windows({ typeId: 'editor' })).length, { message: 'folder 没有开出 editor 窗口' })
        .toBe(1)

      const [editor] = await sm.windows({ typeId: 'editor' })
      expect(editor.pluginId).toBe('editor')
      expect(editor.dedupeKey).toBe(`file:${realFile}`)
      expect(editor.focused).toBe(true)

      await expect.poll(async () => (await sm.windowById(editor.id))!.ready).toBe(true)
      await expect
        .poll(async () => (await sm.windowById(editor.id))!.title, { message: 'editor 没有加载到这个文件' })
        .toContain('bridge')
    } finally {
      await sm.dispose()
    }
  })
})
