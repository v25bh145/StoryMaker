import { useCallback, useEffect, useRef, useState } from 'react'
import { call, messageOf, sdk } from './api'
import { nodeLabel } from './copy'
import type {
  BeatRow,
  ManuscriptDetail,
  ManuscriptRow,
  EntityDetail,
  EntityRow,
  Page,
  PlotlineRow,
  ReviewRow,
  ReviewSummaryRow,
  SceneRow,
  SelectionKind,
} from './types'
import './review.css'

const KINDS = ['character', 'location', 'faction', 'organization', 'item', 'concept', 'creature', 'event', 'other']
const EDITABLE = new Set(['open_relation', 'unpaid_foreshadow', 'suspicious_kind'])

export interface Selection {
  kind: SelectionKind
  id: number
  label: string
}

const KIND_LABEL: Record<string, string> = {
  character: '人物',
  location: '地点',
  faction: '势力',
  item: '物品',
  concept: '概念',
  organization: '组织',
  creature: '生物',
  event: '事件',
  other: '其他',
}

function compact(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  return String(value)
}

function LoadError({ error }: { error: string }) {
  return <div className="error-text">{error}</div>
}

function usePage<T>(topic: string, projectPath: string, query: Record<string, unknown>) {
  const [items, setItems] = useState<T[]>([])
  const [next, setNext] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const generation = useRef(0)
  const load = useCallback(
    async (after: number) => {
      const id = ++generation.current
      setLoading(true)
      setError('')
      try {
        const payload = await call<Page<T> & { ok: boolean }>(topic, { path: projectPath, after, ...query }, 20_000)
        if (id !== generation.current) return
        setItems((current) => (after ? [...current, ...payload.items] : payload.items))
        setNext(payload.next ?? null)
      } catch (caught) {
        if (id === generation.current) setError(messageOf(caught))
      } finally {
        if (id === generation.current) setLoading(false)
      }
    },
    [topic, projectPath, JSON.stringify(query)],
  )

  useEffect(() => {
    setItems([])
    void load(0)
    return () => { generation.current += 1 }
  }, [load])

  return { items, next, error, loading, reload: () => void load(0), loadMore: () => next !== null && void load(next) }
}

/* ------------------------------------------------------------------ 概览 */

