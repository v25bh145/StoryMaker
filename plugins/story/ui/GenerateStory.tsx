import { StoryReply } from './ResultMarkdown'
import { useStoryLocale } from './locale'
import { useEffect, useRef, useState } from 'react'
import { call, messageOf, sdk } from './api'
import { FIELD_LABELS, NODE_BY_TABLE } from './copy'
import { ChangePreview, type Change, type PreviewEdits } from './detail/ChangePreview'
import type { TableMeta } from './detail/Related'
import type { GraphNode } from './graph/model'
import { SummaryInput, type SummaryReference } from './detail/SummaryInput'
import { StoryMemory, type MemoryOptions, type MemoryResult } from './StoryMemory'
import { reviewIssueLabel } from './panels'
import type { ReviewRow } from './types'
import { SkillPicker } from './Skills'
import { isStoryJobActive, useStoryJob } from './useStoryJob'
import { TaskProgress } from './TaskProgress'
import { ArrangeFormatPicker, arrangeArgs, type ArrangeFormat } from './ArrangeFormat'
import { pickTaskOutput } from './taskOutput'
import { JobOutputs } from './JobOutputs'
import { Continuity, type ContinuityResult } from './Continuity'

type LegacyChange = Omit<Change, 'key' | 'type'> & { key?: string; type?: string; table: string }
const TASKS = [
  ['arrange', '编排', 'Arrange'],
  ['render', '渲染', 'Write Chapters'],
  ['video_add_episode', '追加一集', 'Import Another Episode'],
  ['template', '抽模板', 'Extract Template'],
  ['continuity', '连续性校验', 'Check Continuity'],
] as const

