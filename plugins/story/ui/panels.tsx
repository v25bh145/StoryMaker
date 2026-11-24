import { useCallback, useEffect, useState } from 'react'
import { call, messageOf } from './api'
import type {
  BeatRow,
  DraftDetail,
  DraftRow,
  EntityDetail,
  EntityRow,
  Page,
  PlotlineRow,
  ReviewRow,
  ReviewSummaryRow,
  SceneRow,
  SelectionKind,
} from './types'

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

  const load = useCallback(
    async (after: number) => {
      setLoading(true)
      setError('')
      try {
        const payload = await call<Page<T> & { ok: boolean }>(topic, { path: projectPath, after, ...query }, 20_000)
        setItems((current) => (after ? [...current, ...payload.items] : payload.items))
        setNext(payload.next ?? null)
      } catch (caught) {
        setError(messageOf(caught))
      } finally {
        setLoading(false)
      }
    },
    [topic, projectPath, JSON.stringify(query)],
  )

  useEffect(() => {
    setItems([])
    void load(0)
  }, [load])

  return { items, next, error, loading, loadMore: () => next !== null && void load(next) }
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
    { key: 'drafts', label: '草稿' },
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
              {row.kind} · {row.beats} 拍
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

/* ------------------------------------------------------------------ 草稿 */

export function Drafts({
  projectPath,
  selection,
  onSelect,
}: {
  projectPath: string
  selection: Selection | null
  onSelect: (selection: Selection) => void
}) {
  const page = usePage<DraftRow>('story.drafts', projectPath, {})
  return (
    <div className="browser">
      {page.error ? <LoadError error={page.error} /> : null}
      <div className="rows">
        {page.items.map((row) => (
          <button
            type="button"
            key={row.id}
            className={selection?.kind === 'draft' && selection.id === row.id ? 'row active' : 'row'}
            onClick={() => onSelect({ kind: 'draft', id: row.id, label: row.title })}
          >
            <span className="row-main">{row.title}</span>
            <span className="row-side">
              {row.episodes} 集 · {row.word_count ?? 0} 字
            </span>
          </button>
        ))}
        {!page.loading && page.items.length === 0 ? <div className="muted">还没有草稿（用「任务」发起一次编排）</div> : null}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ 审阅 */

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
  const [issue, setIssue] = useState('')
  const page = usePage<ReviewRow>('story.review', projectPath, issue ? { issue } : {})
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

  const refreshSummary = useCallback(() => {
    void call<{ items: ReviewSummaryRow[] }>('story.review.summary', { path: projectPath }, 20_000)
      .then((payload) => setSummary(payload.items ?? []))
      .catch(() => setSummary([]))
  }, [projectPath])

  useEffect(() => {
    refreshSummary()
  }, [refreshSummary, page.items.length])

  const rowKey = (row: ReviewRow) => `${row.issue}:${row.target_id}`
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
      refreshSummary()
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setBusy(false)
    }
  }

  const issues = ['open_relation', 'unpaid_foreshadow', 'suspicious_kind']
  return (
    <div className="browser">
      <div className="chips">
        <button type="button" className={issue ? 'chip' : 'chip active'} onClick={() => setIssue('')}>
          全部
        </button>
        {issues.map((value) => (
          <button
            type="button"
            key={value}
            className={issue === value ? 'chip active' : 'chip'}
            onClick={() => setIssue(value)}
          >
            {value}
            {summary
              .filter((row) => row.issue === value)
              .reduce((total, row) => total + row.count, 0)
              ? ` · ${summary.filter((row) => row.issue === value).reduce((total, row) => total + row.count, 0)}`
              : ''}
          </button>
        ))}
        {onRebuild ? (
          <button type="button" className="chip rebuild" onClick={onRebuild} title="重新构建这一本，源文本里没变的段落会命中缓存">
            整次重建…
          </button>
        ) : null}
      </div>
      {error ? <div className="error-text">{error}</div> : null}
      <div className="rows">
        {page.items
          .filter((row) => !removed.includes(rowKey(row)))
          .map((row) => {
            const key = rowKey(row)
            const active = selection?.kind === 'review' && selection.id === row.ref_id && selection.label === row.issue
            return (
              <div key={key} className={active ? 'row review-row active' : 'row review-row'}>
                <button
                  type="button"
                  className="row-main-button"
                  onClick={() => onSelect({ kind: 'review', id: row.ref_id, label: row.issue })}
                >
                  <span className="row-side">{row.severity}</span>
                  <span className="row-main">{row.detail}</span>
                  <span className="row-side">{row.issue}</span>
                </button>
                <div className="row-actions">
                  {editable(row) ? (
                    <button type="button" className="link" onClick={() => void openEditor(row)}>
                      {editing === key ? '收起' : '修改'}
                    </button>
                  ) : onLocate ? (
                    <button type="button" className="link" onClick={() => onLocate(row)}>
                      在库里定位
                    </button>
                  ) : null}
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
                              <option value="private">隐藏</option>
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
        {!page.loading && page.items.filter((row) => !removed.includes(rowKey(row))).length === 0 ? (
          <div className="muted">队列是空的</div>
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
        {KIND_LABEL[entity.kind] ?? entity.kind} · 重要度 {compact(entity.importance)}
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
                {beat.role ? ` · ${beat.role}` : ''}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  )
}

function DraftDetailView({ projectPath, id }: { projectPath: string; id: number }) {
  const [detail, setDetail] = useState<DraftDetail | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    void call<DraftDetail>('story.draft', { path: projectPath, draftId: id }, 20_000)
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
      <h2>{detail.draft.title}</h2>
      <div className="muted">
        {detail.draft.form ?? '—'} · {detail.draft.word_count ?? 0} 字 · {detail.episodes.length} 集
      </div>
      {detail.draft.logline ? <p>{detail.draft.logline}</p> : null}
      {detail.episodes.map((episode) => (
        <Section key={episode.id} title={`第 ${episode.no} 集 · ${episode.title}`}>
          {episode.logline ? <p className="muted">{episode.logline}</p> : null}
          <ul className="plain">
            {episode.scenes.map((scene: SceneRow) => (
              <li key={scene.id}>
                {scene.slugline}
                {scene.beatIds.length ? <span className="muted"> · {scene.beatIds.length} 拍</span> : null}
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
  if (selection.kind === 'draft') return <DraftDetailView projectPath={projectPath} id={selection.id} />
  return (
    <div className="detail">
      <h2>{selection.label}</h2>
      <div className="muted">#{selection.id}</div>
    </div>
  )
}
