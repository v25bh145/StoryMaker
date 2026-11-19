import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'

test.describe('组与标签', () => {
  test('window.create 带 groupId 时并入该组，window.query 按组返回有序标签', async ({ sm, tmpDir }) => {
    const file = path.join(tmpDir, 'grouped.txt')
    fs.writeFileSync(file, '# grouped\n')

    const [folder] = await sm.windows()
    expect(folder!.tabs).toHaveLength(1)

    const { id, tabId } = await sm.createWindow({ typeId: 'editor', params: { filePath: file }, groupId: folder!.id })
    expect(id).toBe(folder!.id)
    await sm.waitForReady(id)

    const groups = await sm.windows()
    expect(groups).toHaveLength(1)
    expect(groups[0]!.tabs.map((tab) => tab.typeId)).toEqual(['folder', 'editor'])
    // 新并入的标签成为活跃标签，端点仍以标签为单位。
    expect(groups[0]!.activeTabId).toBe(tabId)
    expect(groups[0]!.tabs[1]!.id).toBe(tabId)
    expect(groups[0]!.focused).toBe(true)

    const snapshot = await sm.snapshot()
    expect(snapshot.groups[0]!.tabs.map((tab) => tab.id)).toEqual(groups[0]!.tabs.map((tab) => tab.id))
    expect(snapshot.focusedId).toBe(folder!.id)

    // 按标签关闭：组留下，活跃标签回落到剩下的那个。
    await sm.closeWindow(tabId)
    const left = await sm.windows()
    expect(left).toHaveLength(1)
    expect(left[0]!.tabs.map((tab) => tab.typeId)).toEqual(['folder'])
    expect(left[0]!.activeTabId).toBe(left[0]!.tabs[0]!.id)

    // folder 标签的端点没有跟着组一起被注销。
    const entries = await sm.request<unknown[]>('plugin:folder', 'folder.readDir', { path: tmpDir })
    expect(entries).toHaveLength(1)
  })

  test('window.query 按 z 升序，window.get 能用标签 id 找回所在组', async ({ sm, tmpDir }) => {
    const file = path.join(tmpDir, 'second.txt')
    fs.writeFileSync(file, '# second\n')

    const editor = await sm.openEditor(file)
    await sm.focusWindow((await sm.windows())[0]!.id)

    const groups = await sm.windows()
    expect(groups).toHaveLength(2)
    const zs = groups.map((group) => group.z)
    expect([...zs].sort((a, b) => a - b)).toEqual(zs)

    const byTab = await sm.windowById(editor.tabs[0]!.id)
    expect(byTab!.id).toBe(editor.id)
    expect(byTab!.tabs[0]!.id).toBe(editor.tabs[0]!.id)
  })
})
