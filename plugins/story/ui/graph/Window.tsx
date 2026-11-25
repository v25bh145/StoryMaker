import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call, codeOf, messageOf, sdk } from '../api'
import { GraphApp } from './App'
import { Review } from '../panels'
import { RawData } from './RawData'
import './window.css'

type Page = 'overview' | 'graph' | 'beats' | 'arrange' | 'world' | 'review' | 'tasks' | 'raw'

interface Stats {
  meta: { title?: string; kind?: string; language?: string; targetForm?: string | null; schemaVersion?: number }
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

const NAV: Array<{ id: Page; label: string; section?: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'graph', label: '图谱' },
  { id: 'beats', label: '拍', section: '列表' },
  { id: 'arrange', label: '编排' },
  { id: 'world', label: '世界观' },
  { id: 'review', label: '审阅' },
  { id: 'tasks', label: '任务' },
  { id: 'raw', label: '原始数据', section: '数据' },
]

function text(value: unknown): string {
  if (value === null || value === undefined || value === '') return ''
  return String(value)
}

export function GraphWindow({ dbPath, initialTitle }: { dbPath: string; initialTitle?: string }): React.ReactElement {
  const [page, setPage] = useState<Page>('graph')
  const [title, setTitle] = useState(initialTitle || '')
  const [stats, setStats] = useState<Stats | null>(null)
  const [rows, setRows] = useState<Record<string, Row[]>>({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [focusedIds, setFocusedIds] = useState<Set<string>>(() => new Set())
  const [rawDirty, setRawDirty] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      await call('story.service.ensure', {}, 20_000)
      const [statsPayload, draft, episode, scene, beat, timeline, plotline, beatPlotline, beatEntity, world] = await Promise.all([
        call<Stats>('story.stats', { path: dbPath }, 30_000),
        call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T3_5_draft', limit: 200, order: 'id', dir: 'asc' }, 30_000),
        call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T3_1_episode', limit: 500, order: 'no', dir: 'asc' }, 30_000),
        call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T3_2_scene', limit: 500, order: 'ordinal', dir: 'asc' }, 30_000),
        call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T2_1_beat', limit: 500, order: 'ordinal', dir: 'asc' }, 30_000),
        call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T1_1_timeline', limit: 200, order: 'id', dir: 'asc' }, 30_000),
        call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T1_9_plotline', limit: 200, order: 'id', dir: 'asc' }, 30_000),
        call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T2_11_beat_plotline', limit: 500, order: 'beat_id', dir: 'asc' }, 30_000),
        call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T2_2_beat_entity', limit: 500, order: 'beat_id', dir: 'asc' }, 30_000),
        call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T1_8_world_rule', limit: 500, order: 'id', dir: 'asc' }, 30_000),
      ])
      setStats(statsPayload)
      setTitle((previous) => statsPayload.meta?.title || previous)
      setRows({ draft: draft.rows, episode: episode.rows, scene: scene.rows, beat: beat.rows, timeline: timeline.rows, plotline: plotline.rows, beatPlotline: beatPlotline.rows, beatEntity: beatEntity.rows, world: world.rows })
    } catch (cause) {
      setError(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      setLoading(false)
    }
  }, [dbPath])

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    const onFocus = (event: Event) => setFocusedIds(new Set((event as CustomEvent<string[]>).detail ?? []))
    window.addEventListener('story:graph-focus', onFocus)
    return () => window.removeEventListener('story:graph-focus', onFocus)
  }, [])
  useEffect(() => {
    const off = sdk.onEvent('story.dbChanged', (payload) => {
      const changed = payload as { dbPath?: string } | null
      if (changed?.dbPath === dbPath) void load()
    })
    return off
  }, [dbPath, load])

  useEffect(() => {
    const onDirty = (event: Event) => setRawDirty(Boolean((event as CustomEvent).detail))
    window.addEventListener('story-raw-dirty', onDirty)
    return () => window.removeEventListener('story-raw-dirty', onDirty)
  }, [])

  useEffect(() => { document.title = title ? `${title} · 故事图谱` : '故事图谱' }, [title])

  const navigate = (next: Page) => {
    if (page === 'raw' && rawDirty && next !== 'raw' && !window.confirm('原始数据有未保存修改，切换会丢弃。继续？')) return
    setPage(next)
    if (next === 'raw') setError('')
  }

  const rebuildFromSource = async () => {
    try {
      const files = await sdk.request<string[]>('main', 'dialog.openFile', {
        title: '选择重建源文本',
        filters: [{ name: '文本', extensions: ['md', 'txt'] }],
      })
      const source = Array.isArray(files) ? files[0] : ''
      if (!source) return
      await call('story.jobs.start', { kind: 'build_text', dbPath, args: { source, overwrite: false } }, 30_000)
    } catch {
      // 失败由任务窗口展示；这里不打断审阅页。
    }
  }

  return (
    <div className="story-window">
      <aside className="story-sidebar">
        <header>
          <p className="eyebrow">故事图谱</p>
          <h1>{title || '未命名故事'}</h1>
          <p className="story-path" title={dbPath}>{dbPath.split('/').pop()}</p>
          {stats?.meta?.schemaVersion != null && <p className="story-schema">schema v{stats.meta.schemaVersion}{stats.meta.kind ? ` · ${stats.meta.kind}` : ''}</p>}
        </header>
        <nav>
          {NAV.map((item) => (
            <div key={item.id}>
              {item.section && <p className="nav-section">{item.section}</p>}
              <button className={page === item.id ? 'active' : ''} onClick={() => navigate(item.id)}>{item.label}</button>
            </div>
          ))}
        </nav>
        <footer><button onClick={() => void load()} disabled={loading}>{loading ? '刷新中…' : '刷新数据'}</button></footer>
      </aside>

      <main className="story-main">
        {error && <div className="banner error">{error}</div>}
        {page !== 'graph' && page !== 'raw' && loading && <p className="page-loading">正在读取…</p>}
        {page === 'overview' && <Overview stats={stats} onJump={(target) => navigate(target)} />}
        <div className="graph-host" hidden={page !== 'graph'}><GraphApp /></div>
        {page === 'beats' && <BeatsPage rows={rows} dbPath={dbPath} focused={focusedIds} />}
        {page === 'arrange' && <ArrangePage dbPath={dbPath} rows={rows} focused={focusedIds} />}
        {page === 'world' && <WorldPage rows={rows} dbPath={dbPath} focused={focusedIds} />}
        {page === 'review' && <Review projectPath={dbPath} selection={null} onSelect={() => undefined} onLocate={(row) => void call('story.openDetail', { path: dbPath, type: row.source === 'entity' ? 'entity' : row.source === 'beat' ? 'beat' : 'foreshadow', id: row.target_id }).catch(() => undefined)} onRebuild={() => void rebuildFromSource()} />}
        {page === 'tasks' && <TasksPage dbPath={dbPath} drafts={rows.draft ?? []} />}
        {page === 'raw' && <RawData dbPath={dbPath} />}
      </main>
    </div>
  )
}

