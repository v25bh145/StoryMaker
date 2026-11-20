import { describe, expect, it } from 'vitest'
import {
  buildWorkspace,
  checkSessionState,
  createEmptyWorkspace,
  parseWorkspace,
  serializeWorkspace,
} from '@storymaker/framework'
import type { GroupRecord, TabRecord } from '@storymaker/manifest'

const tab = (id: string, extra: Partial<TabRecord> = {}): TabRecord => ({
  id,
  typeId: 'folder',
  pluginId: 'folder',
  title: '文件夹',
  minSize: { width: 220, height: 140 },
  resizable: true,
  sessionState: { root: '/tmp' },
  context: {},
  ...extra,
})

const group = (id: string, z: number, tabs: TabRecord[], extra: Partial<GroupRecord> = {}): GroupRecord => ({
  id,
  geometry: { x: 10, y: 20, width: 300, height: 200 },
  displayState: 'normal',
  z,
  activeTabId: tabs[0]!.id,
  tabs,
  ...extra,
})

describe('workspace 持久化', () => {
  it('空快照带版本 2 与空的 preset 列表', () => {
    expect(createEmptyWorkspace()).toEqual({
      version: 2,
      zCounter: 0,
      focusedId: null,
      groups: [],
      presets: [],
    })
  })

  it('写出再解析后内容一致', () => {
    const workspace = buildWorkspace(
      [group('g1', 1, [tab('w1')]), group('g2', 2, [tab('w2')], { displayState: 'maximized' })],
      'g2',
      2,
    )
    const parsed = parseWorkspace(serializeWorkspace(workspace))
    expect(parsed.ok).toBe(true)
    expect(parsed.workspace).toEqual(workspace)
  })

  it('桌面尺寸跟工作区一起存，恢复时按比例搬布局', () => {
    const workspace = buildWorkspace(
      [group('g1', 1, [tab('w1')])],
      'g1',
      1,
      new Date('2026-01-01T00:00:00.000Z'),
      [],
      { width: 1600, height: 1000 },
    )
    expect(workspace.desktop).toEqual({ width: 1600, height: 1000 })
    const parsed = parseWorkspace(serializeWorkspace(workspace))
    expect(parsed.ok).toBe(true)
    expect(parsed.workspace!.desktop).toEqual({ width: 1600, height: 1000 })
  })

  it('旧文件没有 desktop、或 desktop 非法时照常解析', () => {
    const workspace = buildWorkspace([group('g1', 1, [tab('w1')])], 'g1', 1)
    expect(workspace.desktop).toBeUndefined()
    const parsed = parseWorkspace(
      JSON.stringify({ ...workspace, desktop: { width: 0, height: 'tall' } }),
    )
    expect(parsed.ok).toBe(true)
    expect(parsed.workspace!.desktop).toBeUndefined()
  })

  it('一个组里能存多个标签，活跃标签跟着走', () => {
    const workspace = buildWorkspace(
      [
        group('g1', 1, [tab('w1'), tab('w2', { title: 'b.txt', dedupeKey: 'file:/tmp/b.txt' })], {
          activeTabId: 'w2',
        }),
      ],
      'g1',
      1,
    )
    const parsed = parseWorkspace(serializeWorkspace(workspace))
    expect(parsed.ok).toBe(true)
    expect(parsed.workspace!.groups[0]!.tabs.map((item) => item.id)).toEqual(['w1', 'w2'])
    expect(parsed.workspace!.groups[0]!.activeTabId).toBe('w2')
  })

  it('JSON 损坏时报告错误', () => {
    expect(parseWorkspace('{oops')).toMatchObject({ ok: false })
  })

  it('拒绝比当前版本新的 workspace', () => {
    const result = parseWorkspace({ version: 99, zCounter: 0, focusedId: null, groups: [] })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('版本')
  })

  it('焦点组不存在时置空，zCounter 按最大 z 修正', () => {
    const result = parseWorkspace({
      version: 2,
      zCounter: 0,
      focusedId: 'missing',
      groups: [
        {
          id: 'g1',
          geometry: { x: 0, y: 0, width: 300, height: 200 },
          displayState: 'normal',
          z: 7,
          activeTabId: 'w1',
          tabs: [
            {
              id: 'w1',
              typeId: 'folder',
              pluginId: 'folder',
              title: 'A',
              dedupeKey: null,
              sessionState: null,
            },
          ],
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(result.workspace!.focusedId).toBeNull()
    expect(result.workspace!.zCounter).toBe(7)
    expect(result.workspace!.groups[0]!.tabs[0]!.dedupeKey).toBeNull()
  })

  it('活跃标签指向不存在的标签时回落到第一个', () => {
    const result = parseWorkspace({
      version: 2,
      zCounter: 1,
      focusedId: 'g1',
      groups: [
        {
          id: 'g1',
          geometry: { x: 0, y: 0, width: 300, height: 200 },
          displayState: 'normal',
          z: 1,
          activeTabId: 'nope',
          tabs: [
            {
              id: 'w1',
              typeId: 'folder',
              pluginId: 'folder',
              title: 'A',
              dedupeKey: null,
              sessionState: null,
            },
          ],
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(result.workspace!.groups[0]!.activeTabId).toBe('w1')
  })

  it('v1 的扁平窗口迁移成单标签组，标签 id 与端点地址保持不变', () => {
    const result = parseWorkspace({
      version: 1,
      zCounter: 9,
      focusedId: 'w2',
      windows: [
        {
          id: 'w1',
          typeId: 'folder',
          pluginId: 'folder',
          title: 'A',
          geometry: { x: 0, y: 0, width: 300, height: 200 },
          displayState: 'normal',
          z: 2,
          dedupeKey: null,
          sessionState: { roots: ['/tmp'] },
        },
        {
          id: 'w2',
          typeId: 'editor',
          pluginId: 'editor',
          title: 'B',
          geometry: { x: 40, y: 40, width: 400, height: 300 },
          displayState: 'maximized',
          z: 5,
          dedupeKey: 'file:/tmp/b.txt',
          sessionState: null,
          restoreGeometry: { x: 40, y: 40, width: 400, height: 300 },
        },
      ],
    })
    expect(result.ok).toBe(true)
    const workspace = result.workspace!
    expect(workspace.version).toBe(2)
    expect(workspace.groups.map((item) => item.id)).toEqual(['g1', 'g2'])
    expect(workspace.groups.map((item) => item.tabs[0]!.id)).toEqual(['w1', 'w2'])
    // v1 的 focusedId 是窗口 id，迁移后要落到它所在的组。
    expect(workspace.focusedId).toBe('g2')
    expect(workspace.groups[1]!.displayState).toBe('maximized')
    expect(workspace.zCounter).toBe(9)
  })

  it('超过 256KB 的会话状态在解析时被拒绝', () => {
    const big = 'x'.repeat(256 * 1024 + 1)
    const result = parseWorkspace({
      version: 2,
      zCounter: 1,
      focusedId: null,
      groups: [
        {
          id: 'g1',
          geometry: { x: 0, y: 0, width: 300, height: 200 },
          displayState: 'normal',
          z: 1,
          activeTabId: 'w1',
          tabs: [
            {
              id: 'w1',
              typeId: 'folder',
              pluginId: 'folder',
              title: 'A',
              dedupeKey: null,
              sessionState: { big },
            },
          ],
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

  it('预设跟工作区一起序列化，解析后原样回来', () => {
    const groups = [group('g1', 1, [tab('w1')])]
    const preset = {
      id: 'p1',
      name: '布局 1',
      savedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      focusedId: 'g1',
      zCounter: 1,
      groups: buildWorkspace(groups, 'g1', 1).groups,
    }
    const snapshot = buildWorkspace(groups, 'g1', 1, new Date('2026-01-01T00:00:00.000Z'), [preset])
    const parsed = parseWorkspace(serializeWorkspace(snapshot))
    expect(parsed.ok).toBe(true)
    expect(parsed.workspace).toBeDefined()
    const workspace = parsed.workspace!
    expect(workspace.presets).toHaveLength(1)
    expect(workspace.presets[0]).toMatchObject({ id: 'p1', name: '布局 1', focusedId: 'g1' })
    expect(workspace.presets[0]!.groups[0]!.tabs.map((item) => item.id)).toEqual(['w1'])
  })
})
