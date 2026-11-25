import { describe, expect, it } from 'vitest'
import { hitTestEdgeAt, visibleGraph, type GraphPayload } from '../ui/graph/model'

const payload: GraphPayload = {
  nodes: [
    { id: 'draft:1', type: 'draft', label: '草稿' },
    { id: 'episode:1', type: 'episode', label: '第一章' },
    { id: 'scene:1', type: 'scene', label: '场一' },
    { id: 'shot:1', type: 'shot', label: '镜一' },
    { id: 'beat:1', type: 'beat', label: '拍一' },
  ],
  edges: [
    { id: 'e1', type: 'episode_draft', source: 'episode:1', target: 'draft:1', directed: true },
    { id: 'e2', type: 'scene_episode', source: 'scene:1', target: 'episode:1', directed: true },
    { id: 'e3', type: 'shot_scene', source: 'shot:1', target: 'scene:1', directed: true },
    { id: 'e4', type: 'beat_scene', source: 'beat:1', target: 'scene:1' },
  ],
  counts: { byType: {}, byEdgeType: {}, totalNodes: 5, totalEdges: 4 },
}

describe('visibleGraph', () => {
  it('hides shots by default and drops edges touching them', () => {
    const visible = visibleGraph(payload, new Set(), false)
    expect(visible.nodes.map((node) => node.id)).not.toContain('shot:1')
    expect(visible.edges.map((edge) => edge.id)).not.toContain('e3')
    expect(visible.badges.get('scene:1')).toBe(1)
  })

  it('folds episode scenes and their shots', () => {
    const visible = visibleGraph(payload, new Set(['episode:1']), true)
    expect(visible.nodes.map((node) => node.id)).toEqual(['draft:1', 'episode:1', 'beat:1'])
    expect(visible.badges.get('episode:1')).toBe(1)
    expect(visible.edges.map((edge) => edge.id)).toEqual(['e1'])
  })

  it('folds scene shots only', () => {
    const visible = visibleGraph(payload, new Set(['scene:1']), true)
    expect(visible.nodes.map((node) => node.id)).toEqual(['draft:1', 'episode:1', 'scene:1', 'beat:1'])
    expect(visible.badges.get('scene:1')).toBe(1)
  })
})

it('keeps all 10k nodes without sampling', () => {
  const nodes = Array.from({ length: 10_000 }, (_, index) => ({
    id: `entity:${index}`,
    type: 'entity',
    label: `实体 ${index}`,
    attrs: { id: index },
  }))
  const graph = { nodes, edges: [] }
  const started = Date.now()
  const visible = visibleGraph(graph as never, new Set(), true)
  expect(visible.nodes).toHaveLength(10_000)
  expect(Date.now() - started).toBeLessThan(500)
})

describe('hitTestEdgeAt', () => {
  const edges = [{ id: 'e1', type: 'beat_edge', source: 'a', target: 'b', label: '', attrs: {} }]
  const positions = { a: { x: 0, y: 0 }, b: { x: 100, y: 0 } }
  it('命中线段附近', () => {
    expect(hitTestEdgeAt(edges, positions, 50, 3, 5)?.id).toBe('e1')
  })
  it('超过阈值不命中', () => {
    expect(hitTestEdgeAt(edges, positions, 50, 8, 5)).toBeNull()
  })
  it('端点外按端点距离', () => {
    expect(hitTestEdgeAt(edges, positions, -4, 0, 5)?.id).toBe('e1')
  })
})
