import { EDGE_COLORS, NODE_COLORS, hitTestEdgeAt, nodeRadius, type GraphEdge, type GraphNode } from './model'

export interface Viewport {
  x: number
  y: number
  k: number
}

export interface RenderHighlights {
  selected?: Set<string>
  focus?: Set<string>
  search?: Set<string>
}

export interface RendererData {
  nodes: GraphNode[]
  edges: GraphEdge[]
  positions: Record<string, { x: number; y: number }>
  badges: Map<string, number>
}

export interface GraphRenderer {
  init(canvas: HTMLCanvasElement): void
  setData(data: RendererData): void
  setViewport(viewport: Viewport): void
  getViewport(): Viewport
  render(highlights?: RenderHighlights): void
  hitTest(screenX: number, screenY: number): GraphNode | null
  hitTestEdge(screenX: number, screenY: number): GraphEdge | null
  fit(bounds?: { minX: number; minY: number; maxX: number; maxY: number }): void
  resize(): void
  destroy(): void
}

const EDGE_STYLE: Record<string, { width: number; dash: number[] }> = {
  beat_edge: { width: 1.7, dash: [] },
  entity_relation: { width: 1.4, dash: [] },
  fact_reveal: { width: 1.2, dash: [5, 4] },
  scene_beat: { width: 1.1, dash: [2, 4] },
  shot_scene: { width: 1, dash: [2, 3] },
  episode_draft: { width: 1.5, dash: [] },
  scene_episode: { width: 1.5, dash: [] },
}

export class CanvasGraphRenderer implements GraphRenderer {
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private data: RendererData = { nodes: [], edges: [], positions: {}, badges: new Map() }
  private viewport: Viewport = { x: 0, y: 0, k: 1 }
  private highlights: RenderHighlights = {}
  private width = 0
  private height = 0
  private dpr = 1

  init(canvas: HTMLCanvasElement): void {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
    this.resize()
  }

  resize(): void {
    const canvas = this.canvas
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    this.width = Math.max(1, Math.round(rect.width))
    this.height = Math.max(1, Math.round(rect.height))
    this.dpr = Math.min(2.5, window.devicePixelRatio || 1)
    canvas.width = Math.round(this.width * this.dpr)
    canvas.height = Math.round(this.height * this.dpr)
    if (this.ctx) this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
  }

  setData(data: RendererData): void {
    this.data = data
  }

  setViewport(viewport: Viewport): void {
    this.viewport = {
      x: Number.isFinite(viewport.x) ? viewport.x : 0,
      y: Number.isFinite(viewport.y) ? viewport.y : 0,
      k: Math.min(3.5, Math.max(0.08, Number.isFinite(viewport.k) ? viewport.k : 1)),
    }
  }

  getViewport(): Viewport {
    return { ...this.viewport }
  }

  toWorld(screenX: number, screenY: number): { x: number; y: number } {
    return {
      x: (screenX - this.viewport.x) / this.viewport.k,
      y: (screenY - this.viewport.y) / this.viewport.k,
    }
  }

  hitTest(screenX: number, screenY: number): GraphNode | null {
    const point = this.toWorld(screenX, screenY)
    const pad = 8 / this.viewport.k
    for (let index = this.data.nodes.length - 1; index >= 0; index -= 1) {
      const node = this.data.nodes[index]!
      const position = this.data.positions[node.id]
      if (!position) continue
      const radius = nodeRadius(node) + pad
      const dx = point.x - position.x
      const dy = point.y - position.y
      if (dx * dx + dy * dy <= radius * radius) return node
    }
    return null
  }

  hitTestEdge(screenX: number, screenY: number): GraphEdge | null {
    const point = this.toWorld(screenX, screenY)
    return hitTestEdgeAt(this.data.edges, this.data.positions, point.x, point.y, 7 / this.viewport.k)
  }

