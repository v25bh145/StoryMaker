import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../support/fixtures'

test.describe('窗口生命周期', () => {
  test('启动时只打开一个 folder 窗口并聚焦，会话最终落到 workspace.json', async ({ sm }) => {
    const windows = await sm.windows()
    expect(windows).toHaveLength(1)

    const [folder] = windows
    expect(folder.typeId).toBe('folder')
    expect(folder.pluginId).toBe('folder')
    expect(folder.focused).toBe(true)
    expect(folder.displayState).toBe('normal')
    expect(folder.geometry.width).toBeGreaterThanOrEqual(260)
    expect(folder.geometry.height).toBeGreaterThanOrEqual(300)

    await sm.saveNow()
    const persisted = sm.readWorkspace()
    expect(persisted).not.toBeNull()
    expect(persisted!.windows.map((window) => window.id)).toEqual([folder.id])
    expect(persisted!.focusedId).toBe(folder.id)
  })

  test('关掉聚焦窗口后焦点回退到剩下的窗口', async ({ sm, tmpDir }) => {
    const file = path.join(tmpDir, 'note.md')
    fs.writeFileSync(file, '# hello\n')

    const editor = await sm.openEditor(file)
    expect(editor.focused).toBe(true)
    expect(await sm.windows()).toHaveLength(2)

    await sm.closeWindow(editor.id)

    const windows = await sm.windows()
    expect(windows).toHaveLength(1)
    expect(windows[0].typeId).toBe('folder')
    expect(windows[0].focused).toBe(true)

    const snapshot = await sm.snapshot()
    expect(snapshot.windows).toHaveLength(1)
    expect(snapshot.focusedId).toBe(windows[0].id)

    await sm.saveNow()
    expect(sm.readWorkspace()!.windows).toHaveLength(1)
  })
})
