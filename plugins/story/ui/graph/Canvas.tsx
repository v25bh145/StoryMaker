import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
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
  noteCards?: { id: string; label: string; content: ReactNode }[]
  selection?: { id: string; content: ReactNode }
  onSelect: (node: GraphNode | null) => void
  onOpen: (node: GraphNode) => void
  onDrop: (source: GraphNode, target: GraphNode) => void
  onMenu: (event: MouseEvent, node: GraphNode | null, edge: GraphEdge | null) => void
  onDelete: () => void
}

export const GraphCanvas = forwardRef<CanvasControls, Props>(function GraphCanvas({
  layout, nodes, edges, active, selection, noteCards, onSelect, onOpen, onDrop, onMenu, onDelete,
}, ref) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const renderer = useRef<CanvasGraphRenderer | null>(null)
  const positions = useRef<Record<string, Point>>({})
  const drag = useRef<{ start: Point; node: GraphNode | null; origin: Point; moved: boolean } | null>(null)
  const pendingLocation = useRef<string>()
  const [loading, setLoading] = useState(true)
  const [layoutError, setLayoutError] = useState(false)
  const [subset, setSubset] = useState<{ base: LayoutRequest; request: LayoutRequest }>()
  const [layoutVersion, setLayoutVersion] = useState(0)
  const [zoom, setZoom] = useState(100)
  const renderedLayout = useRef(0)
  const frame = useRef(0)

  const cards = useRef(new Map<string, HTMLElement>())
  const popup = useRef<HTMLDivElement>(null)
  const anchor = useRef<string>()
  anchor.current = selection?.id
  const updatePopup = useCallback(() => {
    const view = renderer.current
    const element = popup.current
    const target = canvas.current
    if (!view || !target) return
    const { x, y, k } = view.getViewport()
    const width = target.clientWidth
    const height = target.clientHeight
    const place = (element: HTMLElement, point: Point | undefined) => {
      const px = point ? x + point.x * k : -1
      const py = point ? y + point.y * k : -1
      element.style.visibility = px >= 0 && px <= width && py >= 0 && py <= height ? 'visible' : 'hidden'
      return { px, py }
    }
    for (const [id, card] of cards.current) {
      const { px, py } = place(card, positions.current[id])
      card.style.left = `${px}px`
      card.style.top = `${py}px`
      card.style.scale = String(Math.min(1, Math.max(0.48, k)))
    }
    if (!element) return
    const { px, py } = place(element, anchor.current ? positions.current[anchor.current] : undefined)
    const left = px + 20 + element.offsetWidth <= width ? px + 20 : px - 20 - element.offsetWidth
    element.style.left = `${Math.max(6, Math.min(width - element.offsetWidth - 6, left))}px`
    element.style.top = `${Math.max(6, Math.min(height - element.offsetHeight - 6, py - 18))}px`
  }, [])

  const draw = useCallback(() => {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      renderer.current?.render()
      updatePopup()
    })
  }, [updatePopup])

  useEffect(() => { updatePopup() }, [noteCards, updatePopup])

  const pendingFit = useRef(false)
  const fit = useCallback(() => {
    const view = renderer.current
    if (!view) return
    pendingFit.current = !canvas.current?.clientWidth || !canvas.current.clientHeight
    if (pendingFit.current) return
    view.resize()
    view.fit(layout.center)
    setZoom(Math.round(view.getViewport().k * 100))
    draw()
  }, [draw, layout.center])

  const locate = useCallback((id: string) => {
    const view = renderer.current
    const point = positions.current[id]
    if (!view || !canvas.current?.clientWidth || !canvas.current.clientHeight || !point) {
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
      if (pendingFit.current) {
        fit()
        if (pendingLocation.current) locate(pendingLocation.current)
      }
      draw()
    })
    observer.observe(target)
    const theme = window.matchMedia('(prefers-color-scheme: dark)')
    theme.addEventListener('change', draw)
    const themeOverride = new MutationObserver(draw)
    themeOverride.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      scale(Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.04 : 0.0015)), event.offsetX, event.offsetY)
    }
    target.addEventListener('wheel', wheel, { passive: false })
    return () => {
      observer.disconnect()
      theme.removeEventListener('change', draw)
      themeOverride.disconnect()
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
    const filteredLayout = subset?.base === layout ? subset.request : undefined
    worker.onmessage = ({ data }: MessageEvent<{ positions: Record<string, Point> }>) => {
      positions.current = filteredLayout ? { ...positions.current, ...data.positions } : data.positions
      setLayoutVersion((value) => value + 1)
      setLoading(false)
      worker.terminate()
    }
    worker.onerror = () => {
      setLoading(false)
      setLayoutError(true)
      worker.terminate()
    }
    worker.postMessage(filteredLayout ?? layout)
    return () => worker.terminate()
  }, [layout, subset])

  const relayoutVisible = () => {
    if (nodes.length) setSubset({ base: layout, request: { nodes, edges, center: layout.center } })
  }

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
    updatePopup()
  }, [nodes, edges, layoutVersion, active, layout.center, fit, locate, selection?.id, updatePopup])

  const point = (event: MouseEvent): Point => {
    const bounds = canvas.current!.getBoundingClientRect()
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
  }

  const hit = (event: MouseEvent) => {
    const { x, y } = point(event)
    return renderer.current?.hitTest(x, y) ?? null
  }

  const pointerDown = (event: PointerEvent<HTMLElement>, cardNode?: GraphNode) => {
    if (event.button !== 0 || loading || !renderer.current) return
    const node = cardNode ?? hit(event)
    drag.current = { start: point(event), node, origin: node ? positions.current[node.id]! : renderer.current.getViewport(), moved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const pointerMove = (event: PointerEvent<HTMLElement>) => {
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
    if (current.node) {
      positions.current[current.node.id] = { x: current.origin.x + dx / k, y: current.origin.y + dy / k }
      if (current.node.type !== 'annotation') view.setHovered(view.hitTest(x, y, current.node.id)?.id ?? null)
    }
    else view.setViewport({ x: current.origin.x + dx, y: current.origin.y + dy, k })
    draw()
  }

  const scaleFromCenter = (amount: number) => {
    if (canvas.current) scale(amount, canvas.current.clientWidth / 2, canvas.current.clientHeight / 2)
  }

  return (
    <div className="graph-stage">
      <canvas ref={canvas} className="graph-canvas" tabIndex={0} aria-label="节点图谱"
        onPointerDown={(event) => pointerDown(event)} onPointerMove={pointerMove}
        onPointerUp={(event) => {
          const current = drag.current
          drag.current = null
          if (!current) return
          if (!current.moved) {
            onSelect(current.node)
            return
          }
          if (!current.node) return
          const { x, y } = point(event)
          if (x < 0 || y < 0 || x > event.currentTarget.clientWidth || y > event.currentTarget.clientHeight) return
          const target = renderer.current?.hitTest(x, y, current.node.id)
          if (target) {
            positions.current[current.node.id] = current.origin
            renderer.current?.setHovered(null)
            draw()
            onDrop(current.node, target)
          }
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
          if (event.key === 'Escape') onSelect(null)
          if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault()
            onDelete()
          }
          if (event.key === '+' || event.key === '=') scaleFromCenter(1.2)
          if (event.key === '-') scaleFromCenter(1 / 1.2)
          if (event.key.toLowerCase() === 'f') fit()
          if (event.key.toLowerCase() === 'l') relayoutVisible()
        }}
      />
      {noteCards?.map((card) => {
        const node = nodes.find((item) => item.id === card.id)
        if (!node) return null
        return <article key={card.id} className="graph-annotation-node" data-annotation-id={card.id}
          ref={(element) => { if (element) cards.current.set(card.id, element); else cards.current.delete(card.id) }}
          style={{ visibility: 'hidden' }} data-selected={active === card.id} aria-label={`批注 · ${card.label}`} tabIndex={0}
          onPointerDown={(event) => {
            if ((event.target as HTMLElement).closest('header') && !(event.target as HTMLElement).closest('button')) pointerDown(event, node)
          }}
          onPointerMove={(event) => { if (drag.current?.node?.id === node.id) pointerMove(event) }}
          onPointerUp={(event) => {
            if (drag.current?.node?.id !== node.id) return
            if (!drag.current.moved) onSelect(node)
            drag.current = null
            if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
          }}
          onLostPointerCapture={() => { if (drag.current?.node?.id === node.id) drag.current = null }}
          onClick={() => onSelect(node)} onDoubleClick={(event) => {
            if (!(event.target as HTMLElement).closest('button')) onOpen(node)
          }}
          onContextMenu={(event) => onMenu(event, node, null)}
          onKeyDown={(event) => {
            if (event.currentTarget !== event.target) return
            if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); onOpen(node) }
            if (event.key === 'Escape') onSelect(null)
          }}>{card.content}</article>
      })}
      {selection && <div className="graph-selection" ref={popup} style={{ visibility: 'hidden' }}>{selection.content}</div>}
      {loading && <div className="graph-stage-message graph-loading">正在排列节点…</div>}
      {layoutError && <div className="graph-stage-message">布局失败，请重新布局。</div>}
      <div className="graph-zoom">
        <button title="缩小" aria-label="缩小" onClick={() => scaleFromCenter(1 / 1.2)}>−</button>
        <span>{zoom}%</span>
        <button title="放大" aria-label="放大" onClick={() => scaleFromCenter(1.2)}>+</button>
        <button title="适应窗口 · F" onClick={fit}>适应窗口</button>
        <button disabled={loading || !nodes.length} onClick={relayoutVisible}>重新布局</button>
      </div>
    </div>
  )
})
