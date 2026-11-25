import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call, codeOf, messageOf, sdk } from '../api'
import { CanvasGraphRenderer, type Viewport } from './renderer'
import { EDGE_COLORS, NODE_COLORS, visibleGraph, type GraphEdge, type GraphNode, type GraphPayload, type VisibleGraph } from './model'
import './graph.css'

interface GraphState {
  dbPath?: string
  focus?: { type?: string; id?: number } | null
}

interface Stats {
  meta: { title?: string; kind?: string; language?: string; schemaVersion?: number }
  counts: Record<string, number>
  review: { total?: number }
}

interface LayoutMessage {
  requestId: number
  positions: Record<string, { x: number; y: number }>
}

interface SavedView {
  id: string
  name: string
  filters: { kind: string; emotionMin: string; emotionMax: string; importanceMin: string; original: string; tensionMin: string; timeline: string; location: string; pov: string }
  hiddenTypes: string[]
  showShots: boolean
  folded: string[]
  camera: Viewport
  pinned: string[]
  pinnedPositions: Record<string, { x: number; y: number }>
}

interface DeleteBlocker { table: string; column: string; count: number; notNull?: boolean; sample?: Array<Record<string, unknown>> }
interface DeletePlan { counts?: { cascade?: number; blockers?: number; softRefs?: number }; blockers?: DeleteBlocker[]; softRefs?: Array<{ table: string; column: string; default: unknown; count: number }> }

interface SearchResult {
  id: string
  type: string
  label: string
  matchedField?: string
  snippet?: string
  score?: number
}

interface SearchPayload {
  results: SearchResult[]
  total: number
}

interface EdgeColumn { name: string; primaryKey?: boolean; readonly?: boolean; enum?: string[]; type?: string }
interface EdgeEditState { table: string; pk: Record<string, unknown>; columns: EdgeColumn[]; original: Record<string, unknown>; values: Record<string, unknown> }
interface ConnectDialog { source: GraphNode; target: GraphNode; kind: 'relation' | 'alias' | 'beat_edge' | 'beat_entity' | 'knowledge'; subtype: string; directed: boolean; alias?: string; entityId?: string; state?: string }

interface ContextMenuState {
  x: number
  y: number
  node: GraphNode | null
  edge?: GraphEdge | null
}

const NODE_LABELS: Record<string, string> = {
  entity: '实体', beat: '拍', relation: '关系', alias: '称谓', fact: '事实', knowledge: '知晓',
  timeline: '时间线', plotline: '情节线', theme: '主题', world_rule: '世界观', foreshadow: '伏笔',
  shot: '镜头', scene: '场景', episode: '章节', draft: '草稿',
}

