import { EDGE_COLORS, NODE_COLORS, hitTestEdgeAt, nodeRadius, type GraphEdge, type GraphNode } from './model'

export interface Viewport {
  x: number
  y: number
  k: number
}

export interface RenderHighlights {
  selected?: Set<string>
  focus?: Set<string>
}

export interface RendererData {
  nodes: GraphNode[]
  edges: GraphEdge[]
  positions: Record<string, { x: number; y: number }>
}

const EDGE_STYLE: Record<string, { width: number; dash: number[] }> = {
  beat_edge: { width: 1.7, dash: [] },
  entity_relation: { width: 1.4, dash: [] },
  fact_reveal: { width: 1.2, dash: [5, 4] },
  scene_beat: { width: 1.1, dash: [2, 4] },
  shot_scene: { width: 1, dash: [2, 3] },
  episode_manuscript: { width: 1.5, dash: [] },
  scene_episode: { width: 1.5, dash: [] },
}

export class CanvasGraphRenderer {
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private data: RendererData = { nodes: [], edges: [], positions: {} }
  private viewport: Viewport = { x: 0, y: 0, k: 1 }
  private highlights: RenderHighlights = {}
  private hovered: string | null = null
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
      k: Math.min(3.5, Math.max(0.02, Number.isFinite(viewport.k) ? viewport.k : 1)),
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

  hitTest(screenX: number, screenY: number, exclude?: string): GraphNode | null {
    const point = this.toWorld(screenX, screenY)
    const pad = 5 / this.viewport.k
    let closest: GraphNode | null = null
    let distance = Number.POSITIVE_INFINITY
    for (let index = this.data.nodes.length - 1; index >= 0; index -= 1) {
      const node = this.data.nodes[index]!
      if (node.id === exclude || node.type === 'annotation') continue
      const position = this.data.positions[node.id]
      if (!position) continue
      const radius = nodeRadius(node) + pad
      const dx = point.x - position.x
      const dy = point.y - position.y
      const squared = dx * dx + dy * dy
      if (squared <= radius * radius && squared < distance) {
        closest = node
        distance = squared
      }
    }
    return closest
  }

  hitTestEdge(screenX: number, screenY: number): GraphEdge | null {
    const point = this.toWorld(screenX, screenY)
    return hitTestEdgeAt(this.data.edges, this.data.positions, point.x, point.y, 7 / this.viewport.k)
  }