function Overview({ stats, onJump }: { stats: Stats | null; onJump: (page: Page) => void }) {
  if (!stats) return <p className="page-loading">正在读取概览…</p>
  return (
    <div className="overview">
      <header className="page-head">
        <div><p className="eyebrow">概览</p><h2>{stats.meta.title || '未命名故事'}</h2></div>
        <div className="meta-pills">
          <span>{stats.meta.kind || 'kind 未知'}</span><span>{stats.meta.language || '语言未知'}</span>
          <span>schema v{stats.meta.schemaVersion}</span>
        </div>
      </header>
      <section className="stat-grid">
        {COUNT_LABELS.map(([key, label]) => (
          <button key={key} onClick={() => {
            if (key === 'beats') return onJump('beats')
            if (key === 'worldRules') return onJump('world')
            const type = { entities: 'entity', relations: 'relation', aliases: 'alias', facts: 'fact', knowledge: 'knowledge', stateChanges: 'state_change', foreshadows: 'foreshadow', openForeshadows: 'foreshadow', timelines: 'timeline', plotlines: 'plotline', themes: 'theme', drafts: 'draft', episodes: 'episode', scenes: 'scene', shots: 'shot' }[key]
            onJump('graph')
            if (type) window.dispatchEvent(new CustomEvent('story-graph-type', { detail: type }))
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

function BeatsPage({ rows, dbPath, focused }: { rows: Record<string, Row[]>; dbPath: string; focused: Set<string> }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; row: Row } | null>(null)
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
    <div className="list-page">
      <header className="page-head">
        <div><p className="eyebrow">列表</p><h2>拍 <small>{beats.length}</small></h2></div>
        <div className="list-tools">
          <input placeholder="搜索标题" value={query} onChange={(event) => setQuery(event.target.value)} />
          <select value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="">全部时间线</option>
            {[...timeline.entries()].map(([id, name]) => <option key={String(id)} value={String(id)}>{name}</option>)}
          </select>
        </div>
      </header>
      <div className="table-wrap">
        <table className="story-table">
          <thead><tr><th>#</th><th>标题</th><th>时间线</th><th>情节线</th><th>情绪</th><th>张力</th><th>出场</th><th>功能</th><th>价值</th></tr></thead>
          <tbody>
            {beats.map((row, index) => (
              <tr key={String(row.id)} className={focused.has(`beat:${row.id}`) ? 'focused' : ''} onContextMenu={(event) => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, row }) }} onDoubleClick={() => void call('story.openDetail', { path: dbPath, type: 'beat', id: row.id }).catch(() => undefined)}>
                <td className="num">{text(row.ordinal)}</td>
                <td><b>{text(row.title)}</b><small>{text(row.story_time_text)}</small></td>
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
      {menu && (
        <div className="list-menu" style={{ left: menu.x, top: menu.y }} onClick={() => setMenu(null)}>
          <button onClick={() => void call('story.openDetail', { path: dbPath, type: 'beat', id: menu.row.id }).catch(() => undefined)}>打开详情</button>
          <button onClick={() => void call('story.openGraph', { path: dbPath, focus: { type: 'beat', id: menu.row.id } }).catch(() => undefined)}>在图谱中查看</button>
          <button onClick={() => window.dispatchEvent(new CustomEvent('story:list-focus', { detail: `beat:${menu.row.id}` }))}>设为聚焦</button>
          <button onClick={() => void navigator.clipboard.writeText(String(menu.row.id)).catch(() => undefined)}>复制 ID</button>
        </div>
      )}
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
  return <svg className="spark" width={width} height={height}><line x1={zero} y1={2} x2={zero} y2={height - 2} stroke="#d8d0bf" /><line x1={x} y1={center - 5} x2={x} y2={center + 5} stroke={color} strokeWidth={2} /></svg>
}

function ArrangePage({ dbPath, rows, focused }: { dbPath: string; rows: Record<string, Row[]>; focused: Set<string> }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [menu, setMenu] = useState<{ x: number; y: number; type: string; initial: Record<string, unknown>; id?: number } | null>(null)
  const [expandedShots, setExpandedShots] = useState<Set<string>>(() => new Set())
  const [shotRows, setShotRows] = useState<Row[]>([])
  const loadedScenes = useRef<Set<string>>(new Set())
  const loadShots = useCallback(async (sceneKey: string) => {
    if (loadedScenes.current.has(sceneKey)) return
    loadedScenes.current.add(sceneKey)
    const sceneId = sceneKey.replace(/^s/, '')
    try {
      const result = await call<{ rows: Row[] }>('story.rows', { path: dbPath, table: 'T3_4_shot', limit: 500, order: 'ordinal', dir: 'asc', filters: [{ column: 'scene_id', op: 'eq', value: Number(sceneId) }] }, 20_000)
      setShotRows((previous) => [...previous.filter((row) => String(row.scene_id) !== sceneId), ...result.rows])
    } catch (cause) {
      setMenu(null)
      console.warn('load shots failed', cause)
    }
  }, [dbPath])
  const scenes = new Map((rows.scene ?? []).map((row) => [String(row.id), row]))
  const shots = new Map<string, Row[]>()
  for (const shot of [...(rows.shot ?? []), ...shotRows]) {
    const key = String(shot.scene_id)
    shots.set(key, [...(shots.get(key) ?? []), shot])
  }
  const episodeRows = new Map((rows.episode ?? []).map((row) => [String(row.id), row]))
  const episodes = new Map<string, Row[]>()
  for (const scene of rows.scene ?? []) {
    const key = String(scene.episode_id)
    episodes.set(key, [...(episodes.get(key) ?? []), scene])
  }
  const drafts = new Map<string, Row[]>()
  for (const episode of rows.episode ?? []) {
    const key = String(episode.draft_id)
    drafts.set(key, [...(drafts.get(key) ?? []), episode])
  }
  const toggle = (key: string, target: 'scene' | 'shots') => {
    if (target === 'shots') {
      setExpandedShots((previous) => {
        const next = new Set(previous)
        if (next.has(key)) next.delete(key)
        else { next.add(key); void loadShots(key) }
        return next
      })
    } else {
      setCollapsed((previous) => { const next = new Set(previous); if (next.has(key)) next.delete(key); else next.add(key); return next })
    }
  }
  return (
    <div className="list-page">
      <header className="page-head"><div><p className="eyebrow">列表</p><h2>编排</h2></div><div className="list-tools"><button onClick={() => { setCollapsed(new Set()); setExpandedShots(new Set()) }}>展开全部</button><button onClick={() => { setCollapsed(new Set([...(rows.draft ?? []).map((d) => `d${d.id}`), ...(rows.episode ?? []).map((e) => `e${e.id}`)])); setExpandedShots(new Set()) }}>折叠全部</button></div></header>
      <div className="tree" onClick={() => setMenu(null)}>
        {(rows.draft ?? []).map((draft) => (
          <div key={String(draft.id)} className="tree-draft">
            <button className={`tree-row draft${focused.has(`draft:${draft.id}`) ? ' focused' : ''}`} onClick={() => toggle(`d${draft.id}`, 'scene')} onContextMenu={(event) => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, type: 'draft', id: Number(draft.id), initial: {} }) }}><span>{collapsed.has(`d${draft.id}`) ? '▸' : '▾'}</span><b>{text(draft.title)}</b><small>{drafts.get(String(draft.id))?.length ?? 0} 章 · {text(draft.word_count)} 字</small></button>
            {!collapsed.has(`d${draft.id}`) && (drafts.get(String(draft.id)) ?? []).map((episode) => (
              <div key={String(episode.id)} className="tree-episode">
                <button className={`tree-row episode${focused.has(`episode:${episode.id}`) ? ' focused' : ''}`} onClick={() => toggle(`e${episode.id}`, 'scene')} onContextMenu={(event) => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, type: 'episode', id: Number(episode.id), initial: { draft_id: Number(draft.id) } }) }}><span>{collapsed.has(`e${episode.id}`) ? '▸' : '▾'}</span>第 {text(episode.no)} 章 {text(episode.title)}<small>{episodes.get(String(episode.id))?.length ?? 0} 场</small></button>
                {!collapsed.has(`e${episode.id}`) && (episodes.get(String(episode.id)) ?? []).map((scene) => (
                  <div key={String(scene.id)} className="tree-scene">
                    <button className={`tree-row scene${focused.has(`scene:${scene.id}`) ? ' focused' : ''}`} onClick={() => toggle(`s${scene.id}`, 'shots')} onContextMenu={(event) => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, type: 'scene', id: Number(scene.id), initial: { episode_id: Number(scene.episode_id), draft_id: Number(scene.draft_id) } }) }}><span>{expandedShots.has(`s${scene.id}`) ? '▾' : '▸'}</span>{text(scene.slugline) || `第 ${text(scene.ordinal)} 场`}<small>{(shots.get(String(scene.id)) ?? []).length} 镜 · {text(scene.duration_sec)}s</small></button>
                    {expandedShots.has(`s${scene.id}`) && (shots.get(String(scene.id)) ?? []).map((shot) => (
                      <div key={String(shot.id)} className={`tree-row shot${focused.has(`shot:${shot.id}`) ? ' focused' : ''}`}>{text(shot.ordinal)} · {text(shot.shot_size)} · {text(shot.start_ms)}–{text(shot.end_ms)}ms · {text(shot.time_ms)}ms · {text(shot.camera_mov)}/{text(shot.camera_angle)}</div>
                    ))}
                  </div>
                ))}
              </div>
            ))}
          </div>
        ))}
      </div>
      {menu && <div className="list-menu" style={{ left: menu.x, top: menu.y }}><button onClick={() => { const target = menu; setMenu(null); void call('story.openDetail', { path: dbPath, type: target.type, id: target.id }).catch(() => undefined) }}>打开详情</button>
        <button onClick={() => { const target = menu; setMenu(null); window.dispatchEvent(new CustomEvent('story:list-focus', { detail: `${target.type}:${target.id}` })) }}>设为聚焦</button>{(menu.type === 'draft' || menu.type === 'episode' || menu.type === 'scene') && <button onClick={() => { const target = menu; setMenu(null); const child = target.type === 'draft' ? 'episode' : target.type === 'episode' ? 'scene' : 'shot'; const initial = target.type === 'draft' ? { draft_id: target.id } : target.type === 'episode' ? { episode_id: target.id, draft_id: target.initial.draft_id } : { scene_id: target.id }; void call('story.openDetail', { path: dbPath, type: child, draft: true, initial }).catch(() => undefined) }}>新增{menu.type === 'draft' ? '章节' : menu.type === 'episode' ? '场' : '镜头'}</button>}</div>}
      <p className="muted">右键草稿/章节/场可打开详情或新增下级。</p>
      <span className="hidden-count">{episodeRows.size}</span>
    </div>
  )
}