export function GraphApp(): React.ReactElement {
  const [dbPath, setDbPath] = useState('')
  const [title, setTitle] = useState('')
  const [stats, setStats] = useState<Stats | null>(null)
  const [data, setData] = useState<GraphPayload | null>(null)
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({})
  const positionsRef = useRef<Record<string, { x: number; y: number }>>({})
  const visibleRef = useRef<VisibleGraph>({ nodes: [], edges: [], badges: new Map() })
  const selectedRef = useRef<string | null>(null)
  const focusedRef = useRef<Set<string>>(new Set())
  const [folded, setFolded] = useState<Set<string>>(() => new Set())
  const [showShots, setShowShots] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [selectedEdge, setSelectedEdge] = useState<GraphEdge | null>(null)
  const [connectMode, setConnectMode] = useState(false)
  const [connectFrom, setConnectFrom] = useState<GraphNode | null>(null)
  const [edgeEdit, setEdgeEdit] = useState<EdgeEditState | null>(null)
  const [edgeSaving, setEdgeSaving] = useState(false)
  const [connectDialog, setConnectDialog] = useState<ConnectDialog | null>(null)
  const [manualFocus, setManualFocus] = useState<Set<string>>(() => new Set())
  const [searchFocus, setSearchFocus] = useState<Set<string>>(() => new Set())
  const [hiddenTypes, setHiddenTypes] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    const onType = (event: Event) => {
      const type = String((event as CustomEvent).detail || '')
      if (!type) return
      const known = Object.keys(data?.counts.byType ?? {})
      if (known.length === 0) return
      setHiddenTypes(new Set(known.filter((item) => item !== type)))
    }
    window.addEventListener('story-graph-type', onType)
    return () => window.removeEventListener('story-graph-type', onType)
  }, [data])
  const [kindFilter, setKindFilter] = useState('')
  const [timelineFilter, setTimelineFilter] = useState('')
  const [locationFilter, setLocationFilter] = useState('')
  const [povFilter, setPovFilter] = useState('')
  const [emotionMin, setEmotionMin] = useState('')
  const [importanceMin, setImportanceMin] = useState('')
  const [original, setOriginal] = useState('')
  const [tensionMin, setTensionMin] = useState('')
  const [emotionMax, setEmotionMax] = useState('')
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'label' | 'full'>('label')
  const [results, setResults] = useState<SearchResult[] | null>(null)
  const [searchTotal, setSearchTotal] = useState(0)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [history, setHistory] = useState<string[]>(() => [])
  const [lastResult, setLastResult] = useState(-1)
  const [menu, setMenu] = useState<ContextMenuState | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [stale, setStale] = useState(false)
  const [layouting, setLayouting] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [oldServe, setOldServe] = useState(false)
  const [zoom, setZoom] = useState(1)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rendererRef = useRef<CanvasGraphRenderer | null>(null)
  const workerRef = useRef<Worker | null>(null)
  const requestRef = useRef(0)
  const fitPending = useRef(true)
  const viewportRef = useRef<Viewport>({ x: 0, y: 0, k: 1 })
  const dragRef = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null)
  const nodeDragRef = useRef<{ id: string; dx: number; dy: number } | null>(null)
  const [pinned, setPinned] = useState<Set<string>>(() => new Set())
  const [savedViews, setSavedViews] = useState<SavedView[]>([])
  const [activeView, setActiveView] = useState('')
  const [viewName, setViewName] = useState('')
  const [deleteDialog, setDeleteDialog] = useState<{ node: GraphNode; plan: DeletePlan; actions: Record<string, { action: string; value: string }> } | null>(null)

  const focused = useMemo(() => new Set([...manualFocus, ...searchFocus]), [manualFocus, searchFocus])

  useEffect(() => {
    window.dispatchEvent(new CustomEvent('story:graph-focus', { detail: [...focused] }))
  }, [focused])
  const filtered = useMemo(() => {
    if (!data) return data
    const nodes = data.nodes.filter((node) => {
      if (hiddenTypes.has(node.type)) return false
      if (node.type === 'entity' && kindFilter && node.attrs?.kind !== kindFilter) return false
      if (node.type === 'entity' && importanceMin !== '' && Number(node.attrs?.importance) < Number(importanceMin)) return false
      if (node.type === 'entity' && original !== '' && String(node.attrs?.original) !== original) return false
      if (node.type === 'beat' && tensionMin !== '' && Number(node.attrs?.tension) < Number(tensionMin)) return false
      if (node.type === 'beat') {
        const emotion = Number(node.attrs?.emotion)
        if (emotionMin !== '' && emotion < Number(emotionMin)) return false
        if (emotionMax !== '' && emotion > Number(emotionMax)) return false
        if (timelineFilter && String(node.attrs?.timeline_id ?? '') !== timelineFilter) return false
        if (locationFilter && String(node.attrs?.location_entity_id ?? '') !== locationFilter) return false
        if (povFilter && String(node.attrs?.pov_entity_id ?? '') !== povFilter) return false
      }
      return true
    })
    const ids = new Set(nodes.map((node) => node.id))
    return { ...data, nodes, edges: data.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)) }
  }, [data, emotionMax, emotionMin, hiddenTypes, importanceMin, kindFilter, locationFilter, original, povFilter, tensionMin, timelineFilter])
  const visible = useMemo(() => visibleGraph(filtered, folded, showShots), [filtered, folded, showShots])

  const applyViewport = useCallback((next: Viewport) => {
    viewportRef.current = next
    rendererRef.current?.setViewport(next)
    rendererRef.current?.render()
    setZoom(next.k)
  }, [])

  const load = useCallback(async (path: string) => {
    if (!path) return
    setLoading(true)
    setError('')
    setOldServe(false)
    try {
      await call('story.service.ensure', {}, 20_000)
      const [statsPayload, graphPayload] = await Promise.all([
        call<Stats>('story.stats', { path }, 30_000),
        call<GraphPayload>('story.graph', { path }, 60_000),
      ])
      setStats(statsPayload)
      setData(graphPayload)
      setTitle(statsPayload.meta?.title || '')
      document.title = statsPayload.meta?.title || '故事图谱'
      fitPending.current = true
    } catch (cause) {
      if (codeOf(cause) === 'E_SERVE_TOO_OLD') {
        setOldServe(true)
        setError('故事服务版本过旧，请升级 storyDB 后重新打开这个窗口。')
      } else {
        setError(`${codeOf(cause)}：${messageOf(cause)}`)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let disposed = false
    const onListFocus = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      if (!id) return
      setManualFocus((previous) => new Set(previous).add(id))
      setSelected(id)
    }
    window.addEventListener('story:list-focus', onListFocus)
    void sdk.whenReady.then((init) => {
      if (disposed) return
      const state = (init.state ?? {}) as GraphState
      setDbPath(state.dbPath ?? '')
      if (state.focus?.type && state.focus.id != null) {
        const id = `${state.focus.type}:${state.focus.id}`
        setManualFocus(new Set([id]))
        setSelected(id)
      }
      if (state.dbPath) void load(state.dbPath)
      else setLoading(false)
    })
    const off = sdk.onEvent('story.focus', (payload) => {
      const next = payload as { type?: string; id?: number } | null
      if (next?.type && next.id != null) {
        const id = `${next.type}:${next.id}`
        setManualFocus(new Set([id]))
        setSelected(id)
      }
    })
    return () => {
      disposed = true
      window.removeEventListener('story:list-focus', onListFocus)
      off()
    }
  }, [load])

  useEffect(() => {
    const off = sdk.onEvent('story.dbChanged', (payload) => {
      const changed = payload as { dbPath?: string } | null
      if (changed?.dbPath && changed.dbPath === dbPath) setStale(true)
    })
    return off
  }, [dbPath, load])

  visibleRef.current = visible
  selectedRef.current = selected
  focusedRef.current = focused

  // Worker：布局在后台线程，主线程只画。
  useEffect(() => {
    const worker = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' })
    workerRef.current = worker
    worker.onmessage = (event: MessageEvent<LayoutMessage>) => {
      if (event.data.requestId !== requestRef.current) return
      const next = event.data.positions
      positionsRef.current = next
      setPositions(next)
      setLayouting(false)
      const renderer = rendererRef.current
      const current = visibleRef.current
      if (renderer) {
        renderer.setData({ nodes: current.nodes, edges: current.edges, positions: next, badges: current.badges })
        const canvas = canvasRef.current
        if (fitPending.current && canvas && canvas.clientWidth > 100 && canvas.clientHeight > 100) {
          fitPending.current = false
          renderer.resize()
          renderer.fit()
          applyViewport(renderer.getViewport())
        }
        const focus = new Set(focusedRef.current)
        const selectedId = selectedRef.current
        renderer.render({ selected: selectedId ? new Set([selectedId]) : new Set(), focus, search: new Set() })
      }
    }
    worker.onerror = () => setLayouting(false)
    return () => {
      worker.terminate()
      workerRef.current = null
    }
  }, [applyViewport])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const renderer = new CanvasGraphRenderer()
    renderer.init(canvas)
    rendererRef.current = renderer
    const observer = new ResizeObserver(() => {
      renderer.resize()
      if (fitPending.current && canvas.clientWidth > 100 && canvas.clientHeight > 100) {
        fitPending.current = false
        renderer.fit()
        applyViewport(renderer.getViewport())
      }
      renderer.render()
    })
    observer.observe(canvas)
    return () => {
      observer.disconnect()
      renderer.destroy()
      rendererRef.current = null
    }
  }, [])

  useEffect(() => {
    const renderer = rendererRef.current
    if (!renderer || visible.nodes.length === 0) return
    const requestId = ++requestRef.current
    setLayouting(true)
    workerRef.current?.postMessage({
      requestId,
      nodes: visible.nodes,
      edges: visible.edges,
      previous: positionsRef.current,
      pinned: [...pinned],
      width: canvasRef.current?.clientWidth ?? 1200,
      height: canvasRef.current?.clientHeight ?? 800,
    })
    return () => {
      if (requestRef.current === requestId) requestRef.current += 1
    }
  }, [visible, pinned])

  useEffect(() => {
    const renderer = rendererRef.current
    if (!renderer) return
    renderer.setData({ nodes: visible.nodes, edges: visible.edges, positions, badges: visible.badges })
    renderer.setViewport(viewportRef.current)
    renderer.render({ selected: selected ? new Set([selected]) : new Set(), focus: focused, search: new Set() })
  }, [visible, positions, selected, focused, applyViewport])

  // 焦点节点落到视口中心。
  useEffect(() => {
    if (!selected || !positions[selected]) return
    const point = positions[selected]
    const current = viewportRef.current
    applyViewport({ x: canvasRef.current ? canvasRef.current.clientWidth / 2 - point.x * current.k : current.x, y: canvasRef.current ? canvasRef.current.clientHeight / 2 - point.y * current.k : current.y, k: current.k })
  }, [selected, positions, applyViewport])

  const screenPoint = (event: React.MouseEvent | React.WheelEvent) => {
    const rect = canvasRef.current?.getBoundingClientRect()
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) }
  }

  const onWheel = (event: React.WheelEvent) => {
    event.preventDefault()
    const point = screenPoint(event)
    const current = viewportRef.current
    const factor = Math.exp(-event.deltaY * 0.0012)
    const k = Math.min(3.5, Math.max(0.1, current.k * factor))
    const wx = (point.x - current.x) / current.k
    const wy = (point.y - current.y) / current.k
    applyViewport({ x: point.x - wx * k, y: point.y - wy * k, k })
  }

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return
    const point = screenPoint(event)
    const node = rendererRef.current?.hitTest(point.x, point.y) ?? null
    if (!node) {
      const edge = rendererRef.current?.hitTestEdge(point.x, point.y) ?? null
      if (edge) {
        setSelectedEdge(edge)
        setSelected(null)
        return
      }
    }
    if (node) {
      if (connectMode) {
        if (!connectFrom) setConnectFrom(node)
        else if (connectFrom.id !== node.id) void createConnection(connectFrom, node)
        return
      }
      setSelected(node.id)
      const world = rendererRef.current?.toWorld(point.x, point.y) ?? { x: 0, y: 0 }
      const base = positionsRef.current[node.id]
      nodeDragRef.current = base ? { id: node.id, dx: world.x - base.x, dy: world.y - base.y } : { id: node.id, dx: 0, dy: 0 }
      event.currentTarget.setPointerCapture(event.pointerId)
      if (event.shiftKey) {
        setManualFocus((previous) => {
          const next = new Set(previous)
          if (next.has(node.id)) next.delete(node.id)
          else next.add(node.id)
          return next
        })
      }
      return
    }
    setSelected(null)
    setSelectedEdge(null)
    dragRef.current = { x: event.clientX, y: event.clientY, vx: viewportRef.current.x, vy: viewportRef.current.y }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const nodeDrag = nodeDragRef.current
    if (nodeDrag) {
      const point = screenPoint(event)
      const world = rendererRef.current?.toWorld(point.x, point.y) ?? { x: 0, y: 0 }
      setPositions((previous) => ({ ...previous, [nodeDrag.id]: { x: world.x - nodeDrag.dx, y: world.y - nodeDrag.dy } }))
      setPinned((previous) => {
        if (previous.has(nodeDrag.id)) return previous
        const next = new Set(previous)
        next.add(nodeDrag.id)
        return next
      })
      return
    }
    const drag = dragRef.current
    if (!drag) return
    applyViewport({ x: drag.vx + event.clientX - drag.x, y: drag.vy + event.clientY - drag.y, k: viewportRef.current.k })
  }

  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    nodeDragRef.current = null
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (event.key === 'f' || event.key === 'F') { event.preventDefault(); fit(); return }
    if (event.key === 'l' || event.key === 'L') { event.preventDefault(); relayout(); return }
    if ((event.key === 'Delete' || event.key === 'Backspace') && (selected || selectedEdge)) {
      event.preventDefault()
      if (selectedEdge) void deleteEdge()
      else {
        const node = data?.nodes.find((item) => item.id === selected)
        if (node) void deleteNode(node)
      }
    }
  }

  const onDoubleClick = (event: React.MouseEvent<HTMLCanvasElement>) => {
    const point = screenPoint(event)
    const node = rendererRef.current?.hitTest(point.x, point.y)
    if (!node) {
      setSelectedEdge(rendererRef.current?.hitTestEdge(point.x, point.y) ?? null)
      return
    }
    if (node.type === 'episode' || node.type === 'scene') {
      setFolded((previous) => {
        const next = new Set(previous)
        if (next.has(node.id)) next.delete(node.id)
        else next.add(node.id)
        return next
      })
      return
    }
    void call('story.openDetail', { path: dbPath, type: node.type, id: node.attrs?.id ?? node.id.split(':')[1] }).catch(() => undefined)
  }

  const fit = () => {
    rendererRef.current?.fit()
    if (rendererRef.current) applyViewport(rendererRef.current.getViewport())
  }

  const relayout = () => {
    fitPending.current = true
    positionsRef.current = {}
    setPositions({})
    setPinned(new Set())
    setFolded(new Set())
    const requestId = ++requestRef.current
    setLayouting(true)
    workerRef.current?.postMessage({ requestId, nodes: visible.nodes, edges: visible.edges, width: canvasRef.current?.clientWidth ?? 1200, height: canvasRef.current?.clientHeight ?? 800 })
  }

  useEffect(() => {
    if (!dbPath) return
    try {
      const raw = localStorage.getItem(`story.graph.views:${dbPath}`)
      setSavedViews(raw ? (JSON.parse(raw) as SavedView[]) : [])
    } catch {
      setSavedViews([])
    }
  }, [dbPath])

  const persistViews = (next: SavedView[]) => {
    setSavedViews(next)
    if (dbPath) localStorage.setItem(`story.graph.views:${dbPath}`, JSON.stringify(next))
  }

  const captureView = (name: string): SavedView => ({
    id: `${Date.now()}`,
    name,
    filters: { kind: kindFilter, emotionMin, emotionMax, importanceMin, original, tensionMin, timeline: timelineFilter, location: locationFilter, pov: povFilter },
    hiddenTypes: [...hiddenTypes],
    showShots,
    folded: [...folded],
    camera: viewportRef.current,
    pinned: [...pinned],
    pinnedPositions: Object.fromEntries([...pinned].map((id) => [id, positions[id]]).filter((item): item is [string, { x: number; y: number }] => Boolean(item[1]))),
  })

  const saveView = () => {
    const name = viewName.trim() || `视图 ${savedViews.length + 1}`
    const view = captureView(name)
    const next = [...savedViews.filter((item) => item.name !== name), view].slice(-20)
    persistViews(next)
    setActiveView(view.id)
    setViewName('')
  }

  const applyView = (id: string) => {
    const view = savedViews.find((item) => item.id === id)
    if (!view) return
    setActiveView(id)
    setKindFilter(view.filters.kind)
    setEmotionMin(view.filters.emotionMin)
    setEmotionMax(view.filters.emotionMax)
    setImportanceMin(view.filters.importanceMin)
    setOriginal(view.filters.original)
    setTensionMin(view.filters.tensionMin)
    setTimelineFilter(view.filters.timeline ?? '')
    setLocationFilter(view.filters.location ?? '')
    setPovFilter(view.filters.pov ?? '')
    setHiddenTypes(new Set(view.hiddenTypes))
    setShowShots(view.showShots)
    setFolded(new Set(view.folded))
    setPinned(new Set(view.pinned))
    setPositions((previous) => ({ ...previous, ...view.pinnedPositions }))
    applyViewport(view.camera)
    fitPending.current = false
  }

  const deleteView = () => {
    if (!activeView) return
    persistViews(savedViews.filter((item) => item.id !== activeView))
    setActiveView('')
  }

  // 搜索历史与默认范围按库记忆。
  useEffect(() => {
    if (!dbPath) return
    try {
      const raw = localStorage.getItem(`story.search.history:${dbPath}`)
      setHistory(raw ? (JSON.parse(raw) as string[]) : [])
      const savedScope = localStorage.getItem(`story.search.scope:${dbPath}`)
      setScope(savedScope === 'full' ? 'full' : 'label')
    } catch {
      setHistory([])
    }
  }, [dbPath])

  const rememberScope = (next: 'label' | 'full') => {
    setScope(next)
    if (dbPath) localStorage.setItem(`story.search.scope:${dbPath}`, next)
  }

  const runSearch = useCallback(async (term: string) => {
    const q = term.trim()
    if (!q) {
      setResults(null)
      setSearchTotal(0)
      setSearchError('')
      return
    }
    setSearching(true)
    setSearchError('')
    try {
      const payload = await call<SearchPayload>('story.search', { path: dbPath, q, scope, limit: 50 }, 30_000)
      setResults(payload.results)
      setSearchTotal(payload.total)
      setHistory((previous) => {
        const next = [q, ...previous.filter((item) => item !== q)].slice(0, 10)
        if (dbPath) localStorage.setItem(`story.search.history:${dbPath}`, JSON.stringify(next))
        return next
      })
    } catch (cause) {
      setSearchError(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      setSearching(false)
    }
  }, [dbPath, scope])

  const unlessFolded = (result: SearchResult) => {
    if (!data) return
    const byId = new Map(data.nodes.map((node) => [node.id, node]))
    const ancestors = new Set<string>()
    for (const edge of data.edges) {
      if (edge.type === 'scene_episode' && edge.source === result.id) ancestors.add(edge.target)
      if (edge.type === 'shot_scene' && edge.source === result.id) ancestors.add(edge.target)
    }
    if (ancestors.size > 0) {
      setFolded((previous) => {
        const next = new Set(previous)
        for (const id of ancestors) next.delete(id)
        return next
      })
    }
    if (byId.get(result.id)?.type === 'shot' && !showShots) setShowShots(true)
  }


  const focusResult = (result: SearchResult, event?: React.MouseEvent) => {
    const id = result.id
    if (event?.metaKey || event?.ctrlKey) {
      setSearchFocus((previous) => {
        const next = new Set(previous)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    } else if (event?.shiftKey && lastResult >= 0 && results) {
      const from = Math.min(lastResult, results.indexOf(result))
      const to = Math.max(lastResult, results.indexOf(result))
      setSearchFocus((previous) => {
        const next = new Set(previous)
        for (const item of results.slice(from, to + 1)) next.add(item.id)
        return next
      })
    } else {
      setSearchFocus(new Set([id]))
    }
    setLastResult(results?.indexOf(result) ?? -1)
    setSelected(id)
    unlessFolded(result)
  }


  const toggleType = (type: string) => {
    setHiddenTypes((previous) => {
      const next = new Set(previous)
      if (next.has(type)) next.delete(type)
      else next.add(type)
      return next
    })
  }

  const clearSearch = () => {
    setQuery('')
    setResults(null)
    setSearchTotal(0)
    setSearchError('')
    setSearchFocus(new Set())
  }

  const openContext = (event: React.MouseEvent) => {
    event.preventDefault()
    const point = screenPoint(event)
    const node = rendererRef.current?.hitTest(point.x, point.y) ?? null
    const edge = node ? null : rendererRef.current?.hitTestEdge(point.x, point.y) ?? null
    setMenu({ x: event.clientX, y: event.clientY, node, edge })
  }


  const createConnection = (source: GraphNode, target: GraphNode) => {
    if (source.type === 'entity' && target.type === 'entity') {
      setConnectDialog({ source, target, kind: 'relation', subtype: 'related', directed: true })
    } else if (source.type === 'fact' && target.type === 'beat') {
      const entity = (data?.nodes ?? []).find((node) => node.type === 'entity')
      setConnectDialog({ source, target, kind: 'knowledge', subtype: 'knows', directed: true, entityId: entity?.id.split(':')[1], state: 'knows' })
    } else if (source.type === 'beat' && target.type === 'beat') {
      setConnectDialog({ source, target, kind: 'beat_edge', subtype: 'causes', directed: true })
    } else if (source.type === 'entity' && target.type === 'beat') {
      setConnectDialog({ source, target, kind: 'beat_entity', subtype: 'actor', directed: true })
    } else if (source.type === 'beat' && target.type === 'entity') {
      setConnectDialog({ source, target, kind: 'beat_entity', subtype: 'actor', directed: true })
    } else {
      setError('这两类节点之间暂没有可用的直接连线。')
    }
  }

  const confirmConnection = async () => {
    if (!connectDialog || !dbPath) return
    const { source, target, kind, subtype, directed } = connectDialog
    const sid = Number(source.id.split(':')[1])
    const tid = Number(target.id.split(':')[1])
    try {
      if (kind === 'relation') {
        await call('story.createRecord', { path: dbPath, type: 'relation', fields: { from_entity_id: directed ? sid : tid, to_entity_id: directed ? tid : sid, kind: subtype || 'related', directed: 1, strength: 3 } }, 20_000)
      } else if (kind === 'alias') {
        await call('story.createRecord', { path: dbPath, type: 'alias', fields: { target_entity_id: sid, from_entity_id: tid, alias: connectDialog.alias || source.label, type: subtype || 'nickname' } }, 20_000)
      } else if (kind === 'knowledge') {
        await call('story.createRecord', { path: dbPath, type: 'knowledge', fields: { fact_id: sid, entity_id: Number(connectDialog.entityId), state: connectDialog.state || 'knows', since_beat_id: tid } }, 20_000)
      } else if (kind === 'beat_edge') {
        await call('story.mutateRows', { path: dbPath, table: 'T2_3_beat_edge', body: { inserts: [{ values: { from_beat_id: directed ? sid : tid, to_beat_id: directed ? tid : sid, kind: subtype } }] } }, 20_000)
      } else {
        await call('story.mutateRows', { path: dbPath, table: 'T2_2_beat_entity', body: { inserts: [{ values: { beat_id: source.type === 'beat' ? sid : tid, entity_id: source.type === 'entity' ? sid : tid, role: subtype } }] } }, 20_000)
      }
      setConnectDialog(null)
      setConnectFrom(null)
      setConnectMode(false)
      await load(dbPath)
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const deleteNode = async (node: GraphNode) => {
    if (!dbPath) return
    const [type, rawId] = node.id.split(':')
    const id = Number(rawId)
    try {
      const plan = await call<DeletePlan>('story.deletePlan', { path: dbPath, type, id }, 20_000)
      const counts = plan.counts ?? {}
      const blockers = plan.blockers ?? []
      const actions = Object.fromEntries(blockers.map((item) => [`${item.table}.${item.column}`, { action: item.notNull ? 'delete' : 'null', value: '' }]))
      setDeleteDialog({ node, plan, actions })
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const confirmDelete = async () => {
    if (!deleteDialog || !dbPath) return
    const [type, rawId] = deleteDialog.node.id.split(':')
    const actions = Object.entries(deleteDialog.actions).map(([key, value]) => {
      const [table, column] = key.split('.')
      return { table, column, action: value.action, ...(value.action === 'reassign' ? { value: value.value } : {}) }
    })
    try {
      await call('story.deleteRecord', { path: dbPath, type, id: Number(rawId), body: { actions } }, 30_000)
      setDeleteDialog(null)
      setManualFocus((previous) => { const next = new Set(previous); next.delete(deleteDialog.node.id); return next })
      setSearchFocus((previous) => { const next = new Set(previous); next.delete(deleteDialog.node.id); return next })
      await load(dbPath)
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const openEdgeEdit = async () => {
    if (!selectedEdge || !dbPath) return
    const table = selectedEdge.attrs?.table
    const pk = selectedEdge.attrs?.pk
    if (!table || !pk) return
    try {
      const filters = Object.entries(pk as Record<string, unknown>).map(([column, value]) => ({ column, op: 'eq', value }))
      const result = await call<{ columns: EdgeColumn[]; rows: Record<string, unknown>[] }>('story.rows', { path: dbPath, table, filters, limit: 1 }, 20_000)
      const row = result.rows[0]
      if (!row) throw new Error('这一行已经不存在')
      setEdgeEdit({ table: String(table), pk: pk as Record<string, unknown>, columns: result.columns, original: { ...row }, values: { ...row } })
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const saveEdgeEdit = async () => {
    if (!edgeEdit || !dbPath) return
    const changes: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(edgeEdit.values)) {
      if (value === edgeEdit.original[key]) continue
      const column = edgeEdit.columns.find((item) => item.name === key)
      const numeric = column?.type === 'INTEGER' || column?.type === 'REAL' || column?.type === 'NUMERIC'
      changes[key] = value === '' ? null : numeric ? Number(value) : value
    }
    if (Object.keys(changes).length === 0) { setEdgeEdit(null); return }
    setEdgeSaving(true)
    try {
      await call('story.mutateRows', { path: dbPath, table: edgeEdit.table, body: { updates: [{ pk: edgeEdit.pk, values: changes, base: edgeEdit.original }] } }, 20_000)
      setEdgeEdit(null)
      setSelectedEdge(null)
      await load(dbPath)
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      setEdgeSaving(false)
    }
  }

  const deleteEdge = async () => {
    if (!selectedEdge || !dbPath) return
    const table = selectedEdge.attrs?.table
    const pk = selectedEdge.attrs?.pk
    if (!table || !pk) {
      setError('这条边由节点字段派生，请到端点详情里修改。')
      return
    }
    const query = Object.entries(pk as Record<string, unknown>).map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join(',')
    try {
      const plan = await call<{ counts?: { cascade?: number; blockers?: number } }>('story.tableDeletePlan', { path: dbPath, table, pk: query }, 20_000)
      const choice = await sdk.confirm({ title: '删除关系行', message: `删除 ${String(table)} 这一行？`, detail: `级联 ${plan.counts?.cascade ?? 0} 行；阻塞引用 ${plan.counts?.blockers ?? 0} 行。`, buttons: ['取消', '删除'], cancelId: 0, defaultId: 0 })
      if (choice !== 1) return
      await call('story.deleteTableRow', { path: dbPath, table, pk: query, body: { actions: [] } }, 30_000)
      setSelectedEdge(null)
      await load(dbPath)
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    }
  }

  const openDetail = (node: GraphNode) => {
    setMenu(null)
    void call('story.openDetail', { path: dbPath, type: node.type, id: node.attrs?.id ?? node.id.split(':')[1] }).catch(() => undefined)
  }

  const toggleFocus = (node: GraphNode) => {
    setManualFocus((previous) => {
      const next = new Set(previous)
      if (next.has(node.id)) next.delete(node.id)
      else next.add(node.id)
      return next
    })
    setMenu(null)
  }

  const copy = (text: string) => {
    void navigator.clipboard.writeText(text).catch(() => undefined)
    setMenu(null)
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenu(null)
        setAddOpen(false)
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        ;(document.querySelector('.graph-search input') as HTMLInputElement | null)?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const focusCount = focused.size
  const visibleCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const node of visible.nodes) counts[node.type] = (counts[node.type] ?? 0) + 1
    return counts
  }, [visible.nodes])

  return (
    <div className="graph-app">
      <header className="graph-head">
        <div>
          <p className="eyebrow">故事图谱</p>
          <h1>{title || (loading ? '正在读取…' : '未命名故事')}</h1>
          <p className="path">{dbPath || '没有指定故事库'}</p>
        </div>
        <div className="graph-meta">
          {stats?.meta?.schemaVersion != null && <span>schema v{stats.meta.schemaVersion}</span>}
          {data && <span>{visible.nodes.length} / {data.nodes.length} 节点 · {visible.edges.length} 边</span>}
          {focusCount > 0 && <span>{focusCount} 个聚焦</span>}
        </div>
      </header>

      {oldServe && <div className="banner warn">请升级 storyDB：当前服务缺少 v2 接口。</div>}
      {error && !oldServe && <div className="banner error">{error}</div>}
      {stale && <div className="banner warn">库已在外部更新。<button onClick={() => { setStale(false); setPositions({}); void load(dbPath) }}>刷新图谱</button></div>}

      <div className="graph-toolbar">
        <button onClick={fit}>适配窗口</button>
        <button onClick={relayout}>重新布局</button>
        <button className={connectMode ? 'active' : ''} onClick={() => { setConnectMode((value) => !value); setConnectFrom(null) }}>连线</button>
        {connectMode && <span className="toolbar-hint">{connectFrom ? `已选 ${connectFrom.label}，点第二个节点` : '点两个节点建立关系'}</span>}
        <label className="toggle"><input type="checkbox" checked={showShots} onChange={(event) => setShowShots(event.target.checked)} /> 显示镜头</label>
        <div className="graph-search">
          <input
            value={query}
            placeholder="搜索节点（标题 / 全表）"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' && results && results.length > 0) {
                event.preventDefault()
                setLastResult((previous) => (previous + 1) % results.length)
              } else if (event.key === 'ArrowUp' && results && results.length > 0) {
                event.preventDefault()
                setLastResult((previous) => (previous <= 0 ? results.length - 1 : previous - 1))
              } else if (event.key === 'Enter') {
                if (results && lastResult >= 0 && results[lastResult]) focusResult(results[lastResult])
                else void runSearch(query)
              } else if (event.key === 'Escape') clearSearch()
            }}
          />
          <select value={scope} onChange={(event) => rememberScope(event.target.value as 'label' | 'full')} title="搜索范围">
            <option value="label">标题</option>
            <option value="full">全表</option>
          </select>
          <button onClick={() => void runSearch(query)} disabled={searching}>{searching ? '搜索中…' : '搜索'}</button>
          {results && <button onClick={clearSearch}>清除</button>}
        </div>
        <select className="toolbar-select" value={kindFilter} onChange={(event) => setKindFilter(event.target.value)} title="实体类型"><option value="">实体：全部</option>{['character','location','faction','item','concept','organization','creature','event','other'].map((kind) => <option key={kind} value={kind}>{kind}</option>)}</select>
        <input className="toolbar-number" type="number" placeholder="情绪≥" value={emotionMin} onChange={(event) => setEmotionMin(event.target.value)} />
        <input className="toolbar-number" type="number" placeholder="情绪≤" value={emotionMax} onChange={(event) => setEmotionMax(event.target.value)} />
        <input className="toolbar-number" type="number" min={1} max={5} placeholder="重要度≥" value={importanceMin} onChange={(event) => setImportanceMin(event.target.value)} />
        <select className="toolbar-select" value={original} onChange={(event) => setOriginal(event.target.value)} title="是否原创"><option value="">原创：全部</option><option value="1">原创</option><option value="0">非原创</option></select>
        <input className="toolbar-number" type="number" min={0} max={10} placeholder="张力≥" value={tensionMin} onChange={(event) => setTensionMin(event.target.value)} />
        <select className="toolbar-select" value={timelineFilter} onChange={(event) => setTimelineFilter(event.target.value)} title="所属时间线"><option value="">时间线：全部</option>{(data?.nodes ?? []).filter((node) => node.type === 'timeline').map((node) => <option key={node.id} value={String(node.attrs?.id ?? node.id.split(':')[1])}>{node.label}</option>)}</select>
        <select className="toolbar-select" value={locationFilter} onChange={(event) => setLocationFilter(event.target.value)} title="拍地点"><option value="">地点：全部</option>{(data?.nodes ?? []).filter((node) => node.type === 'entity').map((node) => <option key={node.id} value={String(node.attrs?.id ?? node.id.split(':')[1])}>{node.label}</option>)}</select>
        <select className="toolbar-select" value={povFilter} onChange={(event) => setPovFilter(event.target.value)} title="拍视角"><option value="">视角：全部</option>{(data?.nodes ?? []).filter((node) => node.type === 'entity').map((node) => <option key={node.id} value={String(node.attrs?.id ?? node.id.split(':')[1])}>{node.label}</option>)}</select>
        {(kindFilter || timelineFilter || locationFilter || povFilter || emotionMin || emotionMax || importanceMin || original || tensionMin) && <button onClick={() => { setKindFilter(''); setTimelineFilter(''); setLocationFilter(''); setPovFilter(''); setEmotionMin(''); setEmotionMax(''); setImportanceMin(''); setOriginal(''); setTensionMin('') }}>清筛选</button>}
        <select className="toolbar-select" value={activeView} onChange={(event) => applyView(event.target.value)} title="视图">
          <option value="">视图：当前</option>
          {savedViews.map((view) => <option key={view.id} value={view.id}>{view.name}</option>)}
        </select>
        <input className="toolbar-number view-name" value={viewName} placeholder="视图名" onChange={(event) => setViewName(event.target.value)} />
        <button onClick={saveView}>保存视图</button>
        {activeView && <button onClick={deleteView}>删除视图</button>}
        <span className="toolbar-hint">滚轮缩放 · 拖拽平移 · 双击章节/场景折叠 · Shift 多选聚焦</span>
        <span className="zoom">{Math.round(zoom * 100)}%</span>
      </div>

      {results && (
        <aside className="graph-search-results">
          <header><b>搜索结果</b><span>{results.length} / {searchTotal}</span></header>
          {searchError && <p className="error">{searchError}</p>}
          {results.length === 0 && <p className="muted">没有匹配的节点。</p>}
          <ul>
            {results.map((result) => {
              const disabled = hiddenTypes.has(result.type)
              return (
                <li key={result.id} className={`${searchFocus.has(result.id) ? 'active' : ''}${lastResult === results.indexOf(result) ? ' keyboard-active' : ''}`}>
                  <button
                    disabled={disabled}
                    onClick={(event) => focusResult(result, event)}
                    title={disabled ? '该类型已被过滤，先在图例中恢复' : (result.snippet || result.label)}
                  >
                    <span className="tag">{NODE_LABELS[result.type] ?? result.type}</span>
                    <b>{result.label}</b>
                    <small>{result.matchedField && result.matchedField !== 'label' ? `${result.matchedField}: ` : ''}{result.snippet ?? ''}</small>
                  </button>
                </li>
              )
            })}
          </ul>
          {searchFocus.size > 0 && <footer><button onClick={() => setSearchFocus(new Set())}>清除搜索聚焦</button></footer>}
        </aside>
      )}

      <div className="graph-canvas-wrap">
        <canvas
          ref={canvasRef}
          className="graph-canvas"
          onWheel={onWheel}
          onPointerDown={(event) => { event.currentTarget.focus(); onPointerDown(event) }}
          onKeyDown={onKeyDown}
          tabIndex={0}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={onDoubleClick}
          onContextMenu={openContext}
        />
        {layouting && <div className="graph-loading">正在布局…</div>}
        {!loading && data && data.nodes.length === 0 && <div className="graph-empty">这个库里还没有可显示的节点。</div>}
        <div className="graph-add">
          <button className="graph-add-button" onClick={() => setAddOpen((open) => !open)} title="新增项目">+</button>
          {addOpen && (
            <div className="graph-add-menu">
              {Object.entries(NODE_LABELS).map(([type, label]) => (
                <button key={type} onClick={() => {
                  setAddOpen(false)
                  void call('story.openDetail', { path: dbPath, type, draft: true }).catch(() => undefined)
                }}>{label}</button>
              ))}
            </div>
          )}
        </div>
      </div>

      <footer className="graph-foot">
        <div className="legend">
          <button className="legend-reset" onClick={() => { setHiddenTypes(new Set()); setKindFilter(''); setTimelineFilter(''); setLocationFilter(''); setPovFilter(''); setEmotionMin(''); setEmotionMax(''); setImportanceMin(''); setOriginal(''); setTensionMin('') }}>全部</button>
          {Object.entries(NODE_LABELS).map(([type, label]) => {
            const count = data?.nodes.filter((node) => node.type === type).length ?? 0
            const hidden = hiddenTypes.has(type)
            return (
              <button key={type} className={`legend-item${hidden ? ' off' : ''}`} onClick={() => toggleType(type)} title={hidden ? '点击恢复' : '点击隐藏'}>
                <i style={{ background: hidden ? '#c9c4b8' : (NODE_COLORS[type] ?? '#8b877d') }} />{label}<b>{count}</b>
              </button>
            )
          })}
        </div>
        <div className="hint">{selected ? `选中 ${selected}` : '未选中'} · {focused.size} 聚焦 · {Math.round(zoom * 100)}% · {hiddenTypes.size ? `${hiddenTypes.size} 类已隐藏` : '全部类型'} · {filtered && data ? `${data.nodes.length - filtered.nodes.length} 个被筛选` : ''}</div>
      </footer>

      {menu && (
        <div className="graph-menu" style={{ left: menu.x, top: menu.y }} onClick={() => setMenu(null)}>
          {menu.edge ? (
            <>
              <button onClick={() => { setSelectedEdge(menu.edge!); setMenu(null) }}>打开检查器</button>
              <button onClick={() => { copy(menu.edge!.id) }}>复制 ID</button>
            </>
          ) : menu.node ? (
            <>
              <button onClick={() => openDetail(menu.node!)}>打开详情</button>
              <button onClick={() => toggleFocus(menu.node!)}>{manualFocus.has(menu.node!.id) ? '取消聚焦' : '聚焦'}</button>
              <button onClick={() => copy(menu.node!.label)}>复制名称</button>
              <button onClick={() => copy(menu.node!.id)}>复制 ID</button>
              <button className="danger" onClick={() => { const node = menu.node!; setMenu(null); void deleteNode(node) }}>删除</button>
            </>
          ) : (
            <>
              <button onClick={() => { setMenu(null); fit() }}>适应窗口</button>
              <button onClick={() => { setMenu(null); relayout() }}>重新布局</button>
              <button onClick={() => { setMenu(null); setManualFocus(new Set()); setSearchFocus(new Set()) }}>清除聚焦</button>
              <button onClick={() => { setMenu(null); clearSearch() }}>清除搜索</button>
            </>
          )}
        </div>
      )}
      {selectedEdge && (() => {
        const source = data?.nodes.find((node) => node.id === selectedEdge.source)
        const target = data?.nodes.find((node) => node.id === selectedEdge.target)
        const attrs = selectedEdge.attrs ?? {}
        const table = attrs.table ? String(attrs.table) : ''
        return (
          <aside className="edge-inspector">
            <header><b>{selectedEdge.type}</b><button onClick={() => setSelectedEdge(null)}>关闭</button></header>
            <p>{source?.label ?? selectedEdge.source} → {target?.label ?? selectedEdge.target}</p>
            {selectedEdge.label && <p className="muted">标签：{selectedEdge.label}</p>}
            {Object.entries(attrs).filter(([key]) => key !== 'table' && key !== 'pk').map(([key, value]) => <p key={key}><code>{key}</code> {String(value)}</p>)}
            {table ? <><p className="muted">表：{table}</p><button onClick={() => void openEdgeEdit()}>编辑关系</button><button className="danger" onClick={() => void deleteEdge()}>删除这条关系</button></> : <p className="muted">由节点字段派生，请到端点详情修改。</p>}
          </aside>
        )
      })()}
      {connectDialog && (
        <div className="graph-modal" role="dialog" aria-label="建立关系">
          <div className="graph-modal-card">
            <h2>连接「{connectDialog.source.label}」→「{connectDialog.target.label}」</h2>
            <div className="edge-edit-form">
              {connectDialog.source.type === 'entity' && connectDialog.target.type === 'entity' && <label><span>连接类型</span><select value={connectDialog.kind} onChange={(event) => setConnectDialog({ ...connectDialog, kind: event.target.value as ConnectDialog['kind'], subtype: event.target.value === 'alias' ? 'nickname' : 'related' })}><option value="relation">关系</option><option value="alias">称谓</option></select></label>}
              <label><span>{connectDialog.kind === 'relation' ? '关系 kind' : connectDialog.kind === 'alias' ? '称谓类型' : connectDialog.kind === 'knowledge' ? '知晓状态' : '关系类型'}</span>
                {connectDialog.kind === 'relation' && <input value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })} placeholder="kind，如 related" />}
                {connectDialog.kind === 'alias' && <select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>{['formal','intimate','mocking','official','kinship','hostile','nickname','title','screen_name','pen_name','code_name','misname','other'].map((type) => <option key={type} value={type}>{type}</option>)}</select>}
                {connectDialog.kind === 'knowledge' && <select value={connectDialog.state} onChange={(event) => setConnectDialog({ ...connectDialog, state: event.target.value })}>{['knows','suspects','unaware','misled'].map((state) => <option key={state} value={state}>{state}</option>)}</select>}
                {connectDialog.kind === 'beat_edge' && <select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>{['causes','enables','blocks','prevents','echoes'].map((kind) => <option key={kind} value={kind}>{kind}</option>)}</select>}
                {connectDialog.kind === 'beat_entity' && <select value={connectDialog.subtype} onChange={(event) => setConnectDialog({ ...connectDialog, subtype: event.target.value })}>{['actor','witness','mentioned','location'].map((role) => <option key={role} value={role}>{role}</option>)}</select>}
              </label>
              {connectDialog.kind === 'alias' && <label><span>称谓</span><input value={connectDialog.alias ?? ''} placeholder={connectDialog.source.label} onChange={(event) => setConnectDialog({ ...connectDialog, alias: event.target.value })} /></label>}
              {connectDialog.kind === 'knowledge' && <label><span>知晓实体</span><select value={connectDialog.entityId ?? ''} onChange={(event) => setConnectDialog({ ...connectDialog, entityId: event.target.value })}>{(data?.nodes ?? []).filter((node) => node.type === 'entity').map((node) => <option key={node.id} value={node.id.split(':')[1]}>{node.label}</option>)}</select></label>}
              {connectDialog.kind !== 'beat_entity' && connectDialog.kind !== 'alias' && connectDialog.kind !== 'knowledge' && <label><span>方向</span><select value={connectDialog.directed ? 'forward' : 'reverse'} onChange={(event) => setConnectDialog({ ...connectDialog, directed: event.target.value === 'forward' })}><option value="forward">正向</option><option value="reverse">反向</option></select></label>}
            </div>
            <footer><button onClick={() => setConnectDialog(null)}>取消</button><button className="primary" onClick={() => void confirmConnection()}>创建</button></footer>
          </div>
        </div>
      )}
      {edgeEdit && (
        <div className="graph-modal" role="dialog" aria-label="编辑关系">
          <div className="graph-modal-card">
            <h2>编辑 {edgeEdit.table}</h2>
            <div className="edge-edit-form">
              {edgeEdit.columns.filter((column) => !column.primaryKey && !column.readonly).map((column) => (
                <label key={column.name}>
                  <span>{column.name}</span>
                  {column.enum ? (
                    <select value={String(edgeEdit.values[column.name] ?? '')} onChange={(event) => setEdgeEdit({ ...edgeEdit, values: { ...edgeEdit.values, [column.name]: event.target.value } })}>
                      <option value="">（空）</option>
                      {column.enum.map((option) => <option key={option} value={option}>{option}</option>)}
                    </select>
                  ) : (
                    <input value={String(edgeEdit.values[column.name] ?? '')} onChange={(event) => setEdgeEdit({ ...edgeEdit, values: { ...edgeEdit.values, [column.name]: event.target.value } })} />
                  )}
                </label>
              ))}
            </div>
            <footer><button onClick={() => setEdgeEdit(null)}>取消</button><button className="primary" disabled={edgeSaving} onClick={() => void saveEdgeEdit()}>{edgeSaving ? '保存中…' : '保存'}</button></footer>
          </div>
        </div>
      )}
      {deleteDialog && (
        <div className="graph-modal" role="dialog" aria-label="删除确认">
          <div className="graph-modal-card">
            <h2>删除「{deleteDialog.node.label}」</h2>
            <p className="muted">级联删除 {deleteDialog.plan.counts?.cascade ?? 0} 行；软引用 {deleteDialog.plan.counts?.softRefs ?? 0} 行会按默认值重置。</p>
            {deleteDialog.plan.blockers?.map((blocker) => {
              const key = `${blocker.table}.${blocker.column}`
              const choice = deleteDialog.actions[key]
              return (
                <div className="delete-blocker" key={key}>
                  <code>{key}</code>
                  <span>{blocker.count} 行引用</span>
                  <select value={choice?.action ?? 'null'} onChange={(event) => setDeleteDialog((previous) => previous ? { ...previous, actions: { ...previous.actions, [key]: { ...previous.actions[key]!, action: event.target.value } } } : previous)}>
                    <option value="delete">一并删除</option>
                    {!blocker.notNull && <option value="null">置空</option>}
                    <option value="reassign">改挂到…</option>
                  </select>
                  {choice?.action === 'reassign' && <input value={choice.value} placeholder="目标主键 id" onChange={(event) => setDeleteDialog((previous) => previous ? { ...previous, actions: { ...previous.actions, [key]: { ...previous.actions[key]!, value: event.target.value } } } : previous)} />}
                </div>
              )
            })}
            <div className="graph-modal-actions">
              <button onClick={() => setDeleteDialog(null)}>取消</button>
              <button className="danger" onClick={() => void confirmDelete()}>确认删除</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
