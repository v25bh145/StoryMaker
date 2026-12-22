import { AnnotationExcerpt, useAnnotations, useNoteActions } from '../Annotations'
import { AnnotationMenu, annotationMenuPoint, type MenuPoint } from '../AnnotationMenu'
import { useStoryLocale } from '../locale'
import { NewNodeSelect } from './NewNodeSelect'
import { useDeleteRecord } from '../DeleteRecord'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { call, messageOf } from '../api'
import { englishFieldLabel, englishNodeLabel, GRAPH_FIELDS, nodeLabel, NODE_TYPES } from '../copy'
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

export function RecordSummary({ node, connections, children }: { node: GraphNode; connections: number; children: ReactNode }) {
  const t = useStoryLocale()
  return <>
    <small>{t(nodeLabel(node.type), englishNodeLabel(node.type))} ID {node.id.split(':')[1]} {t(`${connections} 条连线`, `${connections} links`)}</small>
    <strong>{node.label}</strong>
    {Object.entries(node.attrs ?? {}).filter(([field, value]) => field in GRAPH_FIELDS && value != null && value !== '').slice(0, 3).map(([field, value]) =>
      <span key={field}>{t(GRAPH_FIELDS[field], englishFieldLabel(field))} {String(value)}</span>)}
    <div>{children}</div>
  </>
}