function WorldPage({ rows, dbPath, focused }: { rows: Record<string, Row[]>; dbPath: string; focused: Set<string> }) {
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; row: Row } | null>(null)
  const list = (rows.world ?? []).filter((row) => (!kind || row.kind === kind) && (!query || text(row.name).includes(query)))
  const kinds = [...new Set((rows.world ?? []).map((row) => text(row.kind)).filter(Boolean))]
  return (
    <div className="list-page">
      <header className="page-head"><div><p className="eyebrow">列表</p><h2>世界观 <small>{list.length}</small></h2></div><div className="list-tools"><input placeholder="搜索名称" value={query} onChange={(event) => setQuery(event.target.value)} /><select value={kind} onChange={(event) => setKind(event.target.value)}><option value="">全部类型</option>{kinds.map((item) => <option key={item} value={item}>{item}</option>)}</select></div></header>
      <div className="table-wrap"><table className="story-table"><thead><tr><th>类型</th><th>名称</th><th>陈述</th><th>代价</th><th>限制</th></tr></thead><tbody>
        {list.map((row) => <tr key={String(row.id)} className={focused.has(`world_rule:${row.id}`) ? 'focused' : ''} onDoubleClick={() => void call('story.openDetail', { path: dbPath, type: 'world_rule', id: row.id }).catch(() => undefined)} onContextMenu={(event) => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, row }) }}><td>{text(row.kind)}</td><td><b>{text(row.name)}</b></td><td>{text(row.statement)}</td><td>{text(row.cost)}</td><td>{text(row.limits)}</td></tr>)}
      </tbody></table></div>
      {menu && <div className="list-menu" style={{ left: menu.x, top: menu.y }} onClick={() => setMenu(null)}>
        <button onClick={() => void call('story.openDetail', { path: dbPath, type: 'world_rule', id: menu.row.id }).catch(() => undefined)}>打开详情</button>
        <button onClick={() => void call('story.openGraph', { path: dbPath, focus: { type: 'world_rule', id: menu.row.id } }).catch(() => undefined)}>在图谱中查看</button>
        <button onClick={() => window.dispatchEvent(new CustomEvent('story:list-focus', { detail: `world_rule:${menu.row.id}` }))}>设为聚焦</button>
        <button onClick={() => void navigator.clipboard?.writeText(String(menu.row.name ?? ''))}>复制名称</button>
        <button onClick={() => void navigator.clipboard?.writeText(String(menu.row.id ?? ''))}>复制 ID</button>
      </div>}
    </div>
  )
}

