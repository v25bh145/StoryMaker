import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call, codeOf, messageOf, sdk } from '../api'
import { GraphApp, type GraphLocation, type RawMatch } from './App'
import { type GraphPayload } from './model'
import { RecordMenu, RecordsPage, menuAt, type ListMenu, type NodeTarget } from './Records'
import { nodeLabel, NODE_TYPES } from '../copy'
import { Review } from '../panels'
import { SkillPicker } from '../Skills'
import { Tracks } from './Tracks'
import { RawData } from './RawData'
import { isStoryJobActive, jobSteps, useStoryJob } from '../useStoryJob'
import './window.css'

type Page = 'overview' | 'graph' | 'beat' | 'arrange' | 'tracks' | 'world_rule' | 'review' | 'tasks' | 'raw' | `records:${string}`

interface Stats {
  meta: { title?: string }
  times: { recordCreated?: string; recordUpdated?: string; fileMtime?: string }
  counts: Record<string, number>
  review: { total?: number; bySeverity?: Record<string, number>; byIssue?: Record<string, number> }
  health: Record<string, number>
  words?: Record<string, number>
  durationSec?: number
}

interface Row { [key: string]: unknown }

const COUNT_LABELS: Array<[string, string]> = [
  ['entities', '实体'], ['beats', '拍'], ['relations', '关系'], ['aliases', '称谓'], ['facts', '事实'],
  ['knowledge', '知晓'], ['stateChanges', '状态变化'], ['foreshadows', '伏笔'], ['openForeshadows', '未回收伏笔'],
  ['timelines', '时间线'], ['plotlines', '情节线'], ['themes', '主题'], ['worldRules', '世界观'],
  ['drafts', '草稿'], ['episodes', '章节'], ['scenes', '场'], ['shots', '镜头'],
]

const RECORD_SECTIONS = [
  ['entity', 'relation', 'alias', 'timeline', 'plotline', 'theme'],
  ['fact', 'knowledge', 'state_change', 'foreshadow'],
  ['beat', 'world_rule', 'arrange'],
]
const ROW_SOURCE = [
  ['draft', 'T3_5_draft', 'id'], ['episode', 'T3_1_episode', 'no'], ['scene', 'T3_2_scene', 'ordinal'],
  ['beat', 'T2_1_beat', 'ordinal'], ['timeline', 'T1_1_timeline', 'id'], ['plotline', 'T1_9_plotline', 'id'],
  ['beatPlotline', 'T2_11_beat_plotline', 'beat_id'], ['beatEntity', 'T2_2_beat_entity', 'beat_id'],
  ['world', 'T1_8_world_rule', 'id'], ['shot', 'T3_4_shot', 'ordinal'],
  ['sceneBeat', 'T3_3_scene_beat', 'scene_id'],
] as const

const PAGE_ROWS: Partial<Record<Page, readonly string[]>> = {
  beat: ['beat', 'timeline', 'plotline', 'beatPlotline', 'beatEntity'],
  arrange: ['draft', 'episode', 'scene', 'shot'],
  tracks: ['draft', 'episode', 'scene', 'shot', 'beat', 'sceneBeat'],
  world_rule: ['world'],
  tasks: ['draft'],
}

async function allRows(dbPath: string, table: string, order: string) {
  const rows: Row[] = []
  const limit = 500
  for (let offset = 0; ; offset += limit) {
    const batch = await call<{ rows: Row[]; total: number }>('story.rows', { path: dbPath, table, order, limit, offset }, 30_000)
    rows.push(...batch.rows)
    if (offset + batch.rows.length >= batch.total || batch.rows.length === 0) return rows
  }
}

function targetLocation(target?: NodeTarget | null): GraphLocation | null {
  return target?.type && target.id != null ? { id: `${target.type}:${target.id}` } : null
}

function text(value: unknown): string {
  if (value === null || value === undefined || value === '') return ''
  return String(value)
}

