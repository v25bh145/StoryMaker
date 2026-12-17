import { describe, expect, it } from 'vitest'
import { resolveCreateTarget } from '@storymaker/framework'
import type { RoutingGroup } from '@storymaker/framework'

const folderGroup: RoutingGroup = { id: 'g1', tabs: [{ id: 'w1', typeId: 'folder' }] }
const editorGroups: RoutingGroup[] = [
  { id: 'g1', tabs: [{ id: 'w1', typeId: 'folder' }] },
  {
    id: 'g2',
    tabs: [
      { id: 'w2', typeId: 'editor', dedupeKey: 'file:/tmp/a.txt' },
      { id: 'w3', typeId: 'editor', dedupeKey: 'file:/tmp/b.txt' },
    ],
  },
]

describe('创建路由 resolveCreateTarget', () => {
  it('单例类型已存在时只激活已有标签', () => {
    const target = resolveCreateTarget({ typeId: 'folder', singleton: true }, [folderGroup])
    expect(target).toEqual({ kind: 'tab', groupId: 'g1', tabId: 'w1' })
  })

  it('同 dedupeKey 已存在时激活已有标签，不再开一个', () => {
    const target = resolveCreateTarget(
      { typeId: 'editor', singleton: false, dedupeKey: 'file:/tmp/b.txt' },
      editorGroups,
    )
    expect(target).toEqual({ kind: 'tab', groupId: 'g2', tabId: 'w3' })
  })

  it('指定了存在的组就追加到该组', () => {
    const target = resolveCreateTarget(
      { typeId: 'editor', singleton: false, dedupeKey: 'file:/tmp/c.txt', groupId: 'g1' },
      editorGroups,
    )
    expect(target).toEqual({ kind: 'group', groupId: 'g1' })
  })

  it('最近访问的同类标签所在组优先于打开者所在组', () => {
    const groups: RoutingGroup[] = [
      { id: 'g1', tabs: [{ id: 'w1', typeId: 'folder' }] },
      {
        id: 'g2',
        tabs: [
          { id: 'w2', typeId: 'editor', dedupeKey: 'file:/tmp/a.txt', activity: 12 },
          { id: 'w3', typeId: 'editor', dedupeKey: 'file:/tmp/b.txt' },
        ],
      },
      { id: 'g5', tabs: [{ id: 'w9', typeId: 'editor', dedupeKey: 'file:/tmp/z.txt', activity: 5 }] },
    ]
    const target = resolveCreateTarget(
      { typeId: 'editor', singleton: false, dedupeKey: 'file:/tmp/c.txt', openerGroupId: 'g1' },
      groups,
    )
    expect(target).toEqual({ kind: 'group', groupId: 'g2' })
  })

  it('首个同类标签在打开者所在组打开', () => {
    const target = resolveCreateTarget({ typeId: 'story-graph', singleton: false, openerGroupId: 'g1' }, [folderGroup])
    expect(target).toEqual({ kind: 'group', groupId: 'g1' })
  })

  it('指定的组不存在、也没有同类型组时另起一组', () => {
    const target = resolveCreateTarget(
      { typeId: 'editor', singleton: false, dedupeKey: 'file:/tmp/c.txt', groupId: 'g9' },
      [folderGroup],
    )
    expect(target).toEqual({ kind: 'new' })
  })
})