function TasksPage({ dbPath, drafts }: { dbPath: string; drafts: Row[] }) {
  const [kind, setKind] = useState<'arrange' | 'render' | 'video_add_episode' | 'template'>('arrange')
  const [prompt, setPrompt] = useState('')
  const [draftId, setDraftId] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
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
        args = { db_path: dbPath, draftId: Number(draftId), source }
        path = dbPath
      }
      if (kind === 'arrange' && !prompt.trim()) throw new Error('编排需要一句意图')
      await call('story.jobs.start', { kind, path, args }, 30_000)
      setMessage('任务已提交，可以在任务管理中查看进度。')
    } catch (cause) {
      setMessage(`${codeOf(cause)}：${messageOf(cause)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="tasks-page">
      <header className="page-head"><div><p className="eyebrow">列表</p><h2>任务</h2></div><p className="muted">这里只发起任务；任务列表在任务管理窗口。</p></header>
      <div className="task-form">
        <div className="segmented">{(['arrange', 'render', 'video_add_episode', 'template'] as const).map((item) => <button key={item} className={kind === item ? 'active' : ''} onClick={() => setKind(item)}>{item === 'arrange' ? '编排' : item === 'render' ? '渲染' : item === 'video_add_episode' ? '追加一集' : '抽模板'}</button>)}</div>
        {(kind === 'render' || kind === 'video_add_episode') && <label className="field"><span>草稿</span><select value={draftId} onChange={(event) => setDraftId(event.target.value)}><option value="">选择草稿</option>{drafts.map((draft) => <option key={String(draft.id)} value={String(draft.id)}>{text(draft.title)}</option>)}</select></label>}
        {(kind === 'arrange' || kind === 'render') && <label className="field"><span>{kind === 'arrange' ? '编排意图' : '渲染提示'}</span><textarea rows={3} value={prompt} onChange={(event) => setPrompt(event.target.value)} /></label>}
        <div className="task-actions"><button className="primary" onClick={() => void start()} disabled={busy}>{busy ? '提交中…' : '提交任务'}</button><button onClick={() => void sdk.request('plugin:tasks', 'tasks.open', {}, { timeoutMs: 5000 }).catch(() => undefined)}>打开任务管理</button></div>
        {message && <p className="task-message">{message}</p>}
      </div>
    </div>
  )
}
