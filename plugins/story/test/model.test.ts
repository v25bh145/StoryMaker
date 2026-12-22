import { describe, expect, it } from 'vitest'
import { hitTestEdgeAt, neighborhood, type GraphPayload } from '../ui/graph/model'

const payload: GraphPayload = {
  nodes: [
    { id: 'manuscript:1', type: 'manuscript', label: '稿件' },
    { id: 'episode:1', type: 'episode', label: '第一章' },
    { id: 'scene:1', type: 'scene', label: '场一' },
    { id: 'shot:1', type: 'shot', label: '镜一' },
    { id: 'beat:1', type: 'beat', label: '拍一' },
  ],
  edges: [
    { id: 'e1', type: 'episode_manuscript', source: 'episode:1', target: 'manuscript:1', directed: true },
    { id: 'e2', type: 'scene_episode', source: 'scene:1', target: 'episode:1', directed: true },
    { id: 'e3', type: 'shot_scene', source: 'shot:1', target: 'scene:1', directed: true },
    { id: 'e4', type: 'beat_scene', source: 'beat:1', target: 'scene:1' },
  ],
  counts: { byType: {}, byEdgeType: {}, totalNodes: 5, totalEdges: 4 },
}

describe('neighborhood', () => {
  it('includes both incoming and outgoing neighbors within the selected depth', () => {
    expect(neighborhood('scene:1', 1, payload.edges)).toEqual(new Set(['scene:1', 'episode:1', 'shot:1', 'beat:1']))
    expect(neighborhood('scene:1', 2, payload.edges)).toEqual(new Set(payload.nodes.map((node) => node.id)))
  })

  it('preserves an isolated center', () => {
    expect(neighborhood('theme:1', 2, payload.edges)).toEqual(new Set(['theme:1']))
  })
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