export function GraphWindow({ dbPath, focus }: { dbPath: string; focus?: NodeTarget }) {
  const [page, setPage] = useState<Page>('graph')
  const [location, setLocation] = useState<GraphLocation | null>(() => targetLocation(focus))
  const [stats, setStats] = useState<Stats | null>(null)
  const [data, setData] = useState<GraphPayload | null>(null)
  const [rows, setRows] = useState<Record<string, Row[]>>({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [pageLoading, setPageLoading] = useState(false)
  const [pageError, setPageError] = useState('')
  const [reviewNotice, setReviewNotice] = useState('')
  const [rawDirty, setRawDirty] = useState(false)
  const dirtyRef = useRef(false)
  const requestRef = useRef(0)
  const [rawMatch, setRawMatch] = useState<RawMatch>()
  const [rawTable, setRawTable] = useState('T1_2_entity')
  const [rawTables, setRawTables] = useState<string[]>([])
  const [rawExpanded, setRawExpanded] = useState(false)
  const filename = dbPath.split(/[\\/]/).pop() || dbPath

  const load = useCallback(async () => {
    const request = ++requestRef.current
    setLoading(true)
    setError('')
    try {
      const graph = await call<GraphPayload>('story.graph', { path: dbPath }, 60_000)
      if (request === requestRef.current) setData(graph)
    } catch (cause) {
      if (request === requestRef.current) setError(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      if (request === requestRef.current) setLoading(false)
    }
  }, [dbPath])

  useEffect(() => {
    const keys = PAGE_ROWS[page]
    setPageError('')
    setPageLoading(Boolean(data && (keys || page === 'overview')))
    if (!data || (!keys && page !== 'overview')) return

    let cancelled = false
    const loadPage = async () => {
      try {
        if (page === 'overview') {
          const summary = await call<Stats>('story.stats', { path: dbPath }, 30_000)
          if (!cancelled) setStats(summary)
          return
        }
        const entries = await Promise.all(ROW_SOURCE.filter(([key]) => keys?.includes(key)).map(async ([key, table, order]) => {
          if (key === 'shot' && !data.counts.byType.shot) return [key, []] as const
          return [key, await allRows(dbPath, table, order)] as const
        }))
        if (!cancelled) setRows((previous) => ({ ...previous, ...Object.fromEntries(entries) }))
      } catch (cause) {
        if (!cancelled) setPageError(messageOf(cause))
      } finally {
        if (!cancelled) setPageLoading(false)
      }
    }
    void loadPage()
    return () => { cancelled = true }
  }, [data, dbPath, page])

  const canLeave = async () => !dirtyRef.current || await sdk.confirm({
    title: '有未保存的修改', message: '要放弃修改并切换页面吗？',
    buttons: ['留下', '放弃并切换'], cancelId: 0, defaultId: 0,
  }) === 1
  const openRaw = async (table: string, match?: RawMatch) => {
    if (page === 'raw' && table === rawTable && !match) return
    if (!await canLeave()) return
    setRawExpanded(true)
    setRawTable(table)
    setRawMatch(match)
    setPage('raw')
  }
  const navigate = async (next: Page) => {
    if (next !== page && !await canLeave()) return
    if (next === 'raw') setRawMatch(undefined)
    setPage(next)
  }
  const locate = async (target: NodeTarget) => {
    if (!await canLeave()) return
    setPage('graph')
    setLocation(targetLocation(target))
  }

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    let cancelled = false
    void call<{ tables: Array<{name: string}>; views: Array<{name: string}> }>('story.schema', { path: dbPath })
      .then(({ tables, views }) => { if (!cancelled) setRawTables([...tables, ...views].map(({ name }) => name)) })
      .catch((cause) => { if (!cancelled) setError(messageOf(cause)) })
    return () => { cancelled = true }
  }, [dbPath])
  useEffect(() => {
    document.title = filename
    const offChanged = sdk.onEvent('story.dbChanged', (payload) => {
      if ((payload as { dbPath?: string })?.dbPath === dbPath) void load()
    })
    const offFocus = sdk.onEvent('story.focus', (payload) => { if (payload) void locate(payload as NodeTarget) })
    const offRefresh = sdk.onEvent('story.refresh', () => { void load() })
    return () => { offChanged(); offFocus(); offRefresh() }
  }, [dbPath, filename, load])

  const onDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty
    setRawDirty(dirty)
  }, [])
  useEffect(() => {
    sdk.setTitle(rawDirty ? `${filename} •` : filename)
    sdk.setContext({ 'focus.dirty': rawDirty })
  }, [filename, rawDirty])

  const open = (target: NodeTarget) => {
    void call('story.openDetail', { path: dbPath, ...target }).catch((cause) => setError(messageOf(cause)))
  }
  const create = (type: string, initial?: Row) => {
    void call('story.openDetail', { path: dbPath, type, draft: true, initial }).catch((cause) => setError(messageOf(cause)))
  }

  const rebuildFromSource = async () => {
    try {
      const files = await sdk.request<string[]>('main', 'dialog.openFile', {
        title: '选择重建源文本',
        filters: [{ name: '文本', extensions: ['md', 'txt'] }],
      }, { timeoutMs: 300_000 })
      const source = Array.isArray(files) ? files[0] : ''
      if (!source) return
      const output = await sdk.saveFile({
        title: '保存重建的故事库',
        defaultPath: dbPath.replace(/\.db$/i, '') + '-重建.db',
      })
      if (!output) return
      const target = /\.db$/i.test(output) ? output : output + '.db'
      await call('story.createProject', { kind: 'build_text', dbPath: target, args: { source } }, 30_000)
      setReviewNotice('重建任务已提交，进度可在任务管理中查看。')
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  const navButton = (id: Page, label: string) => <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => void navigate(id)}>{label}</button>
  const listType = page.startsWith('records:') ? page.slice('records:'.length) : null
  return (
    <div className="story-window">
      <header className="story-file"><strong title={dbPath}>{filename}</strong><span title={dbPath}>{dbPath}</span><button disabled={loading} onClick={() => void load()}>{loading ? '正在读取…' : '刷新'}</button></header>
      <div className="story-workspace">
        <aside className="story-sidebar">
          <nav aria-label="故事页面">
            <div className="story-nav-group">
              {navButton('graph', '全图')}{navButton('overview', '概览')}{navButton('tracks', '轨道')}
            </div>
            <details open>
              <summary>节点列表</summary>
              {RECORD_SECTIONS.map((section) => <div className="story-node-group" key={section[0]}>{section.map((type) => type === 'arrange' ? navButton(type, '编排') : ['beat', 'world_rule'].includes(type) ? navButton(type as Page, nodeLabel(type)) : navButton(`records:${type}`, nodeLabel(type)))}</div>)}
            </details>
            <details className="story-data-nav" open={rawExpanded}>
              <summary onClick={(event) => {
                event.preventDefault()
                setRawExpanded(!rawExpanded)
              }}>原始数据</summary>
              <div className="raw-table-nav" aria-label="数据表">
                {rawTables.map((table) => <button key={table} title={table} aria-current={page === 'raw' && rawTable === table ? 'page' : undefined}
                  onClick={() => void openRaw(table)}>{table}</button>)}
              </div>
            </details>
            <div className="story-nav-group">
              <p className="nav-section">工作流</p>{navButton('review', '审阅')}{navButton('tasks', '任务')}
            </div>
          </nav>
        </aside>
        <main className="story-main">
          {(error || pageError) && <div className="banner error">{error || pageError}</div>}
          {pageLoading && page !== 'overview' && <p className="page-loading" role="status">正在读取记录…</p>}
          {page === 'overview' && !pageError && <Overview stats={stats} onJump={navigate} />}
          <div className="graph-host" hidden={page !== 'graph'}>
            <GraphApp dbPath={dbPath} data={data} location={location} onChange={() => void load()} onRawMatch={(match) => void openRaw(match.table, match)} />
          </div>
          {page === 'beat' && !pageLoading && <BeatsPage rows={rows} onOpen={open} onLocate={locate} onCreate={() => create('beat')} />}
          {page === 'tracks' && <Tracks rows={rows} dbPath={dbPath} onDirty={onDirty} onReload={load} />}
          {page === 'arrange' && !pageLoading && <ArrangePage rows={rows} onOpen={open} onLocate={locate} onCreate={create} />}
          {page === 'world_rule' && !pageLoading && <WorldPage rows={rows} onOpen={open} onLocate={locate} onCreate={() => create('world_rule')} />}
          {listType && NODE_TYPES.includes(listType) && <RecordsPage key={listType} type={listType} nodes={data?.nodes ?? []} onOpen={open} onLocate={locate} onCreate={() => create(listType)} />}
          {page === 'review' && reviewNotice && <p className="banner" role="status">{reviewNotice}</p>}
          {page === 'review' && <Review projectPath={dbPath} selection={null} onSelect={() => undefined} onLocate={(row) => open({ type: row.source, id: row.target_id })} onRebuild={() => void rebuildFromSource()} />}
          {page === 'tasks' && <TasksPage dbPath={dbPath} drafts={rows.draft ?? []} />}
          {page === 'raw' && <RawData key={JSON.stringify([rawTable, rawMatch])} dbPath={dbPath} table={rawTable} initialMatch={rawMatch} onDirty={onDirty} />}
        </main>
      </div>
    </div>
  )
}

