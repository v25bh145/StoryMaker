import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type WorkspaceSnapshot } from '../support/fixtures'

const orderByZ = (snapshot: WorkspaceSnapshot): string[] =>
  [...snapshot.windows].sort((a, b) => a.z - b.z).map((window) => window.id)

test.describe('会话恢复', () => {
  test('重启后窗口、几何、层级、焦点和插件会话都恢复', async ({ sm, tmpDir }) => {
    const file = path.join(tmpDir, 'restore.md')
    fs.writeFileSync(file, 'restore me\n')

    const editor = await sm.openEditor(file)
    await sm.dragWindow(editor.id, -60, 30)
    await expect.poll(async () => (await sm.windowById(editor.id))!.geometry.x).not.toBe(editor.geometry.x)

    await sm.saveNow()
    const before = await sm.snapshot()
    expect(before.windows).toHaveLength(2)

    await sm.restart()

    await expect.poll(async () => (await sm.windows()).length, { message: '重启后没有恢复出两个窗口' }).toBe(2)

    const after = await sm.snapshot()
    expect(after.windows.map((window) => window.id)).toEqual(before.windows.map((window) => window.id))
    expect(after.windows.map((window) => window.typeId)).toEqual(before.windows.map((window) => window.typeId))
    // 焦点窗口恢复时会被重新抬到最上层，所以只断言相对层级（叠放顺序）不变。
    expect(orderByZ(after)).toEqual(orderByZ(before))
    expect(after.focusedId).toBe(before.focusedId)

    for (const window of after.windows) {
      const original = before.windows.find((item) => item.id === window.id)!
      expect(window.geometry).toEqual(original.geometry)
      expect(window.displayState).toBe(original.displayState)
    }

    const restored = (await sm.windows({ typeId: 'editor' }))[0]
    const ready = await sm.waitForReady(restored.id)
    expect(ready.dedupeKey).toBe(`file:${file}`)
    // editor 的会话状态（filePath）要回到 iframe 里：标题是 UI 自己按文件名 setTitle 的
    await expect.poll(async () => (await sm.windowById(restored.id))!.title).toContain('restore')
  })
})
