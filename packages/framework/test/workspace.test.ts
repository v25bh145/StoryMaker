import { describe, expect, it } from 'vitest'
import {
  buildWorkspace,
  checkSessionState,
  createEmptyWorkspace,
  parseWorkspace,
  serializeWorkspace,
} from '@storymaker/framework'
import type { WindowRecord } from '@storymaker/manifest'

const record = (id: string, z: number, extra: Partial<WindowRecord> = {}): WindowRecord => ({
  id,
  typeId: 'folder',
  pluginId: 'folder',
  title: '文件夹',
  geometry: { x: 10, y: 20, width: 300, height: 200 },
  displayState: 'normal',
  z,
  focused: false,
  ready: true,
  minSize: { width: 220, height: 140 },
  resizable: true,
  sessionState: { root: '/tmp' },
  context: {},
  ...extra,
})

describe('workspace 持久化', () => {
  it('空快照带版本号', () => {
    expect(createEmptyWorkspace()).toEqual({ version: 1, zCounter: 0, focusedId: null, windows: [] })
  })

  it('写出再解析后内容一致', () => {
    const workspace = buildWorkspace([record('w1', 1), record('w2', 2, { displayState: 'maximized' })], 'w2', 2)
    const parsed = parseWorkspace(serializeWorkspace(workspace))
    expect(parsed.ok).toBe(true)
    expect(parsed.workspace).toEqual(workspace)
  })

  it('JSON 损坏时报告错误', () => {
    expect(parseWorkspace('{oops')).toMatchObject({ ok: false })
  })

  it('拒绝比当前版本新的 workspace', () => {
    const result = parseWorkspace({ version: 99, zCounter: 0, focusedId: null, windows: [] })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('版本')
  })

  it('焦点窗口不存在时置空，zCounter 按最大 z 修正', () => {
    const result = parseWorkspace({
      version: 1,
      zCounter: 0,
      focusedId: 'missing',
      windows: [
        {
          id: 'w1',
          typeId: 'folder',
          pluginId: 'folder',
          title: 'A',
          geometry: { x: 0, y: 0, width: 300, height: 200 },
          displayState: 'normal',
          z: 7,
          dedupeKey: null,
          sessionState: null,
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(result.workspace!.focusedId).toBeNull()
    expect(result.workspace!.zCounter).toBe(7)
    expect(result.workspace!.windows[0]!.dedupeKey).toBeNull()
  })

  it('超过 256KB 的会话状态在解析时被拒绝', () => {
    const big = 'x'.repeat(256 * 1024 + 1)
    const result = parseWorkspace({
      version: 1,
      zCounter: 1,
      focusedId: null,
      windows: [
        {
          id: 'w1',
          typeId: 'folder',
          pluginId: 'folder',
          title: 'A',
          geometry: { x: 0, y: 0, width: 300, height: 200 },
          displayState: 'normal',
          z: 1,
          dedupeKey: null,
          sessionState: { big },
        },
      ],
    })
    expect(result.ok).toBe(false)
  })

  it('checkSessionState 返回可落盘的值', () => {
    expect(checkSessionState(undefined)).toEqual({ ok: true, value: null })
    expect(checkSessionState({ a: 1 })).toEqual({ ok: true, value: { a: 1 } })
    expect(checkSessionState('x'.repeat(256 * 1024 + 1)).ok).toBe(false)
  })
})
