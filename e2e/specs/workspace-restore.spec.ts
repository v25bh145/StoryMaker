import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type WorkspaceSnapshot } from '../support/fixtures'

const orderByZ = (snapshot: WorkspaceSnapshot): string[] =>
  [...snapshot.groups].sort((a, b) => a.z - b.z).map((group) => group.id)

test.describe('会话恢复', () => {
  test('重启后窗口、几何、层级、焦点和插件会话都恢复', async ({ sm, tmpDir }) => {
    const file = path.join(tmpDir, 'restore.txt')
    fs.writeFileSync(file, 'restore me\n')

    const editor = await sm.openEditor(file)
    await sm.dragWindow(editor.id, -60, 30)
    await expect.poll(async () => (await sm.windowById(editor.id))!.geometry.x).not.toBe(editor.geometry.x)

    await sm.saveNow()
    const before = await sm.snapshot()
    expect(before.groups).toHaveLength(2)

    await sm.restart()

    await expect.poll(async () => (await sm.windows()).length, { message: '重启后没有恢复出两个窗口' }).toBe(2)

    const after = await sm.snapshot()
    expect(after.groups.map((group) => group.id)).toEqual(before.groups.map((group) => group.id))
    // 组的构成也要原样恢复：标签 id 与类型按顺序一致。
    expect(after.groups.map((group) => group.tabs.map((tab) => tab.id))).toEqual(
      before.groups.map((group) => group.tabs.map((tab) => tab.id)),
    )
    expect(after.groups.map((group) => group.tabs.map((tab) => tab.typeId))).toEqual(
      before.groups.map((group) => group.tabs.map((tab) => tab.typeId)),
    )
    // 焦点窗口恢复时会被重新抬到最上层，所以只断言相对层级（叠放顺序）不变。
    expect(orderByZ(after)).toEqual(orderByZ(before))
    expect(after.focusedId).toBe(before.focusedId)

    for (const group of after.groups) {
      const original = before.groups.find((item) => item.id === group.id)!
      expect(group.geometry).toEqual(original.geometry)
      expect(group.displayState).toBe(original.displayState)
    }

    const restored = (await sm.windows({ typeId: 'editor' }))[0]!
    await sm.waitForReady(restored.id)
    expect(restored.tabs[0]!.dedupeKey).toBe(`file:${fs.realpathSync(file)}`)
    // editor 的会话状态（filePath）要回到 iframe 里：标题是 UI 自己按文件名 setTitle 的
    await expect.poll(async () => (await sm.activeTab(restored.id))!.title).toContain('restore')
  })
})