export function Overview({ overview }: { overview: Record<string, number | string> | null }) {
  if (!overview) return <div className="muted">加载中…</div>
  const cards: { key: string; label: string }[] = [
    { key: 'entities', label: '实体' },
    { key: 'characters', label: '人物' },
    { key: 'beats', label: '情节点' },
    { key: 'relations', label: '关系' },
    { key: 'foreshadows', label: '伏笔' },
    { key: 'open_foreshadows', label: '未回收伏笔' },
    { key: 'facts', label: '事实' },
    { key: 'episodes', label: '集' },
    { key: 'scenes', label: '场' },
    { key: 'manuscripts', label: '稿件' },
  ]
  return (
    <div className="overview">
      <h2>{compact(overview.title)}</h2>
      <div className="stats">
        {cards.map((card) => (
          <div className="stat" key={card.key}>
            <div className="stat-value">{compact(overview[card.key])}</div>
            <div className="stat-label">{card.label}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ 人物 */

export function Entities({
  projectPath,
  selection,
  onSelect,
}: {
  projectPath: string
  selection: Selection | null
  onSelect: (selection: Selection) => void
}) {
  const [kind, setKind] = useState('')
  const page = usePage<EntityRow>('story.entities', projectPath, kind ? { kind } : {})
  const kinds = ['', 'character', 'location', 'faction', 'organization', 'item', 'concept', 'creature', 'event', 'other']
  return (
    <div className="browser">
      <div className="chips">
        {kinds.map((value) => (
          <button
            type="button"
            key={value || 'all'}
            className={kind === value ? 'chip active' : 'chip'}
            onClick={() => setKind(value)}
          >
            {value ? (KIND_LABEL[value] ?? value) : '全部'}
          </button>
        ))}
      </div>
      {page.error ? <LoadError error={page.error} /> : null}
      <div className="rows">
        {page.items.map((row) => (
          <button
            type="button"
            key={row.id}
            className={selection?.kind === 'entity' && selection.id === row.id ? 'row active' : 'row'}
            onClick={() => onSelect({ kind: 'entity', id: row.id, label: row.name })}
          >
            <span className="row-main">{row.name}</span>
            <span className="row-side">{KIND_LABEL[row.kind] ?? row.kind}</span>
          </button>
        ))}
        {!page.loading && page.items.length === 0 ? <div className="muted">没有条目</div> : null}
      </div>
      {page.next !== null ? (
        <button type="button" onClick={page.loadMore} disabled={page.loading}>
          加载更多
        </button>
      ) : null}
    </div>
  )
}

/* ------------------------------------------------------------------ 情节线 */

export function Plotlines({
  projectPath,
  selection,
  onSelect,
}: {
  projectPath: string
  selection: Selection | null
  onSelect: (selection: Selection) => void
}) {
  const page = usePage<PlotlineRow>('story.plotlines', projectPath, {})
  return (
    <div className="browser">
      {page.error ? <LoadError error={page.error} /> : null}
      <div className="rows">
        {page.items.map((row) => (
          <button
            type="button"
            key={row.id}
            className={selection?.kind === 'plotline' && selection.id === row.id ? 'row active' : 'row'}
            onClick={() => onSelect({ kind: 'plotline', id: row.id, label: row.name })}
          >
            <span className="row-main">{row.name}</span>
            <span className="row-side">
              {row.kind} {row.beats} 拍
            </span>
          </button>
        ))}
        {!page.loading && page.items.length === 0 ? <div className="muted">没有情节线</div> : null}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ 拍 */

export function Beats({
  projectPath,
  selection,
  onSelect,
}: {
  projectPath: string
  selection: Selection | null
  onSelect: (selection: Selection) => void
}) {
  const page = usePage<BeatRow>('story.beats', projectPath, {})
  return (
    <div className="browser">
      {page.error ? <LoadError error={page.error} /> : null}
      <div className="rows">
        {page.items.map((row) => (
          <button
            type="button"
            key={row.ordinal}
            className={selection?.kind === 'beat' && selection.id === row.ordinal ? 'row active' : 'row'}
            onClick={() => onSelect({ kind: 'beat', id: row.ordinal, label: `#${row.ordinal} ${row.title}` })}
          >
            <span className="row-side">#{row.ordinal}</span>
            <span className="row-main">{row.title}</span>
            <span className="row-side">{row.function_tag ?? ''}</span>
          </button>
        ))}
        {!page.loading && page.items.length === 0 ? <div className="muted">没有情节点</div> : null}
      </div>
      {page.next !== null ? (
        <button type="button" onClick={page.loadMore} disabled={page.loading}>
          加载更多
        </button>
      ) : null}
    </div>
  )
}

/* ------------------------------------------------------------------ 稿件 */

export function Manuscripts({
  projectPath,
  selection,
  onSelect,
}: {
  projectPath: string
  selection: Selection | null
  onSelect: (selection: Selection) => void
}) {
  const page = usePage<ManuscriptRow>('story.manuscripts', projectPath, {})
  return (
    <div className="browser">
      {page.error ? <LoadError error={page.error} /> : null}
      <div className="rows">
        {page.items.map((row) => (
          <button
            type="button"
            key={row.id}
            className={selection?.kind === 'manuscript' && selection.id === row.id ? 'row active' : 'row'}
            onClick={() => onSelect({ kind: 'manuscript', id: row.id, label: row.title })}
          >
            <span className="row-main">{row.title}</span>
            <span className="row-side">
              {row.episodes} 集 {row.word_count ?? 0} 字
            </span>
          </button>
        ))}
        {!page.loading && page.items.length === 0 ? <div className="muted">还没有稿件</div> : null}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ 审阅 */

const ISSUE_LABELS: Record<string, string> = {
  open_relation: '关系未标结束', unpaid_foreshadow: '伏笔尚未回收', suspicious_kind: '实体类型待确认',
  missing_field: '缺少信息', placeholder: '占位实体', unmapped: '拍未纳入编排', unplanted: '伏笔未关联拍',
  emphasized_without_plant: '强调过但未埋设', beat_missing_summary: '拍缺摘要',
  beat_without_participants: '拍缺出场记录', payoff_without_plant: '回收过但未埋设',
  scene_without_shots: '场景缺镜头', overlapping_shot: '镜头时间重叠',
  cause_after_effect: '因果时间冲突', missing_reveal_beat: '揭示拍失效',
  duplicate_payoff: '伏笔重复收尾', payoff_before_plant: '伏笔提前收尾',
}
export const reviewIssueLabel = (issue: string) => ISSUE_LABELS[issue] ?? '其他问题'
const SEVERITY_LABELS: Record<string, string> = { error: '优先处理', warn: '待检查', info: '提示' }

export function Review({
  projectPath,
  selection,
  onSelect,
  onLocate,
  onRebuild,
}: {
  projectPath: string
  selection: Selection | null
  onSelect: (selection: Selection) => void
  onLocate?: (row: ReviewRow) => void
  onRebuild?: () => void
}) {
  const [source, setSource] = useState('')
  const [issue, setIssue] = useState('')
  const [severity, setSeverity] = useState('')
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const page = usePage<ReviewRow>('story.review', projectPath, { paged: 1, limit: 100, issue, severity, source, q: search })
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), 180)
    return () => window.clearTimeout(timer)
  }, [query])
  const [summary, setSummary] = useState<ReviewSummaryRow[]>([])
  const [editing, setEditing] = useState('')
  const [beats, setBeats] = useState<BeatRow[]>([])
  const [beatId, setBeatId] = useState('')
  const [publicity, setPublicity] = useState('public')
  const [kind, setKind] = useState('character')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [removed, setRemoved] = useState<string[]>([])

  const summaryRequest = useRef(0)
  const refreshSummary = useCallback(() => {
    const id = ++summaryRequest.current
    void call<{ items: ReviewSummaryRow[] }>('story.review.summary', { path: projectPath, source }, 20_000)
      .then((payload) => { if (summaryRequest.current === id) setSummary(payload.items ?? []) })
      .catch(() => { if (summaryRequest.current === id) setSummary([]) })
  }, [projectPath, source])

  useEffect(() => {
    refreshSummary()
  }, [refreshSummary, page.items.length])

  const rowKey = (row: ReviewRow) => `${row.issue}:${row.source}:${row.target_id}`
  const editable = (row: ReviewRow) => EDITABLE.has(row.issue)

  const openEditor = async (row: ReviewRow) => {
    const key = rowKey(row)
    if (editing === key) {
      setEditing('')
      return
    }
    setEditing(key)
    setError('')
    setBeatId('')
    setPublicity('public')
    setKind(String((row.detail && /kind=([a-z_]+)/.exec(row.detail)?.[1]) || 'character'))
    if ((row.issue === 'open_relation' || row.issue === 'unpaid_foreshadow') && beats.length === 0) {
      try {
        const payload = await call<{ items: BeatRow[] }>('story.beats', { path: projectPath, limit: 500 }, 20_000)
        setBeats(payload.items ?? [])
      } catch (caught) {
        setError(messageOf(caught))
      }
    }
  }

  const save = async (row: ReviewRow) => {
    const patch: Record<string, unknown> = { issue: row.issue, targetId: row.target_id }
    if (row.issue === 'open_relation') {
      patch.endBeatId = Number(beatId)
      patch.publicity = publicity
    } else if (row.issue === 'unpaid_foreshadow') {
      patch.payoffBeatId = Number(beatId)
    } else {
      patch.kind = kind
    }
    setBusy(true)
    setError('')
    try {
      const payload = await call<{ result: { remaining: number } }>(
        'story.review.save',
        { path: projectPath, patch },
        20_000,
      )
      const remaining = Number(payload.result?.remaining ?? 0)
      setNotes((current) => ({
        ...current,
        [rowKey(row)]: remaining > 0 ? `已保存，这条还剩 ${remaining} 条待处理` : '已保存，这条已经不在队列里了',
      }))
      if (remaining === 0) setRemoved((current) => [...current, rowKey(row)])
      setEditing('')
      page.reload()
      refreshSummary()
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setBusy(false)
    }
  }

  const reload = useRef(page.reload)
  reload.current = page.reload
  useEffect(() => sdk.onEvent('story.dbChanged', (payload) => {
    if ((payload as { dbPath?: string })?.dbPath === projectPath) {
      reload.current()
      refreshSummary()
    }
  }), [projectPath, refreshSummary])

  const issues = [...new Set([...summary.map((row) => row.issue), ...EDITABLE, ...(issue ? [issue] : [])])]
  const count = (level: string) => summary.reduce((total, row) => total + (level === '' || row.severity === level ? row.count : 0), 0)
  const refresh = () => { setRemoved([]); setNotes({}); refreshSummary(); page.reload() }

  return (
    <div className="browser review-page">
      <header className="page-head"><div><h2>审阅</h2><p className="muted">按优先级处理故事库中的结构与连续性问题。</p></div><div className="list-tools">
        <button onClick={refresh} disabled={page.loading}>刷新</button>
        {onRebuild && <button type="button" className="chip rebuild" onClick={onRebuild} title="重新构建时，源文本里未改变的段落可命中缓存">整次重建…</button>}
      </div></header>
      <div className="review-levels" aria-label="严重程度">
        {[['', '全部'], ...Object.entries(SEVERITY_LABELS)].map(([value, label]) => <button key={value}
          aria-pressed={severity === value} data-severity={value} onClick={() => { setSeverity(value); setEditing('') }}>
          <span>{label}</span><strong>{count(value!)}</strong>
        </button>)}
      </div>
      <div className="review-tools">
        <label>记录类型 <select value={source} onChange={(event) => { setSource(event.target.value); setIssue(''); setEditing('') }}>
          <option value="">全部记录</option>
          {['entity', 'beat', 'fact', 'foreshadow', 'relation', 'scene', 'shot'].map((type) => <option key={type} value={type}>{nodeLabel(type)}</option>)}
        </select></label>
        <label>问题类型 <select value={issue} onChange={(event) => { setIssue(event.target.value); setEditing('') }}>
          <option value="">全部问题</option>{issues.map((value) => <option key={value} value={value}>{reviewIssueLabel(value)}</option>)}
        </select></label>
        <input type="search" aria-label="搜索审阅问题" placeholder="搜索问题描述" value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>
      {(error || page.error) && <div className="error-text">{error || page.error}</div>}
      <div className="rows">
        {page.items
          .filter((row) => !removed.includes(rowKey(row)))
          .map((row) => {
            const key = rowKey(row)
            const active = selection?.kind === 'review' && selection.id === row.ref_id && selection.label === row.issue
            return (
              <div key={key} data-issue={row.issue} className={active ? 'row review-row active' : 'row review-row'}>
                <button
                  type="button"
                  className="row-main-button"
                  onClick={() => onLocate ? onLocate(row) : onSelect({ kind: 'review', id: row.ref_id, label: row.issue })}
                >
                  <span className="review-severity" data-severity={row.severity}>{SEVERITY_LABELS[row.severity] ?? '提示'}</span>
                  <span className="row-main"><b>{reviewIssueLabel(row.issue)} <small>{nodeLabel(row.source)} #{row.target_id}</small></b><span>{row.issue === 'overlapping_shot' ? row.detail.replace(/ \u00b7 镜头 (\d+)$/, ' 镜头 $1') : row.detail.replace('kind=character 但', '标为人物，但')}</span></span>
                </button>
                <div className="row-actions">
                  {editable(row) && <button type="button" className="link" onClick={() => void openEditor(row)}>{editing === key ? '收起' : '修改'}</button>}
                  {onLocate && <button type="button" className="link" onClick={() => onLocate(row)}>打开详情</button>}
                </div>
                {notes[key] ? <div className="muted small">{notes[key]}</div> : null}
                {editing === key ? (
                  <div className="review-editor">
                    {row.issue === 'suspicious_kind' ? (
                      <label>
                        类型
                        <select value={kind} onChange={(event) => setKind(event.target.value)}>
                          {KINDS.map((value) => (
                            <option key={value} value={value}>
                              {KIND_LABEL[value] ?? value}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : (
                      <>
                        <label>
                          {row.issue === 'unpaid_foreshadow' ? '回收于' : '结束于'}
                          <select value={beatId} onChange={(event) => setBeatId(event.target.value)}>
                            <option value="">选一个情节点…</option>
                            {beats.map((beat) => (
                              <option key={beat.beat_id} value={beat.beat_id}>
                                #{beat.ordinal} {beat.title}
                              </option>
                            ))}
                          </select>
                        </label>
                        {row.issue === 'open_relation' ? (
                          <label>
                            公开度
                            <select value={publicity} onChange={(event) => setPublicity(event.target.value)}>
                              <option value="public">公开</option>
                              <option value="secret">秘密</option>
                              <option value="rumored">传闻</option>
                            </select>
                          </label>
                        ) : null}
                      </>
                    )}
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || (row.issue !== 'suspicious_kind' && !beatId)}
                      onClick={() => void save(row)}
                    >
                      {busy ? '保存中…' : '保存'}
                    </button>
                  </div>
                ) : null}
              </div>
            )
          })}
        {page.loading && <p role="status">正在读取审阅问题…</p>}
        {!page.loading && !page.error && page.items.filter((row) => !removed.includes(rowKey(row))).length === 0 ? (
          <div className="muted">没有匹配的审阅问题</div>
        ) : null}
      </div>
      {page.next !== null ? (
        <button type="button" onClick={page.loadMore} disabled={page.loading}>
          加载更多
        </button>
      ) : null}
    </div>
  )
}

/* ------------------------------------------------------------------ 详情 */

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="section">
      <h3>{title}</h3>
      {children}
    </section>
  )
}

function EntityDetailView({ projectPath, id }: { projectPath: string; id: number }) {
  const [detail, setDetail] = useState<EntityDetail | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    void call<EntityDetail>('story.entity', { path: projectPath, entityId: id }, 20_000)
      .then((payload) => alive && setDetail(payload))
      .catch((caught) => alive && setError(messageOf(caught)))
    return () => {
      alive = false
    }
  }, [projectPath, id])

  if (error) return <LoadError error={error} />
  if (!detail) return <div className="muted">加载中…</div>
  const { entity } = detail
  return (
    <div className="detail">
      <h2>{entity.name}</h2>
      <div className="muted">
        {KIND_LABEL[entity.kind] ?? entity.kind} 重要度 {compact(entity.importance)}
      </div>
      {entity.description ? <p>{entity.description}</p> : null}
      {detail.aliases.length ? (
        <Section title="别名">
          <div className="chips">
            {detail.aliases.map((alias) => (
              <span className="chip" key={alias.id}>
                {alias.alias}
              </span>
            ))}
          </div>
        </Section>
      ) : null}
      {detail.relations.length ? (
        <Section title={`关系 ${detail.relations.length}`}>
          <ul className="plain">
            {detail.relations.map((relation) => (
              <li key={relation.id}>
                {relation.from_name} → {relation.to_name}：{relation.kind}
                {relation.label ? `（${relation.label}）` : ''}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {detail.beats.length ? (
        <Section title={`出场 ${detail.beats.length} 拍`}>
          <ul className="plain">
            {detail.beats.map((beat) => (
              <li key={beat.id}>
                #{beat.ordinal} {beat.title}
                {beat.role ? ` ${beat.role}` : ''}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  )
}

function ManuscriptDetailView({ projectPath, id }: { projectPath: string; id: number }) {
  const [detail, setDetail] = useState<ManuscriptDetail | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    void call<ManuscriptDetail>('story.manuscript', { path: projectPath, manuscriptId: id }, 20_000)
      .then((payload) => alive && setDetail(payload))
      .catch((caught) => alive && setError(messageOf(caught)))
    return () => {
      alive = false
    }
  }, [projectPath, id])

  if (error) return <LoadError error={error} />
  if (!detail) return <div className="muted">加载中…</div>
  return (
    <div className="detail">
      <h2>{detail.manuscript.title}</h2>
      <div className="muted">
        {detail.manuscript.form ?? '—'} {detail.manuscript.word_count ?? 0} 字 {detail.episodes.length} 集
      </div>
      {detail.manuscript.logline ? <p>{detail.manuscript.logline}</p> : null}
      {detail.episodes.map((episode) => (
        <Section key={episode.id} title={`第 ${episode.no} 集 ${episode.title}`}>
          {episode.logline ? <p className="muted">{episode.logline}</p> : null}
          <ul className="plain">
            {episode.scenes.map((scene: SceneRow) => (
              <li key={scene.id}>
                {scene.slugline}
                {scene.beatIds.length ? <span className="muted"> {scene.beatIds.length} 拍</span> : null}
              </li>
            ))}
          </ul>
        </Section>
      ))}
    </div>
  )
}

export function DetailPane({
  selection,
  projectPath,
}: {
  selection: Selection | null
  projectPath: string | null
}) {
  if (!selection) return <div className="muted detail-empty">选一行看详情</div>
  if (!projectPath) return <div className="muted">先选一本故事库</div>
  if (selection.kind === 'entity') return <EntityDetailView projectPath={projectPath} id={selection.id} />
  if (selection.kind === 'manuscript') return <ManuscriptDetailView projectPath={projectPath} id={selection.id} />
  return (
    <div className="detail">
      <h2>{selection.label}</h2>
      <div className="muted">#{selection.id}</div>
    </div>
  )
}
