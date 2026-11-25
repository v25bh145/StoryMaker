import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { CanvasGraphRenderer } from './renderer'
import type { GraphEdge, GraphNode } from './model'
import type { LayoutRequest, Point } from './layout.worker'

export interface CanvasControls {
  locate: (id: string) => void
}

interface Props {
  layout: LayoutRequest
  nodes: GraphNode[]
  edges: GraphEdge[]
  active: string | null
  onSelect: (node: GraphNode | null) => void
  onOpen: (node: GraphNode) => void
  onMenu: (event: MouseEvent, node: GraphNode | null, edge: GraphEdge | null) => void
  onDelete: () => void
}

export const GraphCanvas = forwardRef<CanvasControls, Props>(function GraphCanvas({
  layout, nodes, edges, active, onSelect, onOpen, onMenu, onDelete,
}, ref) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const renderer = useRef<CanvasGraphRenderer | null>(null)
  const positions = useRef<Record<string, Point>>({})
  const drag = useRef<{ start: Point; node: GraphNode | null; origin: Point; moved: boolean } | null>(null)
  const pendingLocation = useRef<string>()
  const [loading, setLoading] = useState(true)
  const [layoutError, setLayoutError] = useState(false)
  const [revision, setRevision] = useState(0)
  const [layoutVersion, setLayoutVersion] = useState(0)
  const [zoom, setZoom] = useState(100)
  const renderedLayout = useRef(0)
  const frame = useRef(0)

  const draw = useCallback(() => {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => renderer.current?.render())
  }, [])

  const fit = useCallback(() => {
    const view = renderer.current
    if (!view) return
    view.fit(layout.center)
    setZoom(Math.round(view.getViewport().k * 100))
    draw()
  }, [draw, layout.center])

  const locate = useCallback((id: string) => {
    const view = renderer.current
    const point = positions.current[id]
    if (!view || !canvas.current || !point) {
      pendingLocation.current = id
      return
    }
    pendingLocation.current = undefined
    const { clientWidth, clientHeight } = canvas.current
    const k = Math.max(1, view.getViewport().k)
    view.setViewport({ x: clientWidth / 2 - point.x * k, y: clientHeight / 2 - point.y * k, k })
    setZoom(Math.round(k * 100))
    draw()
  }, [draw])
  useImperativeHandle(ref, () => ({ locate }), [locate])

  const scale = useCallback((amount: number, x: number, y: number) => {
    const view = renderer.current
    if (!view) return
    const point = view.toWorld(x, y)
    const k = Math.max(0.02, Math.min(3.5, view.getViewport().k * amount))
    view.setViewport({ x: x - point.x * k, y: y - point.y * k, k })
    setZoom(Math.round(k * 100))
    draw()
  }, [draw])

  useEffect(() => {
    const target = canvas.current!
    const view = new CanvasGraphRenderer()
    renderer.current = view
    view.init(target)
    let size = { width: target.clientWidth, height: target.clientHeight }
    const observer = new ResizeObserver(() => {
      const next = { width: target.clientWidth, height: target.clientHeight }
      if (!next.width || !next.height) return
      const { x, y, k } = view.getViewport()
      view.resize()
      view.setViewport({ x: x + (next.width - size.width) / 2, y: y + (next.height - size.height) / 2, k })
      size = next
      draw()
    })
    observer.observe(target)
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      scale(Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.04 : 0.0015)), event.offsetX, event.offsetY)
    }
    target.addEventListener('wheel', wheel, { passive: false })
    return () => {
      observer.disconnect()
      target.removeEventListener('wheel', wheel)
      cancelAnimationFrame(frame.current)
      view.destroy()
      renderer.current = null
    }
  }, [draw, scale])

  useEffect(() => {
    setLoading(true)
    setLayoutError(false)
    const worker = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }: MessageEvent<{ positions: Record<string, Point> }>) => {
      positions.current = data.positions
      setLayoutVersion((value) => value + 1)
      setLoading(false)
      worker.terminate()
    }
    worker.onerror = () => {
      setLoading(false)
      setLayoutError(true)
      worker.terminate()
    }
    worker.postMessage(layout)
    return () => worker.terminate()
  }, [layout, revision])

  useEffect(() => {
    const view = renderer.current
    if (!view) return
    view.setData({ nodes, edges, positions: positions.current })
    if (renderedLayout.current !== layoutVersion) {
      renderedLayout.current = layoutVersion
      fit()
      const id = pendingLocation.current
      if (id) locate(id)
    }
    view.render({ selected: new Set(active ? [active] : []), focus: new Set(layout.center ? [layout.center] : []) })
  }, [nodes, edges, layoutVersion, active, layout.center, fit, locate])

  const point = (event: MouseEvent<HTMLCanvasElement>): Point => {
    const bounds = event.currentTarget.getBoundingClientRect()
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
  }

  const hit = (event: MouseEvent<HTMLCanvasElement>) => {
    const { x, y } = point(event)
    return renderer.current?.hitTest(x, y) ?? null
  }

  const pointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || loading || !renderer.current) return
    const node = hit(event)
    drag.current = { start: point(event), node, origin: node ? positions.current[node.id]! : renderer.current.getViewport(), moved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const pointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const current = drag.current
    const view = renderer.current
    if (!view) return
    if (!current) {
      if (view.setHovered(hit(event)?.id ?? null)) draw()
      return
    }
    const { x, y } = point(event)
    const dx = x - current.start.x
    const dy = y - current.start.y
    if (!current.moved && Math.hypot(dx, dy) < 3) return
    current.moved = true
    const { k } = view.getViewport()
    if (current.node) positions.current[current.node.id] = { x: current.origin.x + dx / k, y: current.origin.y + dy / k }
    else view.setViewport({ x: current.origin.x + dx, y: current.origin.y + dy, k })
    draw()
  }

  const scaleFromCenter = (amount: number) => {
    if (canvas.current) scale(amount, canvas.current.clientWidth / 2, canvas.current.clientHeight / 2)
  }

  return (
    <div className="graph-stage">
      <canvas ref={canvas} className="graph-canvas" tabIndex={0} aria-label="节点图谱"
        onPointerDown={pointerDown} onPointerMove={pointerMove}
        onPointerUp={() => {
          if (drag.current && !drag.current.moved) onSelect(drag.current.node)
          drag.current = null
        }}
        onPointerLeave={() => { if (renderer.current?.setHovered(null)) draw() }}
        onLostPointerCapture={() => { drag.current = null }}
        onDoubleClick={(event) => { const node = hit(event); if (node) onOpen(node) }}
        onContextMenu={(event) => {
          event.preventDefault()
          const node = hit(event)
          const { x, y } = point(event)
          onMenu(event, node, node ? null : renderer.current?.hitTestEdge(x, y) ?? null)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault()
            onDelete()
          }
          if (event.key === '+' || event.key === '=') scaleFromCenter(1.2)
          if (event.key === '-') scaleFromCenter(1 / 1.2)
          if (event.key.toLowerCase() === 'f') fit()
          if (event.key.toLowerCase() === 'l') setRevision((value) => value + 1)
        }}
      />
      {loading && <div className="graph-stage-message graph-loading">正在排列节点…</div>}
      {layoutError && <div className="graph-stage-message">布局失败，请重新布局。</div>}
      <div className="graph-zoom">
        <button aria-label="缩小" onClick={() => scaleFromCenter(1 / 1.2)}>−</button>
        <span>{zoom}%</span>
        <button aria-label="放大" onClick={() => scaleFromCenter(1.2)}>+</button>
        <button onClick={fit}>适应窗口</button>
        <button onClick={() => setRevision((value) => value + 1)}>重新布局</button>
      </div>
    </div>
  )
})