export function GenerateStory({ dbPath, jobId, onJob, nodes, manuscripts, onLocate }: {
  dbPath: string; jobId: string; onJob: (id: string) => void; nodes?: GraphNode[]
  manuscripts: Record<string, unknown>[]; onLocate: (type: string, id: number) => void
}) {
  const t = useStoryLocale()
  const [mode, setMode] = useState<'auto' | 'reply'>('auto')
  const [prompt, setPrompt] = useState('')
  const [taskId, setTaskId] = useState(0)
  const task = TASKS[taskId - 1]?.[0]
  const [format, setFormat] = useState<ArrangeFormat>('novel')
  const [manuscript, setManuscript] = useState('')
  const [outputs, setOutputs] = useState({ render: '', template: '' })
  const outputKind = task === 'render' || task === 'template' ? task : undefined
  const needsManuscript = task === 'render' || task === 'video_add_episode'
  const eligibleManuscripts = task === 'video_add_episode' ? manuscripts.filter((item) => item.form === 'script') : manuscripts
  const manuscriptId = eligibleManuscripts.some((item) => String(item.id) === manuscript) ? manuscript : ''
  const [memory, setMemory] = useState<MemoryOptions>({})
  const [references, setReferences] = useState<SummaryReference[]>([])
  const [skills, setSkills] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [applied, setApplied] = useState<number>()
  const [schema, setSchema] = useState<{ tables: TableMeta[]; nodeTypes: Record<string, { table: string }> }>()
  const [submittedInput, setSubmittedInput] = useState('')
  const [excluded, setExcluded] = useState<string[]>([])
  const [edits, setEdits] = useState<PreviewEdits>({})
  const previewHead = useRef<HTMLElement>(null)
  const { job, error: pollError, retry } = useStoryJob<{ changes: LegacyChange[]; memory?: MemoryResult; issues?: ReviewRow[]; reply?: string } & Partial<ContinuityResult>>(jobId)
  const active = Boolean(jobId) && isStoryJobActive(job)
  const changes = job?.state === 'succeeded' ? job.result?.changes?.map((change, index): Change => ({
    ...change, key: change.key ?? `legacy:${index}`, type: change.type ?? NODE_BY_TABLE[change.table] ?? change.table,
  })) : undefined
  const memoryArgs = { prompt: prompt.trim(), references: references.map(({ type, id }) => ({ type, id })) }
  const input = JSON.stringify({ memoryArgs, memory, skills, mode })
  const stale = Boolean(submittedInput && submittedInput !== input)
  const hasPreview = Boolean(changes?.length)
  const selected = changes?.filter(({ key }) => !excluded.includes(key)).map(({ key }) => key) ?? []

  useEffect(() => { setEdits({}); setExcluded([]); setApplied(undefined) }, [jobId])
  useEffect(() => {
    if (!hasPreview) return
    let active = true
    void call<NonNullable<typeof schema>>('story.schema', { path: dbPath }).then((result) => {
      if (active) setSchema(result)
    }).catch((cause) => { if (active) setError(messageOf(cause)) })
    return () => { active = false }
  }, [dbPath, hasPreview])
  const start = async () => {
    setBusy(true)
    setError('')
    try {
      let args: Record<string, unknown> = { ...memoryArgs, memory, mode }
      if (task === 'arrange') args = { db_path: dbPath, prompt: prompt.trim(), ...arrangeArgs[format] }
      if (task === 'render') args = { db_path: dbPath, manuscript_ids: [Number(manuscriptId)], out_dir: outputs.render, prompt: prompt.trim() || '把这份稿件渲染成正文' }
      if (task === 'template') args = { action: 'abstract', db_path: dbPath, out_db: outputs.template }
      if (task === 'continuity') args = { prompt: prompt.trim() }
      if (task === 'video_add_episode') {
        const files = await sdk.request<string[]>('main', 'dialog.openFile', {
          title: t('选择要追加的视频', 'Choose the next episode'), defaultPath: dbPath,
          filters: [{ name: t('视频', 'Video'), extensions: ['mp4', 'mov', 'mkv', 'm4v', 'webm'] }],
        }, { timeoutMs: 5 * 60_000 })
        const source = files?.[0]
        if (!source) return
        args = { db_path: dbPath, manuscript_id: Number(manuscriptId), source }
      }
      const { job: started } = await call<{ job: { id: string } }>('story.jobs.start', {
        kind: task ?? 'story_generate', path: dbPath, args, skillPaths: skills,
      }, 30_000)
      setApplied(undefined)
      setSubmittedInput(input)
      onJob(started.id)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  const chooseOutput = async () => {
    if (!outputKind) return
    try {
      const location = await pickTaskOutput(outputKind, dbPath)
      if (location) setOutputs((current) => ({ ...current, [outputKind]: location }))
    } catch (cause) { setError(messageOf(cause)) }
  }

  const apply = async () => {
    if (!changes?.length || !selected.length || busy || !schema || stale) return
    setBusy(true)
    setError('')
    try {
      const choice = await sdk.confirm({
        title: t('确认写入故事库', 'Confirm Story Changes'), message: `将预览中的 ${selected.length} 项变更写入当前故事库？`,
        buttons: [t('取消', 'Cancel'), t('写入故事库', 'Save to Story Library')], cancelId: 0, defaultId: 0,
      })
      if (choice !== 1) return
      const result = await call<{ applied: number }>('story.applyGenerated', { path: dbPath, jobId, confirm: true, edits, ...(excluded.length ? { selected } : {}) }, 60_000)
      setApplied(result.applied)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  return <section className="task-form generate-story" aria-label={t('创作提示与回答', 'Writing Prompts and Replies')}>
    <SummaryInput label={t('创作提示', 'Writing prompt')} value={prompt} nodes={nodes} disabled={busy || active}
      tasks={TASKS.map(([, zh, en], index) => ({ id: index + 1, type: 'task', label: t(zh, en) }))}
      placeholder={t('例如：续写两拍，让主角发现证词。键入 # 选择任务，键入 / 引用故事节点或批注', 'For example, write two more beats where the protagonist discovers the testimony. Type # to choose a task or / to reference a story record or annotation.')}
      onChange={(value, selected) => { setPrompt(value); setTaskId(selected.find((item) => item.type === 'task')?.id ?? 0); setReferences(selected.filter((item) => item.type !== 'task')) }} />
    {prompt.length > 12000 && <p className="error-text" role="alert">{t('创作提示最多 12,000 字符。', 'The prompt can contain up to 12,000 characters.')}</p>}
    {!task && <><StoryMemory dbPath={dbPath} nodes={nodes} args={memoryArgs} value={memory} onChange={setMemory} disabled={busy || active} sent={job?.result?.memory} />
    <label className="field"><span>{t('输出方式', 'Response mode')}</span>
      <select value={mode} disabled={busy || active} onChange={(event) => setMode(event.target.value === 'reply' ? 'reply' : 'auto')}>
        <option value="auto">{t('自动', 'Automatic')}</option>
        <option value="reply">{t('仅回答', 'Reply Only')}</option>
      </select>
    </label></>}
    {task === 'arrange' && <ArrangeFormatPicker value={format} onChange={setFormat} disabled={busy || active} />}
    {needsManuscript && <label className="field"><span>{t('稿件', 'Manuscript')}</span>
      <select value={manuscriptId} disabled={busy || active} onChange={(event) => setManuscript(event.target.value)}>
        <option value="">{t('选择稿件', 'Choose a manuscript')}</option>
        {eligibleManuscripts.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.title ?? '')}</option>)}
      </select>
    </label>}
    {outputKind && <div className="project-file">
      <button disabled={busy || active} onClick={() => void chooseOutput()}>{outputKind === 'render' ? t('选择输出目录…', 'Choose Output Folder…') : t('选择输出文件…', 'Choose Output File…')}</button>
      {outputs[outputKind] && <code>{outputs[outputKind]}</code>}
    </div>}
    <SkillPicker value={skills} onChange={setSkills} disabled={busy || active} />
    <div className="task-actions">
      <button className="primary" disabled={((!task || task === 'arrange') && !prompt.trim() && !skills.length) || Boolean(needsManuscript && !manuscriptId) || Boolean(outputKind && !outputs[outputKind]) || prompt.length > 12000 || busy || active} onClick={() => void start()}>{task ? t('提交任务', 'Start Task') : mode === 'reply' ? t('发送问题', 'Send Question') : t('发送', 'Send')}</button>
      {active && <button disabled={job?.cancelRequested} onClick={() => void call('story.tasks.cancel', { id: jobId }).catch((cause) => setError(messageOf(cause)))}>{t('取消生成', 'Cancel Generation')}</button>}
    </div>
    <TaskProgress id={jobId} job={job} />
    {job?.state === 'succeeded' && job.result?.reply && <StoryReply text={job.result.reply} label={t('助手回答', 'Assistant reply')} />}
    <JobOutputs paths={job?.outputs} />
    {job?.state === 'succeeded' && job.kind === 'continuity' && job.result?.issues && job.result.findings &&
      <Continuity result={{ issues: job.result.issues, findings: job.result.findings, warnings: job.result.warnings }}
        onLocate={onLocate} onSuggest={(value) => { setPrompt(value); setTaskId(0); setReferences([]); setMode('auto') }} />}
    {job?.kind === 'story_generate' && job.state === 'succeeded' && !job.result?.reply && !changes?.length && <p role="status">{t('没有生成可应用的变更。', 'There are no changes to apply.')}</p>}
    {job?.state === 'failed' && <p role="alert">{job.error?.message || t('生成失败', 'Generation failed')}</p>}
    {pollError && <p role="alert">{pollError} <button onClick={retry}>{t('重试查询', 'Retry')}</button></p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {applied !== undefined ? <p role="status">已写入 {applied} 项变更</p> : changes?.length ? <>
      <header className="generate-preview-head" ref={previewHead} tabIndex={-1}>
        <h3>核对 {changes.length} 项变更</h3>
        <button className="primary" disabled={busy || !schema || !selected.length || stale} onClick={() => void apply()}>{t('确认并写入', 'Confirm and Save')}</button>
      </header>
      {stale && <p role="status">{t('提示或上下文已修改，请重新生成预览。', 'The prompt or context has changed. Generate a new preview.')}</p>}
      {Boolean(job?.result?.issues?.length) && <div className="continuity-item" role="status">
        <strong>{t('这些变更会引入连续性问题', 'These changes would introduce continuity issues')}</strong>
        {job?.result?.issues?.map((row) => <p key={`${row.issue}:${row.target_id}`}>{reviewIssueLabel(row.issue)} · {row.detail}</p>)}
      </div>}
      <ChangePreview key={jobId} changes={changes} edits={edits} onEdits={setEdits} labels={FIELD_LABELS}
        tables={schema?.tables ?? []} nodes={nodes ?? []} nodeTypes={schema?.nodeTypes ?? {}} disabled={busy || !schema} showAll
        selection={{ excluded, toggle: (key) => setExcluded((list) => list.includes(key) ? list.filter((item) => item !== key) : [...list, key]) }} />
      <button className="generate-back-top" onClick={() => {
        previewHead.current?.scrollIntoView({ block: 'start' })
        previewHead.current?.focus({ preventScroll: true })
      }}>{t('返回变更顶部 ↑', 'Back to Top ↑')}</button>
    </> : null}
  </section>
}
