export interface GraphNode {
  id: string
  type: string
  label: string
  attrs?: Record<string, unknown>
}

export interface GraphEdge {
  id: string
  type: string
  source: string
  target: string
  directed?: boolean
  label?: string
  attrs?: Record<string, unknown>
  flags?: { missing?: boolean }
}

export interface GraphPayload {
  nodes: GraphNode[]
  edges: GraphEdge[]
  counts: { byType: Record<string, number>; byEdgeType: Record<string, number>; totalNodes: number; totalEdges: number }
}

export function nodeRadius(node: GraphNode): number {
  if (node.type === 'annotation') return 93
  const importance = Number(node.attrs?.importance)
  if (Number.isFinite(importance)) return 7 + Math.max(0, Math.min(5, importance)) * 1.6
  if (node.type === 'manuscript') return 16
  if (node.type === 'episode') return 13
  if (node.type === 'scene') return 9
  if (node.type === 'shot') return 5
  if (node.type === 'beat') return 10
  return 9
}

export const NODE_COLORS: Record<string, string> = {
  annotation: '#ad8052',
  entity: '#3f7f6f',
  beat: '#c46a3a',
  relation: '#8b6bb1',
  alias: '#5b8fb9',
  fact: '#b08b2e',
  knowledge: '#6f8f4e',
  state_change: '#a8894a',
  timeline: '#7a7f8c',
  plotline: '#b45d7a',
  theme: '#9c6b3f',
  world_rule: '#5f7d8f',
  foreshadow: '#8a5a44',
  shot: '#8b877d',
  scene: '#7f8fa6',
  episode: '#6a7fa8',
  manuscript: '#4f6f9f',
}

export const EDGE_COLORS: Record<string, string> = {
  annotation_target: '#ae825a',
  entity_relation: '#8b6bb1',
  relation_beat: '#9b86b8',
  entity_alias: '#5b8fb9',
  alias_beat: '#7fa6c4',
  beat_edge: '#c46a3a',
  beat_entity: '#6f9b8c',
  state_change: '#a8894a',
  fact_entity: '#b08b2e',
  fact_reveal: '#c7a650',
  knowledge_fact: '#6f8f4e',
  knowledge_entity: '#7d9c61',
  knowledge_beat: '#8ba46e',
  foreshadow_beat: '#8a5a44',
  beat_plotline: '#b45d7a',
  shot_scene: '#9aa3b1',
  scene_beat: '#8f9caf',
  scene_episode: '#8193ad',
  episode_manuscript: '#6a7fa8',
  beat_timeline: '#7a7f8c',
  beat_location: '#5f8f86',
  beat_pov: '#5f8f86',
  scene_location: '#6f9aa8',
  scene_pov: '#6f9aa8',
  faction_leader: '#9a7b4f',
  faction_territory: '#9a7b4f',
  location_parent: '#7a8f7f',
  manuscript_parent: '#5f6f8a',
}

export function distanceToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax
  const dy = by - ay
  const length = dx * dx + dy * dy
  if (length === 0) return Math.hypot(px - ax, py - ay)
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

export function hitTestEdgeAt(
  edges: GraphEdge[],
  positions: Record<string, { x: number; y: number }>,
  x: number,
  y: number,
  threshold: number,
): GraphEdge | null {
  let best: { edge: GraphEdge; distance: number } | null = null
  for (const edge of edges) {
    const source = positions[edge.source]
    const target = positions[edge.target]
    if (!source || !target) continue
    const distance = distanceToSegment(x, y, source.x, source.y, target.x, target.y)
    if (distance <= threshold && (!best || distance < best.distance)) best = { edge, distance }
  }
  return best?.edge ?? null
}

/** Walk the graph in both directions, even for directed relationships. */
export function neighborhood(center: string, hops: number, edges: GraphEdge[]): Set<string> {
  const neighbors = new Map<string, string[]>()
  for (const { source, target } of edges) {
    if (!neighbors.has(source)) neighbors.set(source, [])
    if (!neighbors.has(target)) neighbors.set(target, [])
    neighbors.get(source)!.push(target)
    neighbors.get(target)!.push(source)
  }
  const seen = new Set([center])
  let frontier = [center]
  for (let step = 0; step < hops && frontier.length; step += 1) {
    const next: string[] = []
    for (const id of frontier) {
      for (const neighbor of neighbors.get(id) ?? []) {
        if (seen.has(neighbor)) continue
        seen.add(neighbor)
        next.push(neighbor)
      }
    }
    frontier = next
  }
  return seen
}
