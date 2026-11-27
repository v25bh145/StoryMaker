import { useDeleteRecord } from '../DeleteRecord'
import { useEffect, useMemo, useRef, useState } from 'react'
import { call, messageOf } from '../api'
import { GRAPH_FIELDS, nodeLabel, NODE_TYPES } from '../copy'
import { useGraphActions } from './Actions'
import { GraphCanvas, type CanvasControls } from './Canvas'
import { NODE_COLORS, neighborhood, type GraphEdge, type GraphNode, type GraphPayload } from './model'
import { matchesConditions, TypeConditions, type Filters, type Condition } from './Filters'
import './graph.css'

export interface GraphLocation { id: string }

interface SearchResult {
  id: string
  label: string
  snippet: string
  matchedField: string
}

export interface RawMatch { table: string; field: string; value: string; snippet: string }
interface SearchPayload { results: SearchResult[]; rawMatches?: RawMatch[] }
interface SavedView { name: string; types: string[]; filters?: Filters; filter?: Pick<Condition, 'field' | 'value'> }

const RESULT_PAGE = 50
const EMPTY_NODES: GraphNode[] = []
const EMPTY_EDGES: GraphEdge[] = []

interface Props {
  dbPath: string
  data: GraphPayload | null
  center?: string
  location?: GraphLocation | null
  onChange: () => void
  onRawMatch?: (match: RawMatch) => void
}

