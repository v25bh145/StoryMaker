import dagre from 'dagre'
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationLinkDatum, type SimulationNodeDatum } from 'd3-force'
import type { GraphEdge, GraphNode } from './model'

export interface LayoutRequest {
  requestId?: number
  nodes: GraphNode[]
  edges: GraphEdge[]
  previous?: Record<string, { x: number; y: number }>
  pinned?: string[]
  width: number
  height: number
}

interface SimNode extends SimulationNodeDatum { id: string }
interface SimLink extends SimulationLinkDatum<SimNode> { source: string | SimNode; target: string | SimNode; weight: number }

export interface LayoutResult {
  requestId?: number
  positions: Record<string, { x: number; y: number }>
  orchestration: string[]
}

const ORCH = new Set(['draft', 'episode', 'scene', 'shot'])

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return (min + max) / 2
  return Math.min(max, Math.max(min, value))
}

self.onmessage = (event: MessageEvent<LayoutRequest>) => {
  const { nodes, edges, previous, pinned } = event.data
  const pinnedSet = new Set(pinned ?? [])
  const positions: Record<string, { x: number; y: number }> = {}
  const orchestration = nodes.filter((node) => ORCH.has(node.type)).map((node) => node.id)
  const orchSet = new Set(orchestration)

  const graph = new dagre.graphlib.Graph({ multigraph: true })
  graph.setGraph({ rankdir: 'TB', nodesep: 26, ranksep: 46, marginx: 40, marginy: 40 })
  graph.setDefaultEdgeLabel(() => ({}))
  for (const node of nodes) {
    if (orchSet.has(node.id)) graph.setNode(node.id, { width: 132, height: 38 })
  }
  for (const edge of edges) {
    if (!orchSet.has(edge.source) || !orchSet.has(edge.target)) continue
    if (!['episode_draft', 'scene_episode', 'shot_scene', 'draft_parent'].includes(edge.type)) continue
    graph.setEdge(edge.source, edge.target, {}, edge.id)
  }
  dagre.layout(graph)
  for (const id of orchestration) {
    const point = graph.node(id)
    positions[id] = { x: clamp(point?.x ?? 0, -1e6, 1e6), y: clamp(point?.y ?? 0, -1e6, 1e6) }
  }

  const free = nodes.filter((node) => !orchSet.has(node.id) && !pinnedSet.has(node.id))
  for (const node of nodes) {
    const saved = previous?.[node.id]
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) positions[node.id] = saved
  }
  if (free.length > 0) {
    const simulationNodes: SimNode[] = free.map((node) => ({ id: node.id, x: positions[node.id]?.x ?? 0, y: positions[node.id]?.y ?? 0 }))
    const byId = new Map(simulationNodes.map((node) => [node.id, node]))
    const links: SimLink[] = []
    for (const edge of edges) {
      if (!byId.has(edge.source) || !byId.has(edge.target)) continue
      links.push({
        source: edge.source,
        target: edge.target,
        weight: edge.type === 'beat_edge' ? 1.6 : edge.type === 'beat_entity' ? 1.2 : 0.8,
      })
    }
    const simulation = forceSimulation(simulationNodes)
      .force('link', forceLink<SimNode, SimLink>(links).id((node) => node.id).distance(90).strength((link) => link.weight))
      .force('charge', forceManyBody().strength(-230).distanceMax(900))
      .force('collide', forceCollide<SimNode>().radius((node) => (orchSet.has(node.id) ? 60 : 26)))
      .force('x', forceX(0).strength(0.02))
      .force('y', forceY(0).strength(0.02))
      .force('center', forceCenter(0, 0))
      .stop()

    const ticks = Math.min(240, Math.max(18, Math.round(72000 / Math.max(1, simulationNodes.length))))
    for (let index = 0; index < ticks; index += 1) simulation.tick()
    for (const node of simulationNodes) {
      const point = positions[node.id] ?? { x: 0, y: 0 }
      positions[node.id] = { x: clamp(point.x, -1e6, 1e6), y: clamp(point.y, -1e6, 1e6) }
    }
    simulation.stop()
  }

  for (const node of nodes) {
    if (!positions[node.id]) positions[node.id] = { x: 0, y: 0 }
  }
  self.postMessage({ requestId: event.data.requestId, positions, orchestration } satisfies LayoutResult)
}
