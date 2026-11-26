import { useState } from 'react'
import { call, messageOf, sdk } from '../api'
import { nodeLabel } from '../copy'
import { isStoryJobActive, jobSteps, useStoryJob } from '../useStoryJob'
import { RELATION_LABELS, type Fields, type TableMeta, type Column } from './Related'
import type { GraphNode } from '../graph/model'
import type { SummaryReference } from './SummaryInput'

interface Change { key: string; type: string; action: 'insert' | 'update' | 'delete'; before: Fields; after: Fields; reason: string; editable?: string[]; raw?: Fields; ref?: string }
interface SummaryResult { changes: Change[] }
const actions = { insert: '新增', update: '修改', delete: '删除' }

export function BeatSummary({ dbPath, id, summary, fields, labels, nodes, references: selectedReferences, tables, nodeTypes, position, track, sceneLink, hasContext, disabled, draftRelations, onApplied }: {
  dbPath: string
  id?: number | null
  summary: string
  fields: Fields
  labels: Record<string, string>
  nodes: GraphNode[]
  references: SummaryReference[]
  tables: TableMeta[]
  nodeTypes: Record<string, { table: string }>
  position?: { beforeId?: number; afterId?: number }
  track?: { episodeId: number; start: number; end: number }
  sceneLink?: number
  hasContext: boolean
  disabled: boolean
  draftRelations: boolean
  onApplied: (id: number) => void
}) {
  const [request, setRequest] = useState<{ id: string; input: string }>()
  const [busy, setBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState('')
  const [edits, setEdits] = useState<Record<string, Fields>>({})
  const { job, error: pollError, retry } = useStoryJob<SummaryResult>(request?.id ?? '')
  const running = Boolean(request && isStoryJobActive(job))
  const input = JSON.stringify({ summary, fields, id, position, track, sceneLink, selectedReferences })
  const stale = Boolean(request && input !== request.input)
  const changes = job?.state === 'succeeded' ? job.result?.changes ?? [] : []

  const start = async () => {
    setBusy(true)
    setError('')
    setRequest(undefined)
    setEdits({})
    try {
      const result = await call<{ job: { id: string } }>('story.jobs.start', {
        path: dbPath, kind: 'beat_summary',
        args: { beat_id: id ?? null, summary, fields, position, track, sceneLink,
          references: selectedReferences.map(({ type, id }) => ({ type, id })) },
      })
      setRequest({ id: result.job.id, input })
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  const cancel = async () => {
    if (!request) return
    setCancelling(true)
    try {
      await call('story.tasks.cancel', { id: request.id })
      retry()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setCancelling(false) }
  }
  const apply = async () => {
    if (stale || !request || !changes.length) return
    setBusy(true)
    setError('')
    try {
      const choice = await sdk.confirm({
        title: '应用摘要变更',
        message: `将这 ${changes.length} 项变更一起写入故事库？`,
        detail: '请核对下面的新增、修改和删除记录。',
        buttons: ['取消', '确认写入'], cancelId: 0, defaultId: 0,
      })
      if (choice !== 1) return
      const result = await call<{ id: number }>('story.applyBeatSummary', { path: dbPath, jobId: request.id, edits }, 60_000)
      setRequest(undefined)
      onApplied(result.id)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  const choose = (change: Change, key: string, value: unknown) => {
    setEdits((current) => ({ ...current, [change.key]: { ...current[change.key], [key]: value } }))
  }
  const references = (column: Column | undefined, field: string, owner: Change) => {
    const table = field === 'reader_reveal_beat_id' ? nodeTypes.beat?.table : column?.foreignKey?.table
    const type = Object.keys(nodeTypes).find((key) => nodeTypes[key]?.table === table)
    if (!type) return null
    return [
      ...(field === 'reader_reveal_beat_id' ? [{ value: -1, label: '尚未揭示' }] : []),
      ...nodes.filter((node) => node.type === type).map((node) => ({ value: Number(node.id.split(':')[1]), label: node.label })),
      ...changes.filter((change) => change.ref && change.type === type
        && (!owner.key.startsWith('node:') || changes.indexOf(change) < changes.indexOf(owner))).map((change) => ({
        value: change.ref!, label: change.ref === '@beat' ? '本拍' : String(edits[change.key]?.name ?? edits[change.key]?.title
          ?? change.after.name ?? change.after.title ?? change.after.statement ?? `新增${nodeLabel(change.type)}`),
      })),
    ]
  }
  return <section className="detail-card beat-summary">
    <header><div><h2>从摘要整理拍</h2><p className="muted">根据摘要或已填信息补齐拍字段，并预览节点和关联的变更。</p></div>
      <button disabled={disabled || busy || running || (!summary.trim() && !hasContext)} onClick={() => void start()}>{busy && !changes.length ? '提交中…' : job?.state === 'failed' ? '重新分析' : '分析摘要'}</button></header>
    {draftRelations && <p className="muted">保存手动编辑的关联后即可重新分析。</p>}
    {running && <div className="summary-progress">
      <div role="status"><strong>{cancelling || job?.cancelRequested ? '正在取消分析' : pollError ? '暂时无法读取进度' : job?.phase || '等待执行'}</strong>
        <span>完成后可预览拍、节点和关联的变更。</span></div>
      <button disabled={cancelling || job?.cancelRequested} onClick={() => void cancel()}>取消分析</button>
      <progress {...jobSteps(job)} aria-label="摘要分析进度" />
    </div>}
    {job?.state === 'failed' && <div role="alert" className="summary-failed"><strong>分析失败</strong><p>{job.error?.message || '请重新分析。'}</p></div>}
    {job?.state === 'cancelled' && <p role="status">已取消分析</p>}
    {job?.state === 'succeeded' && !changes.length && <p role="status">没有生成可应用的变更。</p>}
    {changes.length > 0 && <>
      <header className="summary-actions"><strong>待确认变更 · {changes.length} 项</strong>
        <button className="primary" disabled={busy || disabled || stale} onClick={() => void apply()}>应用变更…</button></header>
      {stale && <p role="status">摘要或字段已修改，请重新分析。</p>}
      {changes.map((change, index) => <details className="summary-change" key={index} open={index === 0}>
        <summary><b>{actions[change.action]}{RELATION_LABELS[change.type] ?? nodeLabel(change.type)}</b><span>{change.reason}</span></summary>
        {Object.keys({ ...change.before, ...change.after }).filter((key) => !['id', 'created_at', 'updated_at'].includes(key)).map((key) => {
          const column = tables.find((table) => table.name === (nodeTypes[change.type]?.table ?? change.type))?.columns.find((item) => item.name === key)
          const options = references(column, key, change)
          const label = labels[key] ?? '补充信息'
          const read = (value: unknown) => value == null ? '空' : options
            ? options.find((option) => option.value === value)?.label ?? '节点已不存在'
            : String(value)
          const value = Object.hasOwn(edits[change.key] ?? {}, key) ? edits[change.key]?.[key] : (change.raw?.[key] ?? change.after[key])
          const editable = change.editable?.includes(key)
          const numeric = /INT|REAL|NUM/i.test(column?.type ?? '')
          return <div className="summary-diff" key={key}>
            <strong>{label}</strong>
            {key in change.before && <span className="before">{read(change.before[key])}</span>}
            {key in change.after && <span className="after">
              {!editable ? read(value) : options ? <select aria-label={`修改${label}`} value={String(value ?? '')} disabled={busy}
                onChange={(event) => choose(change, key, options.find((option) => String(option.value) === event.target.value)?.value ?? null)}>
                <option value="">（空）</option>
                {options.map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}
              </select> : column?.enum ? <select aria-label={`修改${label}`} value={String(value ?? '')} disabled={busy}
                onChange={(event) => choose(change, key, column.enum?.find((option) => String(option) === event.target.value) ?? null)}>
                <option value="">（空）</option>
                {column.enum.map((option) => <option value={option} key={option}>{option}</option>)}
              </select> : numeric ? <input aria-label={`修改${label}`} type="number" value={String(value ?? '')} disabled={busy}
                onChange={(event) => choose(change, key, event.target.value === '' ? null : event.target.valueAsNumber)} />
                : <textarea aria-label={`修改${label}`} rows={key === 'summary' ? 4 : 1} value={String(value ?? '')} disabled={busy}
                  onChange={(event) => choose(change, key, event.target.value)} />}
            </span>}
          </div>
        })}
      </details>)}
    </>}
    {(error || pollError) && <p className="error-text">{error || pollError}{pollError && <button onClick={retry}>重试查询</button>}</p>}
  </section>
}
