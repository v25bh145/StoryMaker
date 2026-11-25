import { useState } from 'react'
import { call, messageOf, sdk } from '../api'
import { nodeLabel } from '../copy'
import { SkillPicker } from '../Skills'
import { useStoryJob } from '../useStoryJob'
import { RELATION_LABELS, type Fields } from './Related'

interface Change { type: string; action: 'insert' | 'update' | 'delete'; before: Fields; after: Fields; reason: string }
interface SummaryResult { changes: Change[] }
const actions = { insert: '新增', update: '修改', delete: '删除' }

export function BeatSummary({ dbPath, id, summary, fields, labels, disabled, draftRelations, onApplied }: {
  dbPath: string
  id?: number | null
  summary: string
  fields: Fields
  labels: Record<string, string>
  disabled: boolean
  draftRelations: boolean
  onApplied: (id: number) => void
}) {
  const [skills, setSkills] = useState<string[]>([])
  const [request, setRequest] = useState<{ id: string; input: string }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { job, error: pollError, retry } = useStoryJob<SummaryResult>(request?.id ?? '')
  const running = Boolean(request && (!job || ['queued', 'running'].includes(job.state)))
  const input = JSON.stringify({ summary, fields, skills, id })
  const stale = Boolean(request && input !== request.input)
  const changes = job?.state === 'succeeded' ? job.result?.changes ?? [] : []

  const start = async () => {
    setBusy(true)
    setError('')
    setRequest(undefined)
    try {
      const result = await call<{ job: { id: string } }>('story.jobs.start', {
        path: dbPath, kind: 'beat_summary', skillPaths: skills,
        args: { beat_id: id ?? null, summary, fields },
      })
      setRequest({ id: result.job.id, input })
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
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
      const result = await call<{ id: number }>('story.applyBeatSummary', { path: dbPath, jobId: request.id }, 60_000)
      setRequest(undefined)
      onApplied(result.id)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  return <section className="detail-card beat-summary">
    <header><div><h2>从摘要整理拍</h2><p className="muted">填写或改写基本信息中的摘要，分析拍字段、节点和关联的变化。</p></div>
      <button disabled={disabled || busy || running || !summary.trim()} onClick={() => void start()}>分析摘要</button></header>
    {draftRelations && <p className="muted">保存手动编辑的关联后即可重新分析。</p>}
    <SkillPicker value={skills} onChange={setSkills} disabled={busy || running} />
    {running && <p role="status">{job?.phase || '正在分析摘要…'} <button onClick={() => void call('story.tasks.cancel', { id: request?.id }).catch((cause) => setError(messageOf(cause)))}>取消分析</button></p>}
    {job?.state === 'failed' && <p className="error-text">{job.error?.message || '分析失败，请重试。'}</p>}
    {job?.state === 'cancelled' && <p role="status">已取消分析</p>}
    {job?.state === 'succeeded' && !changes.length && <p role="status">没有生成可应用的变更。</p>}
    {changes.length > 0 && <>
      <header className="summary-actions"><strong>待确认变更 · {changes.length} 项</strong>
        <button className="primary" disabled={busy || disabled || stale} onClick={() => void apply()}>应用变更…</button></header>
      {stale && <p role="status">摘要、字段或技能已修改，请重新分析。</p>}
      {changes.map((change, index) => <details className="summary-change" key={index} open={index === 0}>
        <summary><b>{actions[change.action]}{RELATION_LABELS[change.type] ?? nodeLabel(change.type)}</b><span>{change.reason}</span></summary>
        {Object.keys({ ...change.before, ...change.after }).filter((key) => key !== 'id' && key !== 'created_at' && key !== 'updated_at').map((key) => <div className="summary-diff" key={key}>
          <strong>{labels[key] ?? '补充信息'}</strong>
          {key in change.before && <span className="before">{String(change.before[key] ?? '空')}</span>}
          {key in change.after && <span className="after">{String(change.after[key] ?? '空')}</span>}
        </div>)}
      </details>)}
    </>}
    {(error || pollError) && <p className="error-text">{error || pollError}{pollError && <button onClick={retry}>重试查询</button>}</p>}
  </section>
}
