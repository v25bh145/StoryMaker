import { useStoryLocale } from '../locale'
import { pickTaskOutput } from '../taskOutput'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call, codeOf, messageOf, sdk } from '../api'
import { GraphApp, type GraphLocation, type RawMatch } from './App'
import { type GraphPayload } from './model'
import { RecordMenu, RecordsPage, menuAt, type ListMenu, type NodeTarget } from './Records'
import { englishNodeLabel, nodeLabel, NODE_TYPES } from '../copy'
import { Review, reviewIssueLabel } from '../panels'
import { useDeleteRecord } from '../DeleteRecord'
import { ArrangeFormatPicker, arrangeArgs, type ArrangeFormat } from '../ArrangeFormat'
import { Continuity } from '../Continuity'
import { GenerateStory } from '../GenerateStory'
import { JobOutputs } from '../JobOutputs'
import { SkillPicker } from '../Skills'
import { Tracks } from './Tracks'
import { RawData } from './RawData'
import { isStoryJobActive, useStoryJob } from '../useStoryJob'
import { TaskProgress, TaskManagerButton } from '../TaskProgress'
import { AnnotationManager, AnnotationProvider, AnnotationToggle, NodeAnnotations } from '../Annotations'
import './window.css'

type Page = 'overview' | 'graph' | 'beat' | 'arrange' | 'tracks' | 'world_rule' | 'review' | 'tasks' | 'annotations' | 'raw' | `records:${string}`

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
  for (let offset = 0; ;) {
    const batch = await call<{ rows: Row[]; total: number }>('story.rows', { path: dbPath, table, order, limit, offset }, 30_000)
    rows.push(...batch.rows)
    offset += batch.rows.length
    if (offset >= batch.total || batch.rows.length === 0) return rows
  }
}

function targetLocation(target?: NodeTarget | null): GraphLocation | null {
  return target?.type && target.id != null ? { id: `${target.type}:${target.id}` } : null
}

function text(value: unknown): string {
  if (value === null || value === undefined || value === '') return ''
  return String(value)
}

