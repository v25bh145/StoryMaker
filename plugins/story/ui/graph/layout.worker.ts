import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationLinkDatum, type SimulationNodeDatum } from 'd3-force'
import { nodeRadius, type GraphEdge, type GraphNode } from './model'

export interface Point { x: number; y: number }

export interface LayoutRequest {
  nodes: GraphNode[]
  edges: GraphEdge[]
  center?: string
}

interface SimNode extends SimulationNodeDatum { id: string; radius: number }
type SimEdge = SimulationLinkDatum<SimNode> & { type: string }

self.onmessage = ({ data }: MessageEvent<LayoutRequest>) => {
  const nodes: SimNode[] = data.nodes.map((node) => ({
    id: node.id,
    radius: nodeRadius(node),
    ...(node.id === data.center ? { fx: 0, fy: 0 } : {}),
  }))
  const links: SimEdge[] = data.edges.map((edge) => ({ source: edge.source, target: edge.target, type: edge.type }))
  const simulation = forceSimulation(nodes)
    .force('link', forceLink<SimNode, SimEdge>(links).id((node) => node.id).distance((edge) => edge.type === 'annotation_target' ? 155 : 74))
    .force('charge', forceManyBody().strength(-135).distanceMax(600))
    .force('collision', forceCollide<SimNode>().radius((node) => node.radius + 10))
    .force('x', forceX(0).strength(0.035))
    .force('y', forceY(0).strength(0.035))
    .stop()
  simulation.tick(Math.max(30, Math.min(220, Math.round(64000 / Math.max(1, nodes.length)))))
  self.postMessage({ positions: Object.fromEntries(nodes.map((node) => [node.id, { x: node.x ?? 0, y: node.y ?? 0 }])) as Record<string, Point> })
}