export function GraphApp({ dbPath, data, center, location, onChange, onRawMatch }: Props) {
  const annotations = useAnnotations()
  const t = useStoryLocale()
  const recordLabel = (type: string) => type === 'annotation' ? t('批注', 'Annotations') : t(nodeLabel(type), englishNodeLabel(type))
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
  const [noteMenu, setNoteMenu] = useState<{ id: string; point: MenuPoint }>()
  const [collapsedNotes, setCollapsedNotes] = useState<Set<string>>(() => new Set())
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

  const notes = annotations?.notes
  const noteById = useMemo(() => new Map(notes?.map((note) => [`annotation:${note.id}`, note])), [notes])
  const layout = useMemo(() => {
    const nodes = data?.nodes ?? EMPTY_NODES
    const edges = data?.edges ?? EMPTY_EDGES
    const ids = center ? neighborhood(center, hops, edges) : new Set(nodes.map((node) => node.id))
    const scopedNodes = nodes.filter((node) => ids.has(node.id))
    const existing = new Set(scopedNodes.map((node) => node.id))
    const byId = new Map(scopedNodes.map((node) => [node.id, node]))
    const noteNodes: GraphNode[] = []
    const noteEdges: GraphEdge[] = []
    for (const [id, note] of noteById) {
      const target = byId.get(`${note.type}:${note.node_id}`)
      if (!target) continue
      noteNodes.push({ id, type: 'annotation', label: target.label, attrs: {
        annotation_body: note.body, annotation_quote: note.quote, annotation_scope: note.quote ? '选取文字' : note.field ? '栏目' : '节点',
      } })
      noteEdges.push({ id, type: 'annotation_target', source: target.id, target: id, directed: false })
    }
    return {
      nodes: [...scopedNodes, ...noteNodes],
      edges: [...edges.filter((edge) => existing.has(edge.source) && existing.has(edge.target)), ...noteEdges],
      center,
    }
  }, [data, center, hops, noteById])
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
  const matches = useMemo(() => {
    const term = query.trim().toLocaleLowerCase()
    const noteMatches = !term ? [] : filtered.flatMap((node) => {
      const note = noteById.get(node.id)
      if (!note || ![node.label, note.body, note.quote].some((value) => value?.toLocaleLowerCase().includes(term))) return []
      return [{ id: node.id, label: node.label, matchedField: 'annotation_body', snippet: note.body.slice(0, 100) }]
    })
    return [...(results?.results ?? []).filter((item) => filteredIds.has(item.id)), ...noteMatches]
  }, [filtered, filteredIds, noteById, query, results])
  const visible = useMemo(() => {
    const ids = new Set(results || query.trim() ? matches.map((item) => item.id) : filteredIds)
    if (center) ids.add(center)
    return { nodes: layout.nodes.filter((node) => ids.has(node.id)), edges: layout.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)) }
  }, [layout, filteredIds, center, query, results, matches])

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
  const selectedNode = visible.nodes.find((node) => node.id === selected && node.type !== 'annotation')
  const target = (node: GraphNode) => ({ type: node.type, id: Number(node.id.split(':')[1]) })
  const activeNote = noteMenu && noteById.get(noteMenu.id)
  const noteActions = useNoteActions((note) => {
    const id = `${note.type}:${note.node_id}`
    if (!visible.nodes.some((node) => node.id === id)) {
      setTypes([]); setFilters({}); setQuery(''); setResults(null)
    }
    locate(id)
  }, t('查看关联节点', 'Locate linked record'))
  const openGraphNode = (node: GraphNode) => {
    const note = noteById.get(node.id)
    if (note) annotations?.edit(note)
    else open(node)
  }
  const noteCards = visible.nodes.flatMap((node) => {
    const note = noteById.get(node.id)
    if (!note) return []
    const collapsed = collapsedNotes.has(node.id)
    return [{ id: node.id, label: node.label, content: <>
      <header>
        <strong title={node.label}>{node.label}</strong>
        <button type="button" aria-expanded={!collapsed} aria-label={collapsed ? t('展开批注内容', 'Expand annotation') : t('折叠批注内容', 'Collapse annotation')}
          onClick={() => setCollapsedNotes((previous) => {
            const next = new Set(previous)
            if (collapsed) next.delete(node.id)
            else next.add(node.id)
            return next
          })}>{collapsed ? '+' : '−'}</button>
      </header>
      {!collapsed && <div className="graph-annotation-content"><AnnotationExcerpt note={note} /><p>{note.body}</p></div>}
    </> }]
  })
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
          <select aria-label={t('搜索范围', 'Search scope')} value={scope} onChange={(event) => setScope(event.target.value as typeof scope)}>
            <option value="label">{t('标题搜索', 'Title search')}</option><option value="full">{t('全库搜索', 'Full library search')}</option>
          </select>
          <input ref={searchInput} aria-label={t('搜索节点', 'Find records')} placeholder={scope === 'label' ? (notes?.length ? t('搜索节点标题或批注', 'Find titles or annotations') : t('输入节点标题', 'Enter a record title')) : t('输入任意字段值', 'Enter any field value')} value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'ArrowDown') { event.preventDefault(); focusFirstResult() } }} />
          {query && <button type="button" onClick={() => { setQuery(''); setResults(null); searchInput.current?.focus() }}>{t('清除', 'Clear')}</button>}
        </form>
        {center && <select aria-label={t('关联范围', 'Relationship depth')} value={hops} onChange={(event) => setHops(Number(event.target.value))}><option value={1}>{t('直接关联', 'Direct links')}</option><option value={2}>{t('两层关联', 'Two levels')}</option></select>}
        {!center && <NewNodeSelect types={NODE_TYPES} onSelect={(type) => {
          void call('story.openDetail', { path: dbPath, type, draft: true }).catch((cause) => setError(messageOf(cause)))
        }} />}
      </header>
      {error && <div className="banner error">{error}<button onClick={() => setError('')}>{t('关闭', 'Close')}</button></div>}
      <div className="graph-workspace">
        <aside className="graph-filters" aria-label={t('图谱筛选', 'Graph filters')}>
          <div className="graph-filter-title"><b>{t('节点类型', 'Record types')}</b><button disabled={!types.length && !Object.values(filters).some((conditions) => conditions.length)} onClick={() => { setTypes([]); setFilters({}) }}>{t('重置', 'Reset')}</button></div>
          <div className="graph-types">
            {Object.entries(groups).map(([type, nodes]) => (
              <button key={type} aria-pressed={types.includes(type)} onClick={() => {
                setTypes((previous) => previous.includes(type) ? previous.filter((item) => item !== type) : [...previous, type])
              }}><i style={{ background: NODE_COLORS[type] }} />{recordLabel(type)}<small>{nodes.length}</small></button>
            ))}
          </div>
          <details className="graph-views graph-conditions" open><summary>{t('各类型值筛选', 'Filter by field')}</summary>
            {!types.length && <select aria-label={t('添加类型条件', 'Filter a record type')} value={filterType} onChange={(event) => setFilterType(event.target.value)}>
              <option value="">{t('选择节点类型', 'Choose a type')}</option>
              {Object.keys(groups).map((type) => <option key={type} value={type}>{recordLabel(type)}</option>)}
            </select>}
            {visibleFilterTypes.map((type) => <TypeConditions key={type} type={type}
              nodes={groups[type] ?? []} conditions={filters[type] ?? []}
              onChange={(conditions) => setFilters((current) => ({ ...current, [type]: conditions }))} />)}
          </details>
          {!center && <details className="graph-views"><summary>{t('筛选视图', 'Saved Views')}</summary>
            {views.length > 0 && <select aria-label={t('已保存视图', 'Saved views')} value={savedName} onChange={(event) => {
              setSavedName(event.target.value)
              const view = views.find((item) => item.name === event.target.value)
              if (view) {
                setTypes(view.types)
                const legacy = view.filter
                setFilters(view.filters ?? (legacy?.field && legacy.value
                  ? Object.fromEntries((view.types.length ? view.types : Object.keys(groups)).map((type) => [type, [{ ...legacy, op: 'eq' as const }]]))
                  : {}))
              }
            }}><option value="">{t('选择视图', 'Choose a view')}</option>{views.map((view) => <option key={view.name}>{view.name}</option>)}</select>}
            {savedName && <button onClick={() => {
              saveViews(views.filter((item) => item.name !== savedName))
              setSavedName('')
            }}>{t('删除视图', 'Delete View')}</button>}
            <form onSubmit={(event) => {
              event.preventDefault()
              const name = viewName.trim()
              if (!name) return
              const next = [...views.filter((item) => item.name !== name), { name, types, filters }]
              saveViews(next)
              setSavedName(name)
              setViewName('')
            }}><input aria-label={t('视图名称', 'View name')} value={viewName} onChange={(event) => setViewName(event.target.value)} placeholder={t('视图名称', 'View name')} /><button>{t('保存视图', 'Save View')}</button></form>
          </details>}
        </aside>
        <div className="graph-main">
          <GraphCanvas ref={canvas} layout={layout} nodes={visible.nodes} edges={visible.edges} active={selected} noteCards={noteCards}
            selection={selectedNode ? { id: selectedNode.id, content: <RecordSummary node={selectedNode} connections={connected}>
              <button onClick={() => locate(selectedNode.id)}>{t('居中', 'Center')}</button>
              {selectedNode.id !== center && <button onClick={() => open(selectedNode)}>{t('打开详情', 'Open Details')}</button>}
            </RecordSummary> } : undefined}
            onSelect={(node) => setSelected(node?.id ?? null)}
            onDrop={(source, target) => { if (source.type !== 'annotation' && target.type !== 'annotation') actions.dropNode(source, target) }}
            onOpen={openGraphNode} onDelete={() => { if (selectedNode && !center) deleteNode(selectedNode) }}
            onMenu={(event, node, edge) => {
              const noteId = node?.type === 'annotation' ? node.id : edge?.type === 'annotation_target' ? edge.target : undefined
              if (noteId) { setMenu(null); setNoteMenu({ id: noteId, point: annotationMenuPoint(event) }) }
              else setMenu({ x: Math.min(event.clientX, window.innerWidth - 165), y: Math.min(event.clientY, window.innerHeight - 236), node, edge })
            }}
          />
          {data && !searching && visible.nodes.length === 0 && <p className="graph-stage-message graph-empty">{layout.nodes.length ? t('没有匹配的节点', 'No matching records') : t('这个库里还没有可显示的节点', 'No records to display')}</p>}
          {query.trim() && <aside className="graph-inspector">
            {query.trim() && <div className="graph-search-results">
              <b aria-live="polite">{searching ? t('正在搜索…', 'Searching…') : t(`${searchCount} 个结果`, `${searchCount} results`)}</b>
              <ul>{matches.slice(0, resultLimit).map((item, index) => <li key={item.id}><button id={index === 0 ? 'graph-first-result' : undefined} aria-pressed={selected === item.id} onClick={() => locate(item.id)} onDoubleClick={() => { const node = visible.nodes.find((candidate) => candidate.id === item.id); if (node) openGraphNode(node) }}>
                <span>{item.label}</span><small>{recordLabel(item.id.split(':')[0])}{item.matchedField !== 'label' ? ` ${item.snippet}` : ''}</small>
              </button></li>)}
              {rawMatches.slice(0, Math.max(0, resultLimit - matches.length)).map((item, index) => <li key={`${item.table}:${item.field}:${index}`}><button id={matches.length === 0 && index === 0 ? 'graph-first-result' : undefined} onClick={() => onRawMatch?.(item)}><span>{item.table}</span><small>{item.snippet}</small></button></li>)}</ul>
              {searchCount > resultLimit && <button onClick={() => setResultLimit((limit) => limit + RESULT_PAGE)}>{t('显示更多结果', 'Show More Results')}</button>}
            </div>}

          </aside>}
        </div>
      </div>
      <footer className="graph-meta"><span>{visible.nodes.length} / {layout.nodes.length} {t('节点', 'records')} {visible.edges.length} {t('条连线', 'links')}</span><span>{notes?.length ? t('双击打开节点详情或修改批注', 'Double-click to open a record or edit an annotation.') : t('拖到节点上可关联或合并，双击打开详情', 'Drag to link or merge records. Double-click to open details.')}</span></footer>
      {menu && <div className="graph-menu" style={{ left: menu.x, top: menu.y }}>
        {menu.node && <>
          {['beat','scene','shot'].includes(menu.node.type) && <button onClick={()=>void call('story.openGraph',{path:dbPath,focus:{...target(menu.node!),writing:true}}).catch(e=>setError(messageOf(e)))}><span aria-hidden="true" data-symbol="↗" />{t('跳转到正文', 'Jump to Writing')}</button>}
          {menu.node.id !== center && <button onClick={() => open(menu.node!)}><span aria-hidden="true" data-symbol="▤" />{t('打开详情', 'Open Details')}</button>}
          {annotations && <button onClick={() => annotations.add(target(menu.node!))}><span aria-hidden="true" data-symbol="✎" />{t('新增批注', 'Add Annotation')}</button>}
          <button onClick={() => locate(menu.node!.id)}><span aria-hidden="true" data-symbol="◎" />{t('居中查看', 'Center View')}</button>
          <button onClick={() => void navigator.clipboard.writeText(menu.node!.label).catch(() => undefined)}><span aria-hidden="true" data-symbol="⧉" />{t('复制标题', 'Copy Title')}</button>
          {!center && <button className="danger" onClick={() => deleteNode(menu.node!)}><span aria-hidden="true" data-symbol="×" />{t('删除节点', 'Delete Record')}</button>}
        </>}
        {!menu.node && menu.edge && <button onClick={() => actions.inspectEdge(menu.edge)}><span aria-hidden="true" data-symbol="↔" />{t('查看连线', 'View Link')}</button>}
        {!menu.node && !menu.edge && <button onClick={() => { setTypes([]); setFilters({}); setQuery(''); setResults(null) }}><span aria-hidden="true" data-symbol="↺" />{t('清除筛选与搜索', 'Clear Filters and Search')}</button>}
      </div>}
      {noteMenu && activeNote && <AnnotationMenu point={noteMenu.point} onClose={() => setNoteMenu(undefined)}
        actions={noteActions(activeNote)} />}
      {actions.dialogs}
      {removal.dialog}
    </div>
  )
}
