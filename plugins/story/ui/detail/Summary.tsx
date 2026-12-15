import { useStoryLocale } from '../locale'
import { useState } from 'react'
import { call, messageOf, sdk } from '../api'
import { ChangePreview, type Change } from './ChangePreview'
import { StoryReply } from '../ResultMarkdown'
import { StoryMemory, type MemoryOptions, type MemoryResult } from '../StoryMemory'
import { SkillPicker } from '../Skills'
import { isStoryJobActive, useStoryJob } from '../useStoryJob'
import { TaskProgress } from '../TaskProgress'
import type { Fields, TableMeta } from './Related'
import type { GraphNode } from '../graph/model'
import type { SummaryReference } from './SummaryInput'

interface SummaryResult { changes: Change[]; memory?: MemoryResult; reply?: string }

export function BeatSummary({ dbPath, id, summary, fields, beforeFields, labels, nodes, references: selectedReferences, tables, nodeTypes, position, atEnd, track, sceneLink, hasContext, disabled, draftRelations, onApplied }: {
  dbPath: string
  id?: number | null
  summary: string
  fields: Fields
  beforeFields?: Fields
  labels: Record<string, string>
  nodes: GraphNode[]
  references: SummaryReference[]
  tables: TableMeta[]
  nodeTypes: Record<string, { table: string }>
  position?: { beforeId?: number; afterId?: number }
  atEnd: boolean
  track?: { episodeId: number; start: number; end: number }
  sceneLink?: number
  hasContext: boolean
  disabled: boolean
  draftRelations: boolean
  onApplied: (id: number) => void
}) {
  const t = useStoryLocale()
  const [request, setRequest] = useState<{ id: string; input: string }>()
  const [busy, setBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState('')
  const [edits, setEdits] = useState<Record<string, Fields>>({})
  const [memoryOptions, setMemory] = useState<MemoryOptions>({})
  const memory: MemoryOptions = { ...memoryOptions, positionMode: atEnd ? 'end' : 'auto' }
  const [skills, setSkills] = useState<string[]>([])
  const { job, error: pollError, retry } = useStoryJob<SummaryResult>(request?.id ?? '')
  const running = Boolean(request && isStoryJobActive(job))
  const args = { beat_id: id ?? null, summary, fields, beforeFields, position, track, sceneLink,
    references: selectedReferences.map(({ type, id }) => ({ type, id })),
  }
  const input = JSON.stringify({ args, memory, skills })
  const stale = Boolean(request && input !== request.input)
  const changes = job?.state === 'succeeded' ? job.result?.changes ?? [] : []

  const start = async () => {
    setBusy(true)
    setError('')
    setRequest(undefined)
    setEdits({})
    try {
      const result = await call<{ job: { id: string } }>('story.jobs.start', {
        path: dbPath, kind: 'beat_summary', skillPaths: skills,
        args: { ...args, memory },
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
  return <section className="detail-card beat-summary">
    <header><div><h2>{t('从摘要整理拍', 'Build a Beat from a Summary')}</h2><p className="muted">{t('根据摘要或已填信息补齐拍字段，并预览节点和关联的变更。', 'Fill in details from the summary and preview changes to related records.')}</p></div>
      <button disabled={disabled || busy || running || (!summary.trim() && !hasContext)} onClick={() => void start()}>{busy && !changes.length ? t('提交中…', 'Submitting…') : job?.state === 'failed' ? t('重新分析', 'Analyze Again') : t('分析摘要', 'Analyze Summary')}</button></header>
    {draftRelations && <p className="muted">{t('保存手动编辑的关联后即可重新分析。', 'Save manually edited links before analyzing again.')}</p>}
    <StoryMemory dbPath={dbPath} nodes={nodes} args={args} value={memory} onChange={setMemory} disabled={disabled || busy || running}
      hidePosition sent={job?.result?.memory} />
    <SkillPicker value={skills} onChange={setSkills} disabled={disabled || busy || running} />
    <TaskProgress id={request?.id ?? ''} job={job} cancelling={cancelling} label={t('摘要分析进度', 'Summary analysis progress')} />
    {running && <div className="summary-progress">
      <span>{t('完成后可预览拍、节点和关联的变更。', 'You can preview the proposed changes when analysis is complete.')}</span>
      <button disabled={cancelling || job?.cancelRequested} onClick={() => void cancel()}>{t('取消分析', 'Cancel Analysis')}</button>
    </div>}
    {job?.state === 'failed' && <div role="alert" className="summary-failed"><strong>{t('分析失败', 'Analysis failed')}</strong><p>{job.error?.message || t('请重新分析。', 'Run the analysis again.')}</p></div>}
    {job?.state === 'succeeded' && !changes.length && <p role="status">{t('没有生成可应用的变更。', 'There are no changes to apply.')}</p>}
    {job?.state === 'succeeded' && job.result?.reply && <StoryReply text={job.result.reply} label={t('助手回答', 'Assistant reply')} />}
    {changes.length > 0 && <>
      <header className="summary-actions"><strong>待确认变更 · {changes.length} 项</strong>
        <button className="primary" disabled={busy || disabled || stale} onClick={() => void apply()}>{t('应用变更…', 'Apply Changes…')}</button></header>
      {stale && <p role="status">{t('分析输入已修改，请重新分析。', 'The inputs changed. Run the analysis again.')}</p>}
      <ChangePreview changes={changes} edits={edits} onEdits={setEdits} labels={labels} tables={tables}
        nodes={nodes} nodeTypes={nodeTypes} disabled={busy} />
    </>}
    {(error || pollError) && <p className="error-text">{error || pollError}{pollError && <button onClick={retry}>{t('重试查询', 'Retry')}</button>}</p>}
  </section>
}