function Overview({ stats, onJump }: { stats: Stats | null; onJump: (page: Page) => void }) {
  if (!stats) return <p className="page-loading">正在读取概览…</p>
  return (
    <div className="overview">
      <header className="page-head">
        <h2>{stats.meta.title || '概览'}</h2>
      </header>
      <section className="stat-grid">
        {COUNT_LABELS.map(([key, label]) => (
          <button key={key} onClick={() => {
            if (key === 'beats') return onJump('beat')
            if (['drafts', 'episodes', 'scenes', 'shots'].includes(key)) return onJump('arrange')
            if (key === 'worldRules') return onJump('world_rule')
            const type = { entities: 'entity', relations: 'relation', aliases: 'alias', facts: 'fact', knowledge: 'knowledge', stateChanges: 'state_change', foreshadows: 'foreshadow', openForeshadows: 'foreshadow', timelines: 'timeline', plotlines: 'plotline', themes: 'theme', drafts: 'draft', episodes: 'episode', scenes: 'scene', shots: 'shot' }[key]
            if (type) onJump(`records:${type}`)
          }} className="stat">
            <b>{stats.counts[key] ?? 0}</b><span>{label}</span>
          </button>
        ))}
      </section>
      <section className="overview-cols">
        <div className="overview-card">
          <h3>时间</h3>
          <dl><dt>记录创建</dt><dd>{stats.times.recordCreated || '—'}</dd><dt>记录修改</dt><dd>{stats.times.recordUpdated || '—'}</dd><dt>文件修改</dt><dd>{stats.times.fileMtime ? new Date(stats.times.fileMtime).toLocaleString() : '—'}</dd></dl>
        </div>
        <div className="overview-card">
          <h3>审阅</h3>
          <p className="big">{stats.review.total ?? 0} 个问题</p>
          <p className="muted">{Object.entries(stats.review.byIssue ?? {}).map(([key, value]) => `${key} ${value}`).join(' · ') || '没有待处理问题'}</p>
          <button onClick={() => onJump('review')}>打开审阅</button>
        </div>
        <div className="overview-card">
          <h3>健康度</h3>
          <dl><dt>无场拍</dt><dd>{stats.health?.beatsWithoutScene ?? 0}</dd><dt>无镜头场</dt><dd>{stats.health?.scenesWithoutShot ?? 0}</dd><dt>无档案实体</dt><dd>{stats.health?.entitiesWithoutProfile ?? 0}</dd></dl>
        </div>
      </section>
      <section className="overview-card wide">
        <h3>规模</h3>
        <p className="muted">总字数 {stats.words?.draft ?? 0} · 总时长 {Math.round((stats.durationSec ?? 0) / 60)} 分钟 · 边 {stats.counts.edges ?? 0}</p>
      </section>
    </div>
  )
}

