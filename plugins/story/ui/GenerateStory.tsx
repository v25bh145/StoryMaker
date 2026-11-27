import { useState } from 'react'
import { call, messageOf, sdk } from './api'
import { FIELD_LABELS, NODE_BY_TABLE, nodeLabel } from './copy'
import { RELATION_LABELS } from './detail/Related'
import { SkillPicker } from './Skills'
import { isStoryJobActive, jobSteps, useStoryJob } from './useStoryJob'

interface Change {
  table: string
  action: 'insert' | 'update'
  before: Record<string, unknown>
  after: Record<string, unknown>
  reason: string
}

export function GenerateStory({ dbPath, jobId, onJob }: { dbPath: string; jobId: string; onJob: (id: string) => void }) {
  const [prompt, setPrompt] = useState('')
  const [skills, setSkills] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [applied, setApplied] = useState<number>()
  const { job, error: pollError, retry } = useStoryJob<{ changes: Change[] }>(jobId)
  const active = Boolean(jobId) && isStoryJobActive(job)
  const changes = job?.state === 'succeeded' ? job.result?.changes : undefined
  const start = async () => {
    setBusy(true)
    setError('')
    try {
      const { job: started } = await call<{ job: { id: string } }>('story.jobs.start', {
        kind: 'story_generate', path: dbPath, args: { prompt: prompt.trim() }, skillPaths: skills,
      }, 30_000)
      setApplied(undefined)
      onJob(started.id)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  const apply = async () => {
    if (!changes?.length || busy) return
    setBusy(true)
    setError('')
    try {
      const choice = await sdk.confirm({
        title: '确认写入故事库', message: `将预览中的 ${changes.length} 项变更写入当前故事库？`,
        buttons: ['取消', '写入故事库'], cancelId: 0, defaultId: 0,
      })
      if (choice !== 1) return
      const result = await call<{ applied: number }>('story.applyGenerated', { path: dbPath, jobId, confirm: true }, 60_000)
      setApplied(result.applied)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  return <section className="task-form generate-story" aria-label="提示词生成">
    <label className="field"><span>创作提示</span>
      <textarea rows={4} maxLength={12000} disabled={busy || active} value={prompt} onChange={(event) => setPrompt(event.target.value)}
        placeholder="例如：续写两拍，新增一位证人，并让主角在第二拍得知证词。" />
    </label>
    <SkillPicker value={skills} onChange={setSkills} disabled={busy || active} />
    <div className="task-actions">
      <button className="primary" disabled={!prompt.trim() || busy || active} onClick={() => void start()}>生成变更预览</button>
      {active && <button disabled={job?.cancelRequested} onClick={() => void call('story.tasks.cancel', { id: jobId }).catch((cause) => setError(messageOf(cause)))}>取消生成</button>}
    </div>
    {active && <p className="task-current" role="status">{job?.phase || '等待执行'} <progress {...jobSteps(job)} aria-label="生成进度" /></p>}
    {job?.state === 'cancelled' && <p role="status">生成已取消</p>}
    {job?.state === 'failed' && <p role="alert">{job.error?.message || '生成失败'}</p>}
    {pollError && <p role="alert">{pollError} <button onClick={retry}>重试查询</button></p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {applied !== undefined ? <p role="status">已写入 {applied} 项变更</p> : changes?.length ? <>
      <h3>核对 {changes.length} 项变更</h3>
      <ol className="generated-changes">
        {changes.map((change, index) => <li key={index}>
          <strong>{change.action === 'insert' ? '新增' : '更新'} · {NODE_BY_TABLE[change.table] ? nodeLabel(NODE_BY_TABLE[change.table]) : RELATION_LABELS[change.table] || change.table}</strong>
          <p>{change.reason}</p>
          <dl>{Object.entries(change.after).map(([field, value]) => <div key={field}>
            <dt>{FIELD_LABELS[field] ?? field}</dt>
            <dd>{field in change.before && change.before[field] !== value && <><del>{String(change.before[field] ?? '空')}</del> → </>}{String(value ?? '空')}</dd>
          </div>)}</dl>
        </li>)}
      </ol>
      <button className="primary" disabled={busy} onClick={() => void apply()}>确认并写入</button>
    </> : null}
  </section>
}
