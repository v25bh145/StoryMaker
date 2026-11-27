import { useState } from 'react'
import { call, messageOf } from './api'
import { reviewIssueLabel } from './panels'
import { SkillPicker } from './Skills'
import { isStoryJobActive, jobSteps, useStoryJob } from './useStoryJob'
import type { ReviewRow } from './types'

interface Finding {
  kind: 'early_knowledge' | 'timeline_conflict' | 'foreshadow_conflict'
  beatId: number
  evidenceBeatIds: number[]
  detail: string
  suggestion: string
}

const LABELS = { early_knowledge: '角色提前知情', timeline_conflict: '时间线冲突', foreshadow_conflict: '伏笔冲突' }

export function Continuity({ dbPath, onLocate, onSuggest }: {
  dbPath: string
  onLocate: (type: string, id: number) => void
  onSuggest: (prompt: string) => void
}) {
  const [skills, setSkills] = useState<string[]>([])
  const [jobId, setJobId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { job, error: pollError, retry } = useStoryJob<{ issues: ReviewRow[]; findings: Finding[]; warnings?: string[] }>(jobId)
  const running = Boolean(jobId && isStoryJobActive(job))
  const start = async () => {
    setBusy(true); setJobId(''); setError('')
    try {
      const { job: started } = await call<{ job: { id: string } }>('story.jobs.start', { path: dbPath, kind: 'continuity', skillPaths: skills })
      setJobId(started.id)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }

  return <div className="task-form">
    <SkillPicker value={skills} onChange={setSkills} disabled={busy || running} />
    <div className="task-actions">
      <button className="primary" disabled={busy || running} onClick={() => void start()}>运行连续性校验</button>
      {running && <button disabled={job?.cancelRequested}
        onClick={() => void call('story.tasks.cancel', { id: jobId }).catch((cause) => setError(messageOf(cause)))}>取消校验</button>}
    </div>
    {running && <p className="task-current" role="status">{job?.phase || '等待执行'}<progress {...jobSteps(job)} aria-label="校验进度" /></p>}
    {job?.state === 'cancelled' && <p role="status">校验已取消</p>}
    {job?.state === 'failed' && <p role="alert">{job.error?.message || '校验失败'}</p>}
    {pollError && <p role="alert">{pollError} <button onClick={retry}>重试查询</button></p>}
    {error && <p role="alert">{error}</p>}
    {job?.state === 'succeeded' && job.result && <>
      <p role="status">发现 {job.result.issues.length} 条规则问题、{job.result.findings.length} 条 AI 建议</p>
      {job.result.warnings?.map((warning) => <p role="alert" key={warning}>{warning}</p>)}
      {job.result.issues.map((row) => <article className="continuity-item" key={`${row.source}:${row.target_id}:${row.issue}`}>
        <strong>{reviewIssueLabel(row.issue)}</strong><p>{row.detail}</p>
        <button onClick={() => onLocate(row.source, row.target_id)}>打开冲突记录</button>
      </article>)}
      {job.result.findings.map((row, index) => <article className="continuity-item" key={index}>
        <strong>{LABELS[row.kind]}</strong><p>{row.detail}</p><p>{row.suggestion}</p>
        <div className="task-actions">
          <button onClick={() => onLocate('beat', row.beatId)}>打开冲突拍</button>
          {row.evidenceBeatIds.filter((id) => id !== row.beatId).map((id) =>
            <button key={id} onClick={() => onLocate('beat', id)}>打开证据拍 #{id}</button>)}
          <button onClick={() => onSuggest(`请审阅并修复拍 ID ${row.beatId} 的连续性问题。\n${row.detail}\n建议：${row.suggestion}`)}>采用建议生成变更</button>
        </div>
      </article>)}
    </>}
  </div>
}
