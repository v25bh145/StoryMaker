import fs from 'node:fs'
import path from 'node:path'
import { expect, folderWorkspace, test, StoryMakerApp } from '../support/fixtures'

/** 预置一个以 `root` 为根的 folder 窗口，用来测「folder 里点文件 → 开 editor」。 */
function seedWorkspace(root: string) {
  return folderWorkspace({ roots: [root] })
}

test.describe('插件桥', () => {
  test('在 folder 树里点文件 → 经总线让主进程开 editor 窗口', async ({ tmpDir }) => {
    const file = path.join(tmpDir, 'bridge.txt')
    fs.writeFileSync(file, '# bridge\n')
    const realFile = fs.realpathSync(file)

    const sm = await StoryMakerApp.launch({ prepare: (userDataDir) => {
      fs.writeFileSync(path.join(userDataDir, 'workspace.json'), JSON.stringify(seedWorkspace(tmpDir)), 'utf8')
    } })
    try {
      const frame = sm.frame('g1')
      await expect(frame.getByTitle(file, { exact: true })).toBeVisible()
      await frame.getByTitle(file, { exact: true }).click()

      await expect
        .poll(async () => (await sm.windows({ typeId: 'editor' })).length, { message: 'folder 没有开出 editor 窗口' })
        .toBe(1)

      const [editor] = await sm.windows({ typeId: 'editor' })
      const editorTab = editor!.tabs[0]!
      expect(editorTab.pluginId).toBe('editor')
      expect(editorTab.dedupeKey).toBe(`file:${realFile}`)
      expect(editor!.focused).toBe(true)

      await sm.waitForReady(editor!.id)
      await expect
        .poll(async () => (await sm.activeTab(editor!.id))!.title, { message: 'editor 没有加载到这个文件' })
        .toContain('bridge')
    } finally {
      await sm.dispose()
    }
  })
})