  fit(center?: string): void {
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const node of this.data.nodes) {
      const position = this.data.positions[node.id]
      if (!position) continue
      const radius = nodeRadius(node) + 28
      minX = Math.min(minX, position.x - radius)
      minY = Math.min(minY, position.y - radius)
      maxX = Math.max(maxX, position.x + radius)
      maxY = Math.max(maxY, position.y + radius)
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
      this.viewport = { x: this.width / 2, y: this.height / 2, k: 1 }
      return
    }
    const anchor = center ? this.data.positions[center] : undefined
    if (anchor) {
      const horizontal = Math.max(anchor.x - minX, maxX - anchor.x)
      const vertical = Math.max(anchor.y - minY, maxY - anchor.y)
      minX = anchor.x - horizontal
      maxX = anchor.x + horizontal
      minY = anchor.y - vertical
      maxY = anchor.y + vertical
    }
    const padding = Math.min(48, this.width * 0.12, this.height * 0.12)
    const k = Math.min((this.width - padding * 2) / (maxX - minX), (this.height - padding * 2) / (maxY - minY), 1.6)
    const scale = Math.max(0.02, k)
    this.viewport = {
      x: this.width / 2 - ((minX + maxX) / 2) * scale,
      y: this.height / 2 - ((minY + maxY) / 2) * scale,
      k: scale,
    }
  }

  setHovered(id: string | null): boolean {
    if (id === this.hovered) return false
    this.hovered = id
    return true
  }

  private dark = false

  render(highlights: RenderHighlights = this.highlights): void {
    this.highlights = highlights
    const override = document.documentElement.style.colorScheme
    this.dark = override ? override === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches
    const ctx = this.ctx
    if (!ctx || !this.canvas) return
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.clearRect(0, 0, this.width, this.height)
    ctx.fillStyle = this.dark ? '#181f2a' : '#f3f6f7'
    ctx.fillRect(0, 0, this.width, this.height)
    this.drawGrid(ctx)

    const { x, y, k } = this.viewport
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(k, k)
    this.drawEdges(ctx)
    this.drawNodes(ctx)
    ctx.restore()
    this.drawLabels(ctx)
  }

  private drawGrid(ctx: CanvasRenderingContext2D): void {
    const step = 48 * this.viewport.k
    if (step < 14) return
    ctx.fillStyle = this.dark ? 'rgba(223,234,246,.16)' : 'rgba(28,35,51,.08)'
    const offX = ((this.viewport.x % step) + step) % step
    const offY = ((this.viewport.y % step) + step) % step
    for (let x = offX; x < this.width; x += step) {
      for (let y = offY; y < this.height; y += step) {
        ctx.fillRect(x, y, 1, 1)
      }
    }
  }

  private drawEdges(ctx: CanvasRenderingContext2D): void {
    const selected = this.highlights.selected ?? new Set()
    const focus = this.highlights.focus ?? new Set()
    for (const edge of this.data.edges) {
      const from = this.data.positions[edge.source]
      const to = this.data.positions[edge.target]
      if (!from || !to) continue
      const active = selected.has(edge.source) || selected.has(edge.target) || focus.has(edge.source) || focus.has(edge.target)
      const style = edge.type === 'annotation_target' ? { width: 1.1, dash: [5, 4] } : (EDGE_STYLE[edge.type] ?? { width: 1.1, dash: [] })
      ctx.strokeStyle = edge.flags?.missing ? '#b44b43' : EDGE_COLORS[edge.type] ?? '#c2c9d6'
      ctx.globalAlpha = active ? 0.95 : 0.55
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


    }
    ctx.globalAlpha = 1
  }

  private drawNodes(ctx: CanvasRenderingContext2D): void {
    const selected = this.highlights.selected ?? new Set()
    const focus = this.highlights.focus ?? new Set()
    for (const node of this.data.nodes) {
      if (node.type === 'annotation') continue
      const position = this.data.positions[node.id]
      if (!position) continue
      const radius = nodeRadius(node)
      const color = NODE_COLORS[node.type] ?? '#8b877d'
      const isSelected = selected.has(node.id)
      const isFocus = focus.has(node.id)
      if (isFocus || isSelected || this.hovered === node.id) {
        ctx.beginPath()
        ctx.arc(position.x, position.y, radius + (isSelected ? 6 : 4), 0, Math.PI * 2)
        ctx.fillStyle = isFocus ? 'rgba(196,150,45,.2)' : 'rgba(49,93,158,.2)'
        ctx.fill()
      }
      ctx.beginPath()
      if (node.type === 'manuscript' || node.type === 'episode') {
        ctx.roundRect(position.x - radius, position.y - radius * 0.7, radius * 2, radius * 1.4, 4)
      } else if (node.type === 'scene') {
        ctx.rect(position.x - radius, position.y - radius * 0.72, radius * 2, radius * 1.44)
      } else {
        ctx.arc(position.x, position.y, radius, 0, Math.PI * 2)
      }
      ctx.fillStyle = color
      ctx.fill()
      ctx.lineWidth = (isSelected ? 2.4 : isFocus ? 2 : 1) / Math.max(0.7, this.viewport.k)
      ctx.strokeStyle = isSelected ? (this.dark ? '#e7edf4' : '#1c2333') : isFocus ? '#d2a33e' : 'rgba(28,35,51,.3)'
      ctx.stroke()

    }
  }

  private drawLabels(ctx: CanvasRenderingContext2D): void {
    const { x, y, k } = this.viewport
    const selected = this.highlights.selected
    const focus = this.highlights.focus
    const important: GraphNode[] = []
    const regular: GraphNode[] = []
    for (const node of this.data.nodes) {
      if (node.type === 'annotation') continue
      if (node.id === this.hovered) important.unshift(node)
      else if (selected?.has(node.id) || focus?.has(node.id)) important.push(node)
      else if (k >= 0.55) regular.push(node)
    }

    const style = document.documentElement.style
    const family = style.getPropertyValue('--sm-font') || '-apple-system'
    const labelSize = (parseFloat(style.getPropertyValue('--sm-ui-size')) || 13) - 2
    const occupied = new Set<string>()
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.lineWidth = 3
    ctx.strokeStyle = this.dark ? '#181f2a' : '#f3f6f7'
    ctx.fillStyle = this.dark ? '#e7edf4' : '#192c32'
    for (const node of [...important, ...regular]) {
      const point = this.data.positions[node.id]
      if (!point) continue
      const px = x + point.x * k
      const py = y + (point.y + nodeRadius(node)) * k + 4
      if (px < 0 || px > this.width || py < 0 || py > this.height) continue
      const emphasized = node.id === this.hovered || selected?.has(node.id) || focus?.has(node.id)
      const maxLength = emphasized ? 26 : 14
      const label = node.label.length > maxLength ? `${node.label.slice(0, maxLength - 1)}…` : node.label
      ctx.font = `${emphasized ? 650 : 500} ${labelSize}px ${family}, "PingFang SC", sans-serif`
      const half = ctx.measureText(label).width / 2 + 3
      const cells: string[] = []
      for (let col = Math.floor((px - half) / 14); col <= Math.floor((px + half) / 14); col += 1) {
        for (let row = Math.floor(py / 14); row <= Math.floor((py + labelSize + 2) / 14); row += 1) cells.push(`${col}:${row}`)
      }
      if (!emphasized && cells.some((cell) => occupied.has(cell))) continue
      for (const cell of cells) occupied.add(cell)
      ctx.strokeText(label, px, py)
      ctx.fillText(label, px, py)
    }
  }

  destroy(): void {
    this.canvas = null
    this.ctx = null
    this.data = { nodes: [], edges: [], positions: {} }
  }
}