function BeatsPage({ rows, onOpen, onLocate, onCreate }: { rows: Record<string, Row[]>; onOpen: (target: NodeTarget) => void; onLocate: (target: NodeTarget) => void; onCreate: () => void }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [menu, setMenu] = useState<ListMenu | null>(null)
  const timeline = new Map((rows.timeline ?? []).map((row) => [row.id, text(row.name)]))
  const plotline = new Map((rows.plotline ?? []).map((row) => [row.id, text(row.name)]))
  const plots = useMemo(() => {
    const map = new Map<number, string[]>()
    for (const row of rows.beatPlotline ?? []) {
      const list = map.get(Number(row.beat_id)) ?? []
      const name = plotline.get(row.plotline_id)
      if (name) list.push(name)
      map.set(Number(row.beat_id), list)
    }
    return map
  }, [rows.beatPlotline, plotline])
  const cast = useMemo(() => {
    const map = new Map<number, number>()
    for (const row of rows.beatEntity ?? []) map.set(Number(row.beat_id), (map.get(Number(row.beat_id)) ?? 0) + 1)
    return map
  }, [rows.beatEntity])
  const beats = (rows.beat ?? []).filter((row) => (!filter || text(row.timeline_id) === filter) && (!query || text(row.title).includes(query)))
  const emotions = beats.map((row) => Number(row.emotion) || 0)
  const tensions = beats.map((row) => Number(row.tension) || 0)

  return (
    <div className="list-page" onClick={() => { if (menu) setMenu(null) }} onKeyDown={(event) => { if (event.key === 'Escape') setMenu(null) }}>
      <header className="page-head">
        <div><h2>拍 <small>{beats.length}</small></h2></div>
        <div className="list-tools">
          <input aria-label="搜索标题" placeholder="搜索标题" value={query} onChange={(event) => setQuery(event.target.value)} />
          <select aria-label="按时间线筛选" value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="">全部时间线</option>
            {[...timeline.entries()].map(([id, name]) => <option key={String(id)} value={String(id)}>{name}</option>)}
          </select>
          <button onClick={onCreate}>新增拍</button>
        </div>
      </header>
      <div className="table-wrap">
        <table className="story-table">
          <thead><tr><th>标题</th><th>ID</th><th>序号</th><th>时间线</th><th>情节线</th><th>情绪</th><th>张力</th><th>出场</th><th>功能</th><th>价值</th></tr></thead>
          <tbody>
            {beats.map((row, index) => (
              <tr key={String(row.id)} onContextMenu={(event) => { setMenu(menuAt(event, { type: 'beat', id: Number(row.id) })) }} onClick={() => onOpen({ type: 'beat', id: Number(row.id) })}>
                <td><button className="record-title">{text(row.title)}</button><small>{text(row.story_time_text)}</small></td>
                <td className="num">{text(row.id)}</td><td className="num">{text(row.ordinal)}</td>
                <td>{timeline.get(row.timeline_id) ?? '—'}</td>
                <td>{plots.get(Number(row.id))?.join('、') || '—'}</td>
                <td><Spark value={emotions[index]} max={5} kind="emotion" /><span className={emotions[index] && emotions[index] < 0 ? 'neg' : 'pos'}>{emotions[index]}</span></td>
                <td><Spark value={tensions[index]} max={10} kind="tension" /><span className="pos">{tensions[index]}</span></td>
                <td className="num">{cast.get(Number(row.id)) ?? 0}</td>
                <td>{text(row.function_tag)}</td>
                <td>{text(row.value_from)}{text(row.value_from) && text(row.value_to) ? ' → ' : ''}{text(row.value_to)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {menu && <RecordMenu menu={menu} onClose={() => setMenu(null)} onOpen={onOpen} onLocate={onLocate} />}
    </div>
  )
}

function Spark({ value, max, kind }: { value: number; max: number; kind: 'emotion' | 'tension' }) {
  const width = 82
  const height = 22
  const center = height / 2
  const zero = kind === 'emotion' ? width / 2 : 2
  const x = kind === 'emotion' ? zero + (value / max) * (width / 2 - 2) : zero + (value / max) * (width - 4)
  const color = kind === 'tension' ? `hsl(${18 + (value / max) * 30} 70% 48%)` : value < 0 ? '#3f6fa8' : '#b4553f'
  return <svg className="spark" width={width} height={height}><line x1={zero} y1={2} x2={zero} y2={height - 2} stroke="#d8dde8" /><line x1={x} y1={center - 5} x2={x} y2={center + 5} stroke={color} strokeWidth={2} /></svg>
}

const ARRANGE_TYPES = ['draft', 'episode', 'scene', 'shot']
const PARENT_FIELDS = ['draft_id', 'episode_id', 'scene_id']
const DEFAULT_COLLAPSED = new Set(['scene'])

function ArrangePage({ rows, onOpen, onLocate, onCreate }: {
  rows: Record<string, Row[]>
  onOpen: (target: NodeTarget) => void
  onLocate: (target: NodeTarget) => void
  onCreate: (type: string, initial?: Row) => void
}) {
  const [collapsed, setCollapsed] = useState(() => new Set(DEFAULT_COLLAPSED))
  const [menu, setMenu] = useState<ListMenu | null>(null)
  const children = useMemo(() => PARENT_FIELDS.map((field, index) => {
    const groups = new Map<unknown, Row[]>()
    for (const row of rows[ARRANGE_TYPES[index + 1]!] ?? []) {
      const parent = row[field]
      if (!groups.has(parent)) groups.set(parent, [])
      groups.get(parent)!.push(row)
    }
    return groups
  }), [rows])

  const drawRows = (list: Row[], depth: number) => list.map((row) => {
    const type = ARRANGE_TYPES[depth]!
    const id = Number(row.id)
    const key = `${type}:${id}`
    const nested = children[depth]?.get(row.id) ?? []
    const folded = collapsed.has(key) !== collapsed.has(type)
    const target = { type, id }
    const label = type === 'draft' ? text(row.title) : type === 'episode' ? `第 ${text(row.no)} 章 ${text(row.title)}`
      : type === 'scene' ? text(row.slugline) || `第 ${text(row.ordinal)} 场` : `镜头 ${text(row.ordinal)}`
    const summary = type === 'shot'
      ? [row.shot_size, row.camera_mov, row.camera_angle, `${text(row.time_ms)} ms`].filter(Boolean).join(' · ')
      : `${nested.length} ${['章', '场', '镜'][depth]}`
    return <Fragment key={key}>
      <tr className={`tree-row ${type}`} onClick={() => onOpen(target)} onContextMenu={(event) => setMenu(menuAt(event, target))}>
        <td><div className="tree-cell" style={{ paddingLeft: depth * 18 }}>
          {nested.length > 0 ? <button className={`chevron${folded ? '' : ' open'}`} aria-label={folded ? `展开 ${label}` : `折叠 ${label}`} aria-expanded={!folded}
            onClick={(event) => {
              event.stopPropagation()
              setCollapsed((previous) => {
                const next = new Set(previous)
                if (next.has(key)) next.delete(key)
                else next.add(key)
                return next
              })
            }} /> : <span className="chevron leaf" aria-hidden="true" />}
          <button className="record-title">{label || '未命名草稿'}</button>
        </div></td>
        <td className="num">{id}</td><td>{nodeLabel(type)}</td><td className="tree-summary">{summary}</td>
      </tr>
      {!folded && nested.length > 0 && drawRows(nested, depth + 1)}
    </Fragment>
  })

  const childIndex = menu ? ARRANGE_TYPES.indexOf(menu.type) : -1
  const parentField = PARENT_FIELDS[childIndex]
  return (
    <div className="list-page" onClick={() => { if (menu) setMenu(null) }} onKeyDown={(event) => { if (event.key === 'Escape') setMenu(null) }}>
      <header className="page-head"><h2>编排</h2><div className="list-tools">
        <button onClick={() => onCreate('draft')}>新增草稿</button>
        <button onClick={() => setCollapsed(new Set())}>展开全部</button>
        <button onClick={() => setCollapsed(new Set(ARRANGE_TYPES))}>折叠全部</button>
      </div></header>
      <div className="table-wrap"><table className="story-table tree">
        <thead><tr><th>标题</th><th>ID</th><th>类型</th><th>摘要</th></tr></thead>
        <tbody>{drawRows(rows.draft ?? [], 0)}</tbody>
      </table></div>
      {!rows.draft?.length && <p className="page-loading">暂无草稿</p>}
      {menu && <RecordMenu menu={menu} onClose={() => setMenu(null)} onOpen={onOpen} onLocate={onLocate}
        onCreate={parentField ? () => onCreate(ARRANGE_TYPES[childIndex + 1]!, { [parentField]: menu.id }) : undefined} />}
    </div>
  )
}

function WorldPage({ rows, onOpen, onLocate, onCreate }: { rows: Record<string, Row[]>; onOpen: (target: NodeTarget) => void; onLocate: (target: NodeTarget) => void; onCreate: () => void }) {
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [menu, setMenu] = useState<ListMenu | null>(null)
  const list = (rows.world ?? []).filter((row) => (!kind || row.kind === kind) && (!query || text(row.name).includes(query)))
  const kinds = [...new Set((rows.world ?? []).map((row) => text(row.kind)).filter(Boolean))]
  return (
    <div className="list-page" onClick={() => { if (menu) setMenu(null) }} onKeyDown={(event) => { if (event.key === 'Escape') setMenu(null) }}>
      <header className="page-head"><div><h2>世界观 <small>{list.length}</small></h2></div><div className="list-tools">
        <input aria-label="搜索标题" placeholder="搜索标题" value={query} onChange={(event) => setQuery(event.target.value)} />
        <select aria-label="按类型筛选" value={kind} onChange={(event) => setKind(event.target.value)}>
          <option value="">全部类型</option>{kinds.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
        <button onClick={onCreate}>新增世界观</button>
      </div></header>
      <div className="table-wrap"><table className="story-table"><thead><tr><th>标题</th><th>ID</th><th>类型</th><th>陈述</th><th>代价</th><th>限制</th></tr></thead><tbody>
        {list.map((row) => <tr key={String(row.id)} onClick={() => onOpen({ type: 'world_rule', id: Number(row.id) })} onContextMenu={(event) => { setMenu(menuAt(event, { type: 'world_rule', id: Number(row.id) })) }}><td><button className="record-title">{text(row.name)}</button></td><td className="num">{text(row.id)}</td><td>{text(row.kind)}</td><td>{text(row.statement)}</td><td>{text(row.cost)}</td><td>{text(row.limits)}</td></tr>)}
      </tbody></table></div>
      {menu && <RecordMenu menu={menu} onClose={() => setMenu(null)} onOpen={onOpen} onLocate={onLocate} />}
    </div>
  )
}

function TasksPage({ dbPath, drafts }: { dbPath: string; drafts: Row[] }) {
  const [kind, setKind] = useState<'arrange' | 'render' | 'video_add_episode' | 'template'>('arrange')
  const [prompt, setPrompt] = useState('')
  const [skills, setSkills] = useState<string[]>([])
  const [draftId, setDraftId] = useState('')
  const [message, setMessage] = useState('')
  const [jobId, setJobId] = useState('')
  const [busy, setBusy] = useState(false)
  const { job, error: progressError, retry } = useStoryJob(jobId)
  const active = Boolean(jobId && isStoryJobActive(job))
  const start = async () => {
    setBusy(true)
    setMessage('')
    try {
      let args: Record<string, unknown> = {}
      let path = dbPath
      if (kind === 'arrange') args = { db_path: dbPath, prompt: prompt.trim(), mode: 'text' }
      else if (kind === 'render') {
        if (!draftId) throw new Error('先选一份草稿')
        args = { db_path: dbPath, draft_ids: [Number(draftId)], prompt: prompt.trim() || '把这份草稿渲染成剧本' }
      } else if (kind === 'template') args = { action: 'abstract', db_path: dbPath, out_db: dbPath.replace(/\.db$/i, '') + '.template.db' }
      else {
        if (!draftId) throw new Error('先选一份草稿')
        const files = await sdk.request<string[]>('main', 'dialog.openFile', { title: '选择要追加的视频', defaultPath: dbPath }, { timeoutMs: 5 * 60_000 })
        const source = (files ?? []).find((file) => /\.(mp4|mov|mkv|m4v|webm)$/i.test(file))
        if (!source) throw new Error('没有选择视频文件')
        args = { db_path: dbPath, draft_id: Number(draftId), source }
        path = dbPath
      }
      if (kind === 'arrange' && !prompt.trim() && !skills.length) throw new Error('编排需要一句意图')
      const { job: started } = await call<{ job: { id: string } }>('story.jobs.start', { kind, path, args, skillPaths: ['arrange', 'render'].includes(kind) ? skills : [] }, 30_000)
      setJobId(started.id)
    } catch (cause) {
      setMessage(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="tasks-page">
      <header className="page-head"><div><h2>任务</h2></div><p className="muted">这里只发起任务；任务列表在任务管理窗口。</p></header>
      <div className="task-form">
        <div className="segmented">{(['arrange', 'render', 'video_add_episode', 'template'] as const).map((item) => <button key={item} className={kind === item ? 'active' : ''} onClick={() => setKind(item)}>{item === 'arrange' ? '编排' : item === 'render' ? '渲染' : item === 'video_add_episode' ? '追加一集' : '抽模板'}</button>)}</div>
        {(kind === 'render' || kind === 'video_add_episode') && <label className="field"><span>草稿</span><select value={draftId} onChange={(event) => setDraftId(event.target.value)}><option value="">选择草稿</option>{drafts.map((draft) => <option key={String(draft.id)} value={String(draft.id)}>{text(draft.title)}</option>)}</select></label>}
        {(kind === 'arrange' || kind === 'render') && <label className="field"><span>{kind === 'arrange' ? '编排意图' : '渲染提示'}</span><textarea rows={3} value={prompt} onChange={(event) => setPrompt(event.target.value)} /></label>}
        {(kind === 'arrange' || kind === 'render') && <SkillPicker value={skills} onChange={setSkills} disabled={busy} />}
        <div className="task-actions"><button className="primary" onClick={() => void start()} disabled={busy || active}>{busy ? '提交中…' : '提交任务'}</button><button onClick={() => void sdk.request('plugin:tasks', 'tasks.open', {}, { timeoutMs: 5000 }).catch(() => undefined)}>打开任务管理</button></div>
        {active && <div className="task-current" role="status"><span>{[job?.phase || '等待执行', job?.progress?.note].filter(Boolean).join(' · ')}</span><progress {...jobSteps(job)} aria-label="任务进度" /></div>}
        {job?.state === 'succeeded' && <p role="status">任务已完成</p>}
        {job?.state === 'cancelled' && <p role="status">任务已取消</p>}
        {job?.state === 'failed' && <p role="alert">{job.error?.message || '任务失败'}</p>}
        {progressError && <p role="alert">{progressError} <button onClick={retry}>重试查询</button></p>}
        {message && <p className="task-message">{message}</p>}
      </div>
    </div>
  )
}