export function GraphApp({ dbPath, data, center, location, onChange, onRawMatch }: Props) {
  const [hops, setHops] = useState(1)
  const [types, setTypes] = useState<string[]>([])
  const [filters, setFilters] = useState<Filters>({})
  const [filterType, setFilterType] = useState('')
  const [scope, setScope] = useState<'label' | 'full'>('label')
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchPayload | null>(null)
  const [error, setError] = useState('')
  const [resultLimit, setResultLimit] = useState(RESULT_PAGE)
  const [searching, setSearching] = useState(false)
  const [selected, setSelected] = useState<string | null>(center ?? null)
  const [menu, setMenu] = useState<{ x: number; y: number; node: GraphNode | null; edge: GraphEdge | null } | null>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const canvas = useRef<CanvasControls>(null)
  const [viewName, setViewName] = useState('')
  const [savedName, setSavedName] = useState('')
  const viewKey = `story.graph.filters:${dbPath}`
  const [views, setViews] = useState<SavedView[]>(() => {
    try { return JSON.parse(localStorage.getItem(viewKey) ?? '[]') as SavedView[] }
    catch { return [] }
  })
  const actions = useGraphActions(dbPath, data, onChange, setError)
  const removal = useDeleteRecord(dbPath, onChange, setError)
  const deleteNode = (node: GraphNode) => void removal.open({ type: node.type, id: Number(node.id.split(':')[1]), label: node.label })

  const layout = useMemo(() => {
    const nodes = data?.nodes ?? EMPTY_NODES
    const edges = data?.edges ?? EMPTY_EDGES
    const ids = center ? neighborhood(center, hops, edges) : new Set(nodes.map((node) => node.id))
    const scopedNodes = nodes.filter((node) => ids.has(node.id))
    const existing = new Set(scopedNodes.map((node) => node.id))
    return { nodes: scopedNodes, edges: edges.filter((edge) => existing.has(edge.source) && existing.has(edge.target)), center }
  }, [data, center, hops])
  const groups = useMemo(() => {
    const byType: Record<string, GraphNode[]> = {}
    for (const node of layout.nodes) (byType[node.type] ??= []).push(node)
    return byType
  }, [layout])
  const visibleFilterTypes = [...new Set(types.length ? types : [filterType, ...Object.keys(filters).filter((type) => filters[type]?.length)])]
    .filter((type) => groups[type])
  const typed = useMemo(() => layout.nodes.filter((node) => types.length === 0 || types.includes(node.type)), [layout, types])
  const filtered = useMemo(() => typed.filter((node) => matchesConditions(node, filters[node.type] ?? [])), [typed, filters])
  const filteredIds = useMemo(() => new Set(filtered.map((node) => node.id)), [filtered])
  const matches = useMemo(() => (results?.results ?? []).filter((item) => filteredIds.has(item.id)), [filteredIds, results])
  const visible = useMemo(() => {
    const ids = new Set(results ? matches.map((item) => item.id) : filteredIds)
    if (center) ids.add(center)
    return { nodes: layout.nodes.filter((node) => ids.has(node.id)), edges: layout.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)) }
  }, [layout, filteredIds, center, results, matches])

  useEffect(() => {
    const term = query.trim()
    setResultLimit(RESULT_PAGE)
    if (!term) {
      setResults(null)
      setSearching(false)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      void call<SearchPayload>('story.search', { path: dbPath, q: term, scope, all: true }, 30_000)
        .then((payload) => { if (!cancelled) setResults(payload) })
        .catch((cause) => { if (!cancelled) { setResults(null); setError(messageOf(cause)) } })
        .finally(() => { if (!cancelled) setSearching(false) })
    }, 230)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [dbPath, query, scope, data])

  useEffect(() => {
    if (!location) return
    setTypes([])
    setFilters({})
    setQuery('')
    setResults(null)
    setSelected(location.id)
    canvas.current?.locate(location.id)
  }, [location])

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [])

  const open = (node: GraphNode) => {
    if (node.id !== center) void call('story.openDetail', { path: dbPath, type: node.type, id: Number(node.id.split(':')[1]) }).catch((cause) => setError(messageOf(cause)))
  }
  const locate = (id: string) => {
    setSelected(id)
    canvas.current?.locate(id)
  }
  const selectedNode = visible.nodes.find((node) => node.id === selected)
  const connected = selectedNode ? visible.edges.filter((edge) => edge.source === selectedNode.id || edge.target === selectedNode.id).length : 0
  const saveViews = (next: SavedView[]) => {
    localStorage.setItem(viewKey, JSON.stringify(next))
    setViews(next)
  }
  const rawMatches = !center && onRawMatch ? results?.rawMatches ?? [] : []
  const searchCount = matches.length + rawMatches.length
  const firstResult = matches[0]
  const focusFirstResult = () => {
    const first = document.getElementById('graph-first-result')
    first?.focus()
  }

  return (
    <div className="graph-app" onClick={() => { if (menu) setMenu(null) }}>
      <header className="graph-toolbar">
        <form className="graph-search" role="search" onSubmit={(event) => { event.preventDefault(); if (firstResult) locate(firstResult.id) }}>
          <select aria-label="搜索范围" value={scope} onChange={(event) => setScope(event.target.value as typeof scope)}>
            <option value="label">标题搜索</option><option value="full">全库搜索</option>
          </select>
          <input ref={searchInput} aria-label="搜索节点" placeholder={scope === 'label' ? '输入节点标题' : '输入任意字段值'} value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'ArrowDown') { event.preventDefault(); focusFirstResult() } }} />
          {query && <button type="button" onClick={() => { setQuery(''); setResults(null); searchInput.current?.focus() }}>清除</button>}
        </form>
        {center && <select aria-label="关联范围" value={hops} onChange={(event) => setHops(Number(event.target.value))}><option value={1}>直接关联</option><option value={2}>两层关联</option></select>}
        {!center && <>
          <select aria-label="新增节点" value="" onChange={(event) => {
            void call('story.openDetail', { path: dbPath, type: event.target.value, draft: true }).catch((cause) => setError(messageOf(cause)))
          }}>
            <option value="" disabled>＋ 新增节点</option>
            {NODE_TYPES.map((type) => <option key={type} value={type}>{nodeLabel(type)}</option>)}
          </select>
        </>}
      </header>
      {error && <div className="banner error">{error}<button onClick={() => setError('')}>关闭</button></div>}
      <div className="graph-workspace">
        <aside className="graph-filters" aria-label="图谱筛选">
          <div className="graph-filter-title"><b>节点类型</b><button disabled={!types.length && !Object.values(filters).some((conditions) => conditions.length)} onClick={() => { setTypes([]); setFilters({}) }}>重置</button></div>
          <div className="graph-types">
            {Object.entries(groups).map(([type, nodes]) => (
              <button key={type} aria-pressed={types.includes(type)} onClick={() => {
                setTypes((previous) => previous.includes(type) ? previous.filter((item) => item !== type) : [...previous, type])
              }}><i style={{ background: NODE_COLORS[type] }} />{nodeLabel(type)}<small>{nodes.length}</small></button>
            ))}
          </div>
          <details className="graph-views graph-conditions" open><summary>各类型值筛选</summary>
            {!types.length && <select aria-label="添加类型条件" value={filterType} onChange={(event) => setFilterType(event.target.value)}>
              <option value="">选择节点类型</option>
              {Object.keys(groups).map((type) => <option key={type} value={type}>{nodeLabel(type)}</option>)}
            </select>}
            {visibleFilterTypes.map((type) => <TypeConditions key={type} type={type}
              nodes={groups[type] ?? []} conditions={filters[type] ?? []}
              onChange={(conditions) => setFilters((current) => ({ ...current, [type]: conditions }))} />)}
          </details>
          {!center && <details className="graph-views"><summary>筛选视图</summary>
            {views.length > 0 && <select aria-label="已保存视图" value={savedName} onChange={(event) => {
              setSavedName(event.target.value)
              const view = views.find((item) => item.name === event.target.value)
              if (view) {
                setTypes(view.types)
                const legacy = view.filter
                setFilters(view.filters ?? (legacy?.field && legacy.value
                  ? Object.fromEntries((view.types.length ? view.types : Object.keys(groups)).map((type) => [type, [{ ...legacy, op: 'eq' as const }]]))
                  : {}))
              }
            }}><option value="">选择视图</option>{views.map((view) => <option key={view.name}>{view.name}</option>)}</select>}
            {savedName && <button onClick={() => {
              saveViews(views.filter((item) => item.name !== savedName))
              setSavedName('')
            }}>删除视图</button>}
            <form onSubmit={(event) => {
              event.preventDefault()
              const name = viewName.trim()
              if (!name) return
              const next = [...views.filter((item) => item.name !== name), { name, types, filters }]
              saveViews(next)
              setSavedName(name)
              setViewName('')
            }}><input aria-label="视图名称" value={viewName} onChange={(event) => setViewName(event.target.value)} placeholder="视图名称" /><button>保存视图</button></form>
          </details>}
        </aside>
        <div className="graph-main">
          <GraphCanvas ref={canvas} layout={layout} nodes={visible.nodes} edges={visible.edges} active={selected}
            selection={selectedNode ? { id: selectedNode.id, content: <>
              <small>{nodeLabel(selectedNode.type)} · ID {selectedNode.id.split(':')[1]} · {connected} 条可见连线</small>
              <strong>{selectedNode.label}</strong>
              {Object.entries(selectedNode.attrs ?? {}).filter(([field, value]) => field in GRAPH_FIELDS && value != null && value !== '').slice(0, 3).map(([field, value]) =>
                <span key={field}>{GRAPH_FIELDS[field]} · {String(value)}</span>)}
              <div><button onClick={() => locate(selectedNode.id)}>居中</button>{selectedNode.id !== center && <button onClick={() => open(selectedNode)}>打开详情</button>}</div>
            </> } : undefined}
            onSelect={(node) => setSelected(node?.id ?? null)}
            onDrop={actions.dropNode}
            onOpen={open} onDelete={() => { if (selectedNode && !center) deleteNode(selectedNode) }}
            onMenu={(event, node, edge) => setMenu({ x: Math.min(event.clientX, window.innerWidth - 165), y: Math.min(event.clientY, window.innerHeight - 142), node, edge })}
          />
          {data && !searching && visible.nodes.length === 0 && <p className="graph-stage-message graph-empty">{layout.nodes.length ? '没有匹配的节点' : '这个库里还没有可显示的节点'}</p>}
          {query.trim() && <aside className="graph-inspector">
            {query.trim() && <div className="graph-search-results">
              <b aria-live="polite">{searching ? '正在搜索…' : `${searchCount} 个结果`}</b>
              <ul>{matches.slice(0, resultLimit).map((item, index) => <li key={item.id}><button id={index === 0 ? 'graph-first-result' : undefined} aria-pressed={selected === item.id} onClick={() => locate(item.id)} onDoubleClick={() => { const node = visible.nodes.find((candidate) => candidate.id === item.id); if (node) open(node) }}>
                <span>{item.label}</span><small>{nodeLabel(item.id.split(':')[0])}{item.matchedField !== 'label' ? ` · ${item.snippet}` : ''}</small>
              </button></li>)}
              {rawMatches.slice(0, Math.max(0, resultLimit - matches.length)).map((item, index) => <li key={`${item.table}:${item.field}:${index}`}><button id={matches.length === 0 && index === 0 ? 'graph-first-result' : undefined} onClick={() => onRawMatch?.(item)}><span>{item.table}</span><small>{item.snippet}</small></button></li>)}</ul>
              {searchCount > resultLimit && <button onClick={() => setResultLimit((limit) => limit + RESULT_PAGE)}>显示更多结果</button>}
            </div>}

          </aside>}
        </div>
      </div>
      <footer className="graph-meta"><span>{visible.nodes.length} / {layout.nodes.length} 节点 · {visible.edges.length} 条连线</span><span>拖到节点上可关联或合并 · 双击打开详情</span></footer>
      {menu && <div className="graph-menu" style={{ left: menu.x, top: menu.y }}>
        {menu.node && <>
          {menu.node.id !== center && <button onClick={() => open(menu.node!)}>打开详情</button>}
          <button onClick={() => locate(menu.node!.id)}>居中查看</button>
          <button onClick={() => void navigator.clipboard.writeText(menu.node!.label).catch(() => undefined)}>复制标题</button>
          {!center && <button className="danger" onClick={() => deleteNode(menu.node!)}>删除节点</button>}
        </>}
        {!menu.node && menu.edge && <button onClick={() => actions.inspectEdge(menu.edge)}>查看连线</button>}
        {!menu.node && !menu.edge && <button onClick={() => { setTypes([]); setFilters({}); setQuery(''); setResults(null) }}>清除筛选与搜索</button>}
      </div>}
      {actions.dialogs}
      {removal.dialog}
    </div>
  )
}