export function GraphWindow({ dbPath, focus, generation }: { dbPath: string; focus?: NodeTarget; generation?: { jobId: string } }) {
  const t = useStoryLocale()
  const [page, setPage] = useState<Page>(generation ? 'tasks' : 'graph')
  const [trackHistory, setTrackHistory] = useState<{ episode: number }>()
  const [task, setTask] = useState<TaskPage>(generation ? 'generate' : 'arrange')
  const [tasksExpanded, setTasksExpanded] = useState(Boolean(generation))
  const [generationJobId, setGenerationJobId] = useState(generation?.jobId ?? '')
  const [location, setLocation] = useState<GraphLocation | null>(() => targetLocation(focus))
  const [stats, setStats] = useState<Stats | null>(null)
  const [data, setData] = useState<GraphPayload | null>(null)
  const [rows, setRows] = useState<Record<string, Row[]>>({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [pageLoading, setPageLoading] = useState(false)
  const [pageError, setPageError] = useState('')
  const [rebuildJobId, setRebuildJobId] = useState('')
  const [rebuildBusy, setRebuildBusy] = useState(false)
  const { job: rebuildJob, error: rebuildError, retry: retryRebuild } = useStoryJob(rebuildJobId)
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
        const sources = ROW_SOURCE.filter(([key]) => keys?.includes(key))
        const optional = new Set(['shot', 'sceneBeat'])
        const schema = sources.some(([key]) => optional.has(key))
          ? await call<{ tables: { name: string }[] }>('story.schema', { path: dbPath }) : undefined
        if (cancelled) return
        const tables = new Set(schema?.tables.map(({ name }) => name))
        const entries = await Promise.all(sources.map(async ([key, table, order]) => [
          key, optional.has(key) && !tables.has(table) ? [] : await allRows(dbPath, table, order),
        ] as const))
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
  const locate = async (target: NodeTarget, noteId?: number) => {
    if (!await canLeave()) return
    setPage('graph')
    setLocation(noteId === undefined ? targetLocation(target) : { id: `annotation:${noteId}` })
  }

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    let cancelled = false
    void call<{ tables: Array<{name: string}>; views: Array<{name: string}> }>('story.schema', { path: dbPath }, 30_000)
      .then(({ tables, views }) => { if (!cancelled) setRawTables([...tables, ...views].map(({ name }) => name)) })
      .catch((cause) => { if (!cancelled) setError(messageOf(cause)) })
    return () => { cancelled = true }
  }, [dbPath])
  useEffect(() => {
    document.title = filename
    const offChanged = sdk.onEvent('story.dbChanged', (payload) => {
      const changed = payload as { dbPath?: string; types?: string[] }
      if (changed?.dbPath === dbPath && !changed.types?.includes('annotation')) void load()
    })
    const offFocus = sdk.onEvent('story.focus', (payload) => { if (payload) void locate(payload as NodeTarget) })
    const offRefresh = sdk.onEvent('story.refresh', () => { void load() })
    return () => { offChanged(); offFocus(); offRefresh() }
  }, [dbPath, filename, load])

  useEffect(() => sdk.onEvent('story.generation', (payload) => {
    void (async () => {
      if (!await canLeave()) return
      const { jobId } = payload as { jobId: string }
      if (jobId) setGenerationJobId(jobId)
      setTask('generate')
      setTasksExpanded(true)
      setPage('tasks')
    })()
  }), [])
  useEffect(() => sdk.onRequest('window.history.apply', (payload) => {
    const { scope } = payload as { scope: string }
    const [kind, path, target] = JSON.parse(scope) as [string, string, string | number]
    if (path !== dbPath) return
    if (kind === 'raw' && typeof target === 'string' && (page !== 'raw' || rawTable !== target)) {
      setRawTable(target)
      setRawMatch(undefined)
      setRawExpanded(true)
      setPage('raw')
    } else if (kind === 'tracks' && typeof target === 'number') {
      setTrackHistory({ episode: target })
      setPage('tracks')
    }
  }), [dbPath, page, rawTable])

  useEffect(() => sdk.onRequest('window.command', (payload) => {
    const command = (payload as { commandId: string }).commandId
    if (command === 'story.refresh') void load()
    if (command === 'story.generate') void (async () => {
      if (page === 'tasks' || await canLeave()) openGenerator()
    })()
    return { ok: true }
  }), [page, load])

  const removal = useDeleteRecord(dbPath, load, setError)
  const openGenerator = () => {
    setTask('generate')
    setTasksExpanded(true)
    setPage('tasks')
  }
  const onDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty
    setRawDirty(dirty)
  }, [])
  useEffect(() => {
    sdk.setTitle(rawDirty ? `${filename} •` : filename)
    sdk.setContext({ 'focus.dirty': rawDirty })
  }, [filename, rawDirty])

  const handleSavedShots = useCallback((spans: Record<number, { start: number; end: number }>) => {
    if (!Object.keys(spans).length) return
    setRows((current) => ({ ...current, shot: (current.shot ?? []).map((row) => {
      const span = spans[Number(row.id)]
      return span ? { ...row, start_ms: span.start, end_ms: span.end, time_ms: span.end - span.start } : row
    }) }))
  }, [])

  const open = (target: NodeTarget) => {
    void call('story.openDetail', { path: dbPath, ...target }).catch((cause) => setError(messageOf(cause)))
  }
  const create = (type: string, initial?: Row) => {
    void call('story.openDetail', { path: dbPath, type, draft: true, initial }).catch((cause) => setError(messageOf(cause)))
  }

  const rebuildFromSource = async () => {
    if (rebuildBusy || (rebuildJobId && isStoryJobActive(rebuildJob))) return
    setRebuildBusy(true)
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
      const { job } = await call<{ job: { id: string } }>('story.createProject', { kind: 'build_text', dbPath: target, args: { source } }, 30_000)
      setRebuildJobId(job.id)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setRebuildBusy(false)
    }
  }

  const recordLabel = (type: string) => t(nodeLabel(type), englishNodeLabel(type))
  const navButton = (id: Page, label: string) => <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => void navigate(id)}>{label}</button>
  const listType = page.startsWith('records:') ? page.slice('records:'.length) : null
  return (
    <AnnotationProvider dbPath={dbPath}><div className="story-window">
      <header className="story-file"><strong title={dbPath}>{filename}</strong><span title={dbPath}>{dbPath}</span><button disabled={loading} onClick={() => void load()}>{loading ? t('正在读取…', 'Loading…') : t('刷新', 'Refresh')}</button></header>
      <div className="story-workspace">
        <aside className="story-sidebar">
          <nav aria-label={t('故事页面', 'Story pages')}>
            <div className="story-nav-group">
              {navButton('graph', t('全图', 'Graph'))}{navButton('overview', t('概览', 'Overview'))}{navButton('tracks', t('轨道', 'Tracks'))}{navButton('annotations', t('批注', 'Annotations'))}
            </div>
            <details open>
              <summary>{t('节点列表', 'Story records')}</summary>
              {RECORD_SECTIONS.map((section) => <div className="story-node-group" key={section[0]}>{section.map((type) => type === 'arrange' ? navButton(type, t('编排', 'Arrangements')) : ['beat', 'world_rule'].includes(type) ? navButton(type as Page, recordLabel(type)) : navButton(`records:${type}`, recordLabel(type)))}</div>)}
            </details>
            <details className="story-data-nav" open={rawExpanded}>
              <summary onClick={(event) => {
                event.preventDefault()
                setRawExpanded(!rawExpanded)
              }}>{t('原始数据', 'Raw Data')}</summary>
              <div className="raw-table-nav" aria-label={t('数据表', 'Data tables')}>
                {rawTables.map((table) => <button key={table} title={table} aria-current={page === 'raw' && rawTable === table ? 'page' : undefined}
                  onClick={() => void openRaw(table)}>{table}</button>)}
              </div>
            </details>
            <div className="story-nav-group">
              <p className="nav-section">{t('工作流', 'Workflows')}</p>{navButton('review', t('审阅', 'Review'))}
            </div>
            <details className="story-task-nav" open={tasksExpanded} onToggle={(event) => setTasksExpanded(event.currentTarget.open)}>
              <summary>{t('任务', 'Tasks')}</summary>
              <div className="story-node-group" role="group" aria-label={t('任务类型', 'Task types')}>
                {(Object.keys(taskOptions) as TaskPage[]).map((item) => <button key={item}
                  aria-current={page === 'tasks' && task === item ? 'page' : undefined}
                  onClick={() => void (async () => {
                    if (page !== 'tasks' && !await canLeave()) return
                    setTask(item)
                    setPage('tasks')
                  })()}>{t(taskOptions[item].label[0], taskOptions[item].label[1])}</button>)}
              </div>
            </details>
          </nav>
        </aside>
        <main className="story-main">
          {(error || pageError) && <div className="banner error">{error || pageError}</div>}
          {pageLoading && page !== 'overview' && <p className={page === 'tracks' || page === 'tasks' ? 'page-loading page-loading-float' : 'page-loading'} role="status">{t('正在读取记录…', 'Loading records…')}</p>}
          {page === 'annotations' && <AnnotationManager nodes={data?.nodes ?? []} locate={locate} open={open} />}
          {page === 'overview' && !pageError && <Overview stats={stats} onJump={navigate} />}
          <div className="graph-host" hidden={page !== 'graph'}>
            <GraphApp dbPath={dbPath} data={data} location={location} onChange={() => void load()} onRawMatch={(match) => void openRaw(match.table, match)} />
          </div>
          {page === 'beat' && !pageLoading && <BeatsPage rows={rows} onOpen={open} onLocate={locate} onCreate={() => create('beat')} onGenerate={openGenerator} onDelete={removal.open} />}
          {page === 'tracks' && <Tracks rows={rows} dbPath={dbPath} loading={pageLoading || loading} onDirty={onDirty} onReload={load} onShotsSaved={handleSavedShots} historyTarget={trackHistory} />}
          {page === 'arrange' && !pageLoading && <ArrangePage rows={rows} onOpen={open} onLocate={locate} onCreate={create} onDelete={removal.open} />}
          {page === 'world_rule' && !pageLoading && <WorldPage rows={rows} onOpen={open} onLocate={locate} onCreate={() => create('world_rule')} onDelete={removal.open} />}
          {listType && NODE_TYPES.includes(listType) && <RecordsPage key={listType} type={listType} nodes={data?.nodes ?? []} onOpen={open} onLocate={locate} onCreate={() => create(listType)} onDelete={removal.open} />}
          {page === 'review' && rebuildJobId && <div className="banner">
            <TaskProgress id={rebuildJobId} job={rebuildJob} />
            {rebuildJob?.error?.message && <p role="alert">{rebuildJob.error.message}</p>}
            {rebuildError && <p role="alert">{rebuildError} <button onClick={retryRebuild}>{t('重试查询', 'Retry')}</button></p>}
          </div>}
          {page === 'review' && <Review projectPath={dbPath} selection={null} onSelect={() => undefined} onLocate={(row) => open({ type: row.source, id: row.target_id })} onRebuild={() => void rebuildFromSource()} />}
          <div hidden={page !== 'tasks'} className="story-tasks-host">
            <TasksPage dbPath={dbPath} drafts={rows.draft ?? []} selected={task} onSelectTask={setTask}
              generationJobId={generationJobId} onGenerationJob={setGenerationJobId} onLocate={(type, id) => open({ type, id })} nodes={data?.nodes ?? (loading ? undefined : [])} />
          </div>
          {removal.dialog}
          {page === 'raw' && <RawData key={JSON.stringify([rawTable, rawMatch])} dbPath={dbPath} table={rawTable} initialMatch={rawMatch} onDirty={onDirty} />}
        </main>
      </div>
    </div></AnnotationProvider>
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
          <p className="muted">{Object.entries(stats.review.byIssue ?? {}).map(([key, value]) => `${reviewIssueLabel(key)} ${value}`).join(' · ') || '没有待处理问题'}</p>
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

function BeatsPage({ rows, onOpen, onLocate, onCreate, onGenerate, onDelete }: {
  rows: Record<string, Row[]>; onOpen: (target: NodeTarget) => void; onLocate: (target: NodeTarget) => void
  onCreate: () => void; onGenerate: () => void; onDelete: (target: NodeTarget) => void
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [notesShown, setNotesShown] = useState(false)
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
          <button className="primary" onClick={onGenerate}>创作助手</button><AnnotationToggle targets={beats.map((row) => ({ type: 'beat', id: Number(row.id) }))} shown={notesShown} onChange={setNotesShown} />
        </div>
      </header>
      {beats.length > 0 && <div className="beat-trends">
        <BeatTrend label="情绪" values={emotions} low={-5} high={5} />
        <BeatTrend label="张力" values={tensions} low={0} high={10} />
      </div>}
      <div className="table-wrap">
        <table className="story-table">
          <thead><tr><th>标题</th><th>ID</th><th>序号</th><th>时间线</th><th>情节线</th><th>情绪</th><th>张力</th><th>出场</th><th>功能</th><th>价值</th></tr></thead>
          <tbody>
            {beats.map((row, index) => (
              <tr key={String(row.id)} onContextMenu={(event) => { setMenu(menuAt(event, { type: 'beat', id: Number(row.id) })) }} onClick={() => onOpen({ type: 'beat', id: Number(row.id) })}>
                <td><button className="record-title">{text(row.title)}</button><small>{text(row.story_time_text)}</small>{notesShown && <NodeAnnotations target={{ type: 'beat', id: Number(row.id) }} />}</td>
                <td className="num">{text(row.id)}</td><td className="num">{text(row.ordinal)}</td>
                <td>{timeline.get(row.timeline_id) ?? '—'}</td>
                <td>{plots.get(Number(row.id))?.join('、') || '—'}</td>
                <td><BeatMeter value={emotions[index]} emotion /></td>
                <td><BeatMeter value={tensions[index]} /></td>
                <td className="num">{cast.get(Number(row.id)) ?? 0}</td>
                <td>{text(row.function_tag)}</td>
                <td>{text(row.value_from)}{text(row.value_from) && text(row.value_to) ? ' → ' : ''}{text(row.value_to)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {menu && <RecordMenu menu={menu} onClose={() => setMenu(null)} onOpen={onOpen} onLocate={onLocate} onDelete={onDelete} />}
    </div>
  )
}

function BeatMeter({ value, emotion = false }: { value: number; emotion?: boolean }) {
  return <span className={`beat-meter ${emotion ? 'emotion' : 'tension'} ${value < 0 ? 'negative' : ''}`}>
    <span className="meter-track" aria-hidden="true"><i style={{ width: `${Math.abs(value) * 10}%`, left: emotion && value < 0 ? `${50 + value * 10}%` : emotion ? '50%' : 0 }} /></span>
    <span>{emotion && value > 0 ? '+' : ''}{value}</span>
  </span>
}

function BeatTrend({ label, values, low, high }: { label: string; values: number[]; low: number; high: number }) {
  const x = (index: number) => values.length === 1 ? 240 : 5 + index / (values.length - 1) * 470
  const y = (value: number) => 57 - (value - low) / (high - low) * 52
  const points = values.map((value, index) => `${x(index)},${y(value)}`).join(' ')
  return <figure className={low < 0 ? 'beat-trend emotion' : 'beat-trend tension'}>
    <figcaption><strong>{label}</strong><span>{low} 至 {high}</span></figcaption>
    <svg viewBox="0 0 480 62" preserveAspectRatio="none" role="img" aria-label={`${label}随列表中各拍的变化`}>
      {[high, (low + high) / 2, low].map((guide) => <line key={guide} x1="0" x2="480" y1={y(guide)} y2={y(guide)} />)}
      {values.length > 1 ? <polyline points={points} /> : <circle cx={x(0)} cy={y(values[0])} r="3" />}
    </svg>
  </figure>
}

const ARRANGE_TYPES = ['draft', 'episode', 'scene', 'shot']
const PARENT_FIELDS = ['draft_id', 'episode_id', 'scene_id']
const DEFAULT_COLLAPSED = new Set(['scene'])

function ArrangePage({ rows, onOpen, onLocate, onCreate, onDelete }: {
  rows: Record<string, Row[]>
  onOpen: (target: NodeTarget) => void
  onLocate: (target: NodeTarget) => void
  onCreate: (type: string, initial?: Row) => void
  onDelete: (target: NodeTarget) => void
}) {
  const [collapsed, setCollapsed] = useState(() => new Set(DEFAULT_COLLAPSED))
  const [notesShown, setNotesShown] = useState(false)
  const [menu, setMenu] = useState<ListMenu | null>(null)
  const children = useMemo(() => PARENT_FIELDS.map((field, index) => {
    const groups = new Map<number, Row[]>()
    for (const row of rows[ARRANGE_TYPES[index + 1]!] ?? []) {
      const parent = Number(row[field])
      if (!groups.has(parent)) groups.set(parent, [])
      groups.get(parent)!.push(row)
    }
    return groups
  }), [rows])

  const episodeShotCount = (id: number) => (children[1]?.get(id) ?? [])
    .reduce((count, scene) => count + (children[2]?.get(Number(scene.id))?.length ?? 0), 0)

  const visibleTargets = (list: Row[], depth: number): NodeTarget[] => list.flatMap((row) => {
    const type = ARRANGE_TYPES[depth]!
    const id = Number(row.id)
    const folded = collapsed.has(`${type}:${id}`) !== collapsed.has(type)
    return [{ type, id }, ...(!folded ? visibleTargets(children[depth]?.get(id) ?? [], depth + 1) : [])]
  })

  const drawRows = (list: Row[], depth: number) => list.map((row) => {
    const type = ARRANGE_TYPES[depth]!
    const id = Number(row.id)
    const key = `${type}:${id}`
    const nested = children[depth]?.get(id) ?? []
    const folded = collapsed.has(key) !== collapsed.has(type)
    const target = { type, id }
    const label = type === 'draft' ? text(row.title) : type === 'episode' ? `第 ${text(row.no)} 章 ${text(row.title)}`
      : type === 'scene' ? text(row.slugline) || `第 ${text(row.ordinal)} 场` : `镜头 ${text(row.ordinal)}`
    const summary = type === 'shot'
      ? [row.shot_size, row.camera_mov, row.camera_angle, `${text(row.time_ms)} ms`].filter(Boolean).join(' · ')
      : type === 'scene' ? `${nested.length} 镜`
      : type === 'episode' ? `${nested.length} 场 · ${episodeShotCount(id)} 镜`
      : `${nested.length} 章 · ${nested.reduce((count, chapter) => count + episodeShotCount(Number(chapter.id)), 0)} 镜`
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
        </div>{notesShown && <NodeAnnotations target={target} />}</td>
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
        <button onClick={() => setCollapsed(new Set(ARRANGE_TYPES))}>折叠全部</button><AnnotationToggle targets={visibleTargets(rows.draft ?? [], 0)} shown={notesShown} onChange={setNotesShown} />
      </div></header>
      <div className="table-wrap"><table className="story-table tree">
        <thead><tr><th>标题</th><th>ID</th><th>类型</th><th>摘要</th></tr></thead>
        <tbody>{drawRows(rows.draft ?? [], 0)}</tbody>
      </table></div>
      {!rows.draft?.length && <p className="page-loading">暂无草稿</p>}
      {menu && <RecordMenu menu={menu} onClose={() => setMenu(null)} onOpen={onOpen} onLocate={onLocate} onDelete={onDelete}
        onCreate={parentField ? () => onCreate(ARRANGE_TYPES[childIndex + 1]!, { [parentField]: menu.id }) : undefined} />}
    </div>
  )
}

function WorldPage({ rows, onOpen, onLocate, onCreate, onDelete }: { rows: Record<string, Row[]>; onOpen: (target: NodeTarget) => void; onLocate: (target: NodeTarget) => void; onCreate: () => void; onDelete: (target: NodeTarget) => void }) {
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [notesShown, setNotesShown] = useState(false)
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
        <button onClick={onCreate}>新增世界观</button><AnnotationToggle targets={list.map((row) => ({ type: 'world_rule', id: Number(row.id) }))} shown={notesShown} onChange={setNotesShown} />
      </div></header>
      <div className="table-wrap"><table className="story-table"><thead><tr><th>标题</th><th>ID</th><th>类型</th><th>陈述</th><th>代价</th><th>限制</th></tr></thead><tbody>
        {list.map((row) => <tr key={String(row.id)} onClick={() => onOpen({ type: 'world_rule', id: Number(row.id) })} onContextMenu={(event) => { setMenu(menuAt(event, { type: 'world_rule', id: Number(row.id) })) }}><td><button className="record-title">{text(row.name)}</button>{notesShown && <NodeAnnotations target={{ type: 'world_rule', id: Number(row.id) }} />}</td><td className="num">{text(row.id)}</td><td>{text(row.kind)}</td><td>{text(row.statement)}</td><td>{text(row.cost)}</td><td>{text(row.limits)}</td></tr>)}
      </tbody></table></div>
      {menu && <RecordMenu menu={menu} onClose={() => setMenu(null)} onOpen={onOpen} onLocate={onLocate} onDelete={onDelete} />}
    </div>
  )
}

const taskOptions = {
  arrange: { label: ['编排', 'Arrange'], description: ['将故事拍组织成小说章节或短剧分集。', 'Organize story beats into chapters or short drama episodes.'] },
  render: { label: ['渲染', 'Write Chapters'], description: ['将编排好的草稿导出为 Markdown 正文。', 'Export an arranged draft as Markdown chapters.'] },
  video_add_episode: { label: ['追加一集', 'Import Another Episode'], description: ['从视频提取场景和镜头，追加到选定草稿。', 'Extract scenes and shots from a video and add them to a draft.'] },
  template: { label: ['抽模板', 'Extract Template'], description: ['从当前故事提取可供新项目复用的结构。', 'Save a reusable story structure for new projects.'] },
  continuity: { label: ['连续性校验', 'Check Continuity'], description: ['核对时间线、角色认知和伏笔，定位有证据的冲突。', 'Look for conflicts in timelines, character knowledge, and foreshadowing.'] },
  generate: { label: ['创作助手', 'Writing Assistant'], description: ['讨论创作问题、起草文字，或预览并应用故事库变更。', 'Discuss the story, draft text, or review and apply library changes.'] },
} as const
type TaskPage = keyof typeof taskOptions
type TaskKind = Exclude<TaskPage, 'generate' | 'continuity'>

function TasksPage({ dbPath, drafts, selected, onSelectTask, generationJobId, onGenerationJob, onLocate, nodes }: {
  dbPath: string; drafts: Row[]; selected: TaskPage; onSelectTask: (task: TaskPage) => void
  onLocate: (type: string, id: number) => void
  generationJobId: string; onGenerationJob: (id: string) => void; nodes?: GraphPayload['nodes']
}) {
  const t = useStoryLocale()
  const kind: TaskKind = selected === 'generate' || selected === 'continuity' ? 'arrange' : selected
  const [format, setFormat] = useState<ArrangeFormat>('novel')
  const [suggestion, setSuggestion] = useState<{ prompt: string }>()
  const [prompts, setPrompts] = useState({ arrange: '', render: '' })
  const [skills, setSkills] = useState<string[]>([])
  const [draftId, setDraftId] = useState('')
  const [outputs, setOutputs] = useState({ render: '', template: '' })
  const outputKind = kind === 'render' || kind === 'template' ? kind : undefined
  const chooseOutput = async () => {
    if (!outputKind) return
    try {
      const selected = await pickTaskOutput(outputKind, dbPath)
      if (selected) setOutputs((current) => ({ ...current, [outputKind]: selected }))
    } catch (cause) { setMessage(messageOf(cause)) }
  }
  const [messages, setMessages] = useState<Partial<Record<TaskKind, string>>>({})
  const [jobIds, setJobIds] = useState<Partial<Record<TaskKind, string>>>({})
  const jobId = jobIds[kind] ?? ''
  const message = messages[kind]
  const setMessage = (value: string) => setMessages((current) => ({ ...current, [kind]: value }))
  const setJobId = (value: string) => setJobIds((current) => ({ ...current, [kind]: value }))
  const [busy, setBusy] = useState(false)
  const { job, error: progressError, retry } = useStoryJob(jobId)
  const active = Boolean(jobId && isStoryJobActive(job))
  const start = async () => {
    setBusy(true)
    setJobId('')
    setMessage('')
    try {
      let args: Record<string, unknown>
      if (kind === 'arrange') args = { db_path: dbPath, prompt: prompts.arrange.trim(), ...arrangeArgs[format] }
      else if (kind === 'render') {
        if (!draftId) throw new Error(t('先选一份草稿', 'Choose a draft first'))
        args = { db_path: dbPath, draft_ids: [Number(draftId)], out_dir: outputs.render, prompt: prompts.render.trim() || '把这份草稿渲染成正文' }
      } else if (kind === 'template') args = { action: 'abstract', db_path: dbPath, out_db: outputs.template }
      else {
        if (!draftId) throw new Error(t('先选一份草稿', 'Choose a draft first'))
        const files = await sdk.request<string[]>('main', 'dialog.openFile', { title: t('选择要追加的视频', 'Choose the next episode'), defaultPath: dbPath }, { timeoutMs: 5 * 60_000 })
        const source = (files ?? []).find((file) => /\.(mp4|mov|mkv|m4v|webm)$/i.test(file))
        if (!source) throw new Error(t('没有选择视频文件', 'No video was selected'))
        args = { db_path: dbPath, draft_id: Number(draftId), source }
      }
      const { job: started } = await call<{ job: { id: string } }>('story.jobs.start', { kind, path: dbPath, args, skillPaths: skills }, 30_000)
      setJobId(started.id)
    } catch (cause) {
      setMessage(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      setBusy(false)
    }
  }
  const locked = busy || active
  const missingDraft = (kind === 'render' || kind === 'video_add_episode') && !draftId
  return (
    <div className="tasks-page">
      <header className="tasks-header">
        <h2>{t('任务', 'Tasks')}</h2>
        <TaskManagerButton />
      </header>
      <div className="tasks-workspace">
        <section className="tasks-card" aria-labelledby="story-task-heading">
          <header className="tasks-card-head"><h3 id="story-task-heading">{t(taskOptions[selected].label[0], taskOptions[selected].label[1])}</h3>
            <p>{t(taskOptions[selected].description[0], taskOptions[selected].description[1])}</p></header>
          <div hidden={selected !== 'generate'}><GenerateStory dbPath={dbPath} jobId={generationJobId} onJob={onGenerationJob} nodes={nodes} suggestion={suggestion} /></div>
          <div hidden={selected !== 'continuity'}><Continuity dbPath={dbPath} onLocate={onLocate} onSuggest={(prompt) => {
            setSuggestion({ prompt }); onSelectTask('generate')
          }} /></div>
          <div className="task-form" hidden={selected === 'generate' || selected === 'continuity'}>
            {kind === 'arrange' && <ArrangeFormatPicker value={format} onChange={setFormat} disabled={locked} />}
            {(kind === 'render' || kind === 'video_add_episode') && <label className="field"><span>{t('草稿', 'Draft')}</span>
              <select value={draftId} disabled={locked} onChange={(event) => setDraftId(event.target.value)}>
                <option value="">{t('选择草稿', 'Choose a draft')}</option>
                {drafts.map((draft) => <option key={String(draft.id)} value={String(draft.id)}>{text(draft.title)}</option>)}
              </select></label>}
            {(kind === 'arrange' || kind === 'render') && <label className="field">
              <span>{kind === 'arrange' ? t('编排意图', 'Arrangement instructions') : t('渲染提示', 'Writing instructions')}</span>
              <textarea rows={4} disabled={locked} value={prompts[kind]}
                placeholder={kind === 'render' ? t('例如：保留第三人称视角', 'For example, keep the third-person point of view') : format === 'novel' ? t('例如：按双主角视角交替分章', 'For example, alternate the two protagonists’ perspectives by chapter') : t('例如：开场交代冲突，每集结尾留悬念', 'For example, establish the conflict first and end each episode on a cliffhanger')}
                onChange={(event) => setPrompts({ ...prompts, [kind]: event.target.value })} />
            </label>}
            <SkillPicker value={skills} onChange={setSkills} disabled={locked} />
            {outputKind && <div className="project-file">
              <button disabled={locked} onClick={() => void chooseOutput()}>
                {outputKind === 'render' ? t('选择输出目录…', 'Choose Output Folder…') : t('选择输出文件…', 'Choose Output File…')}
              </button>
              {outputs[outputKind] && <code title={outputs[outputKind]}>{outputs[outputKind]}</code>}
            </div>}
            <div className="task-actions"><button className="primary" onClick={() => void start()}
              disabled={locked || missingDraft || Boolean(outputKind && !outputs[outputKind]) ||
                (kind === 'arrange' && !prompts.arrange.trim() && !skills.length)}>{busy ? t('提交中…', 'Submitting…') : t('提交任务', 'Start Task')}</button></div>
            <TaskProgress id={jobId} job={job} />
            <JobOutputs paths={job?.outputs} />
            {job?.state === 'failed' && <p role="alert">{job.error?.message || t('任务失败', 'Task failed')}</p>}
            {progressError && <p role="alert">{progressError} <button onClick={retry}>{t('重试查询', 'Retry')}</button></p>}
          </div>
          {message && <p className="task-message" role="alert">{message}</p>}
        </section>
      </div>
    </div>
  )
}