  fit(bounds?: { minX: number; minY: number; maxX: number; maxY: number }): void {
    const nodes = this.data.nodes
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    if (bounds) {
      minX = bounds.minX
      minY = bounds.minY
      maxX = bounds.maxX
      maxY = bounds.maxY
    } else {
      for (const node of nodes) {
        const position = this.data.positions[node.id]
        if (!position) continue
        const radius = nodeRadius(node) + 28
        minX = Math.min(minX, position.x - radius)
        minY = Math.min(minY, position.y - radius)
        maxX = Math.max(maxX, position.x + radius)
        maxY = Math.max(maxY, position.y + radius)
      }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY) || maxX <= minX || maxY <= minY) {
      this.viewport = { x: this.width / 2, y: this.height / 2, k: 1 }
      return
    }
    const padding = 52
    const k = Math.min((this.width - padding * 2) / (maxX - minX), (this.height - padding * 2) / (maxY - minY), 1.6)
    const scale = Math.max(0.08, k)
    this.viewport = {
      x: this.width / 2 - ((minX + maxX) / 2) * scale,
      y: this.height / 2 - ((minY + maxY) / 2) * scale,
      k: scale,
    }
  }

  render(highlights: RenderHighlights = this.highlights): void {
    this.highlights = highlights
    const ctx = this.ctx
    if (!ctx || !this.canvas) return
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.clearRect(0, 0, this.width, this.height)
    const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches
    ctx.fillStyle = dark ? '#17181b' : '#f7f5ef'
    ctx.fillRect(0, 0, this.width, this.height)
    this.drawGrid(ctx, dark)

    const { x, y, k } = this.viewport
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(k, k)
    this.drawOrchestrationGroups(ctx, dark)
    this.drawEdges(ctx, dark)
    this.drawNodes(ctx, dark)
    ctx.restore()
    this.drawLegend(ctx, dark)
  }

  private drawGrid(ctx: CanvasRenderingContext2D, dark: boolean): void {
    const step = 48 * this.viewport.k
    if (step < 14) return
    ctx.fillStyle = dark ? 'rgba(255,255,255,.055)' : 'rgba(70,62,45,.075)'
    const offX = ((this.viewport.x % step) + step) % step
    const offY = ((this.viewport.y % step) + step) % step
    for (let x = offX; x < this.width; x += step) {
      for (let y = offY; y < this.height; y += step) {
        ctx.fillRect(x, y, 1, 1)
      }
    }
  }

  private drawOrchestrationGroups(ctx: CanvasRenderingContext2D, dark: boolean): void {
    const ids = new Set(this.data.nodes.filter((node) => node.type === 'draft' || node.type === 'episode' || node.type === 'scene').map((node) => node.id))
    if (ids.size === 0) return
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const id of ids) {
      const position = this.data.positions[id]
      if (!position) continue
      minX = Math.min(minX, position.x)
      minY = Math.min(minY, position.y)
      maxX = Math.max(maxX, position.x)
      maxY = Math.max(maxY, position.y)
    }
    if (!Number.isFinite(minX)) return
    const pad = 58
    ctx.fillStyle = dark ? 'rgba(106,127,168,.08)' : 'rgba(106,127,168,.07)'
    ctx.strokeStyle = dark ? 'rgba(140,160,200,.18)' : 'rgba(106,127,168,.18)'
    ctx.lineWidth = 1
    const radius = 18
    const x = minX - pad
    const y = minY - pad
    const w = maxX - minX + pad * 2
    const h = maxY - minY + pad * 2
    ctx.beginPath()
    ctx.roundRect(x, y, w, h, radius)
    ctx.fill()
    ctx.stroke()
  }

  private drawEdges(ctx: CanvasRenderingContext2D, dark: boolean): void {
    const selected = this.highlights.selected ?? new Set()
    const focus = this.highlights.focus ?? new Set()
    const search = this.highlights.search ?? new Set()
    for (const edge of this.data.edges) {
      const from = this.data.positions[edge.source]
      const to = this.data.positions[edge.target]
      if (!from || !to) continue
      const active = selected.has(edge.source) || selected.has(edge.target) || focus.has(edge.source) || focus.has(edge.target) || search.has(edge.source) || search.has(edge.target)
      const style = EDGE_STYLE[edge.type] ?? { width: 1.1, dash: [] }
      ctx.strokeStyle = edge.flags?.missing ? (dark ? '#c96b63' : '#b44b43') : EDGE_COLORS[edge.type] ?? (dark ? '#555b66' : '#b7b0a2')
      ctx.globalAlpha = active ? 0.95 : dark ? 0.48 : 0.55
      ctx.lineWidth = (style.width + (active ? 0.5 : 0)) / Math.max(0.55, this.viewport.k)
      ctx.setLineDash(edge.flags?.missing ? [6, 5] : style.dash)
      ctx.beginPath()
      ctx.moveTo(from.x, from.y)
      ctx.lineTo(to.x, to.y)
      ctx.stroke()
      ctx.setLineDash([])

      if (edge.directed !== false && this.viewport.k > 0.3) {
        const angle = Math.atan2(to.y - from.y, to.x - from.x)
        const targetRadius = 6
        const tipX = to.x - Math.cos(angle) * targetRadius
        const tipY = to.y - Math.sin(angle) * targetRadius
        const size = 6 / Math.max(0.7, this.viewport.k)
        ctx.beginPath()
        ctx.moveTo(tipX, tipY)
        ctx.lineTo(tipX - Math.cos(angle - 0.42) * size, tipY - Math.sin(angle - 0.42) * size)
        ctx.lineTo(tipX - Math.cos(angle + 0.42) * size, tipY - Math.sin(angle + 0.42) * size)
        ctx.closePath()
        ctx.fillStyle = ctx.strokeStyle as string
        ctx.fill()
      }

      if (edge.label && this.viewport.k > 0.82 && active) {
        const mx = (from.x + to.x) / 2
        const my = (from.y + to.y) / 2
        ctx.font = `${10 / this.viewport.k}px -apple-system, "PingFang SC", sans-serif`
        ctx.fillStyle = dark ? '#a7a39a' : '#7c7668'
        ctx.textAlign = 'center'
        ctx.fillText(edge.label, mx, my - 3 / this.viewport.k)
      }
    }
    ctx.globalAlpha = 1
  }

  private drawNodes(ctx: CanvasRenderingContext2D, dark: boolean): void {
    const selected = this.highlights.selected ?? new Set()
    const focus = this.highlights.focus ?? new Set()
    const search = this.highlights.search ?? new Set()
    const showLabels = this.viewport.k >= 0.55
    for (const node of this.data.nodes) {
      const position = this.data.positions[node.id]
      if (!position) continue
      const radius = nodeRadius(node)
      const color = NODE_COLORS[node.type] ?? '#8b877d'
      const isSelected = selected.has(node.id)
      const isFocus = focus.has(node.id)
      const isSearch = search.has(node.id)
      if (isSearch || isFocus || isSelected) {
        ctx.beginPath()
        ctx.arc(position.x, position.y, radius + (isSelected ? 6 : 4), 0, Math.PI * 2)
        ctx.fillStyle = isSearch ? 'rgba(63,155,111,.2)' : isFocus ? 'rgba(196,150,45,.2)' : 'rgba(49,93,158,.2)'
        ctx.fill()
      }
      ctx.beginPath()
      if (node.type === 'draft' || node.type === 'episode') {
        ctx.roundRect(position.x - radius, position.y - radius * 0.7, radius * 2, radius * 1.4, 4)
      } else if (node.type === 'scene') {
        ctx.rect(position.x - radius, position.y - radius * 0.72, radius * 2, radius * 1.44)
      } else {
        ctx.arc(position.x, position.y, radius, 0, Math.PI * 2)
      }
      ctx.fillStyle = color
      ctx.fill()
      ctx.lineWidth = (isSelected ? 2.4 : isFocus ? 2 : isSearch ? 1.8 : 1) / Math.max(0.7, this.viewport.k)
      ctx.strokeStyle = isSelected ? (dark ? '#e8e4da' : '#2b2a26') : isFocus ? '#d2a33e' : isSearch ? '#3f9b6f' : dark ? 'rgba(255,255,255,.35)' : 'rgba(40,38,32,.3)'
      ctx.stroke()

      if (showLabels || isSelected || isFocus || isSearch) {
        const label = node.label.length > 18 ? `${node.label.slice(0, 17)}…` : node.label
        ctx.font = `${isSelected ? 600 : 500} ${10.5 / Math.max(0.75, this.viewport.k)}px -apple-system, "PingFang SC", sans-serif`
        ctx.textAlign = 'center'
        ctx.textBaseline = 'top'
        ctx.fillStyle = dark ? '#d8d3c8' : '#3a3731'
        ctx.fillText(label, position.x, position.y + radius + 4 / this.viewport.k)
      }

      const badge = this.data.badges.get(node.id)
      if (badge) {
        const bx = position.x + radius * 0.82
        const by = position.y - radius * 0.82
        ctx.beginPath()
        ctx.arc(bx, by, 6.4, 0, Math.PI * 2)
        ctx.fillStyle = dark ? '#2a2d33' : '#fffdf8'
        ctx.fill()
        ctx.strokeStyle = color
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.fillStyle = dark ? '#d8d3c8' : '#3a3731'
        ctx.font = '600 8px -apple-system, sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(String(badge), bx, by + 0.5)
      }
    }
  }

  private drawLegend(ctx: CanvasRenderingContext2D, dark: boolean): void {
    ctx.save()
    ctx.font = '10px -apple-system, "PingFang SC", sans-serif'
    ctx.fillStyle = dark ? '#8d897f' : '#8b877d'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'bottom'
    ctx.fillText(`缩放 ${Math.round(this.viewport.k * 100)}% · 滚轮缩放 / 拖拽平移 / 双击编排节点折叠`, this.width - 16, this.height - 12)
    ctx.restore()
  }

  destroy(): void {
    this.canvas = null
    this.ctx = null
    this.data = { nodes: [], edges: [], positions: {}, badges: new Map() }
  }
}
