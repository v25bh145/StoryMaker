import { StoryReply } from './ResultMarkdown'
import { useStoryLocale } from './locale'
import { useEffect, useRef, useState } from 'react'
import { call, messageOf, sdk } from './api'
import { FIELD_LABELS, NODE_BY_TABLE } from './copy'
import { ChangePreview, type Change, type PreviewEdits } from './detail/ChangePreview'
import type { TableMeta } from './detail/Related'
import type { GraphNode } from './graph/model'
import { SummaryInput, type SummaryReference } from './detail/SummaryInput'
import { OutputMode, type AssistantMode, StoryMemory, type MemoryOptions, type MemoryResult } from './StoryMemory'
import { chapterName, type Block } from './writing/model'
import { ProseSuggestions, type Suggestion } from './writing/ProseSuggestions'
import type { DraftAccess } from './writing/Writing'
import { reviewIssueLabel } from './panels'
import type { ReviewRow } from './types'
import { SkillPicker } from './Skills'
import { isStoryJobActive, useStoryJob } from './useStoryJob'
import { TaskProgress } from './TaskProgress'
import { JobOutputs } from './JobOutputs'
import { Continuity, type ContinuityResult } from './Continuity'

type Draft = { episode: number; title: string; blocks: Block[] }
type LegacyChange = Omit<Change, 'key' | 'type'> & { key?: string; type?: string; table: string }
const TASKS = [
  ['video_add_episode', '追加新视频作为新章节', 'Add New Video as New Chapter'],
  ['continuity', '连续性校验', 'Check Continuity'],
] as const

export function GenerateStory({ drafts, dbPath, jobId, onJob, nodes, manuscripts, onLocate }: {
  drafts?: DraftAccess
  dbPath: string; jobId: string; onJob: (id: string) => void; nodes?: GraphNode[]
  manuscripts: Record<string, unknown>[]; onLocate: (type: string, id: number) => void
}) {
  const t = useStoryLocale()
  const [mode, setMode] = useState<AssistantMode>('edit')
  const [target, setTarget] = useState<number>()
  const chapter = drafts?.lib.episodes.find((e) => e.id === (target ?? drafts.workspace.current))
  const draft = drafts && chapter && drafts.workspace.work[chapter.id] ? {
    episode: chapter.id, title: chapterName(drafts.lib, chapter), blocks: drafts.workspace.work[chapter.id].value.blocks,
  } : undefined
  const [prompt, setPrompt] = useState('')
  const [taskId, setTaskId] = useState(0)
  const task = TASKS[taskId - 1]?.[0]
  const [manuscript, setManuscript] = useState('')
  const needsManuscript = task === 'video_add_episode'
  const eligibleManuscripts = task === 'video_add_episode' ? manuscripts.filter((item) => item.form === 'script') : manuscripts
  const manuscriptId = eligibleManuscripts.some((item) => String(item.id) === manuscript) ? manuscript : ''
  const [memory, setMemory] = useState<MemoryOptions>({})
  const [references, setReferences] = useState<SummaryReference[]>([])
  const [skills, setSkills] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [createdEpisode, setCreatedEpisode] = useState<number>()
  const [applied, setApplied] = useState<number>()
  const [schema, setSchema] = useState<{ tables: TableMeta[]; nodeTypes: Record<string, { table: string }> }>()
  const [submittedInput, setSubmittedInput] = useState('')
  const [excluded, setExcluded] = useState<string[]>([])
  const [edits, setEdits] = useState<PreviewEdits>({})
  const previewHead = useRef<HTMLElement>(null)
  const { job, error: pollError, retry } = useStoryJob<{ plan?: { adaptation?: boolean }; draft?: Draft; suggestions?: Suggestion[]; changes: LegacyChange[]; memory?: MemoryResult; issues?: ReviewRow[]; reply?: string } & Partial<ContinuityResult>>(jobId)
  const active = Boolean(jobId) && isStoryJobActive(job)
  const changes = job?.state === 'succeeded' ? job.result?.changes?.map((change, index): Change => ({
    ...change, key: change.key ?? `legacy:${index}`, type: change.type ?? NODE_BY_TABLE[change.table] ?? change.table,
  })) : undefined
  const memoryArgs = { prompt: prompt.trim(), references: references.map(({ type, id }) => ({ type, id })) }
  const input = JSON.stringify({ memoryArgs, memory, skills, mode, episode: draft?.episode })
  const newBook = job?.result?.plan?.adaptation === true
  const proposal = job?.state === 'succeeded' ? job.result?.draft : undefined
  const work = proposal && drafts?.workspace.work[proposal.episode]
  const suggestions = job?.result?.suggestions
  const stale = Boolean(submittedInput && submittedInput !== input)
  const hasPreview = Boolean(changes?.length)
  const selected = changes?.filter(({ key }) => !excluded.includes(key)).map(({ key }) => key) ?? []

  useEffect(() => { setEdits({}); setExcluded([]); setApplied(undefined); setCreatedEpisode(undefined) }, [jobId])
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
      let args: Record<string, unknown> = { ...memoryArgs, memory, mode, draft }
      if (task === 'continuity') args = { prompt: prompt.trim() }
      if (task === 'video_add_episode') {
        const files = await sdk.request<string[]>('main', 'dialog.openFile', {
          title: t('选择要追加的视频', 'Choose the new video'), defaultPath: dbPath,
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
      const result = await call<{ applied: number; episode?: number }>('story.applyGenerated', { path: dbPath, jobId, confirm: true, edits, ...(excluded.length ? { selected } : {}) }, 60_000)
      setApplied(result.applied)
      setCreatedEpisode(result.episode)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }
  return <section className="task-form generate-story" aria-label={t('创作提示与回答', 'Writing Prompts and Replies')}>
    <SummaryInput label={t('创作提示', 'Writing prompt')} value={prompt} nodes={nodes} disabled={busy || active}
      tasks={TASKS.map(([, zh, en], index) => ({ id: index + 1, type: 'task', label: t(zh, en) }))}
      placeholder={t('例如：续写两拍，让主角发现证词。键入 # 选择任务，键入 / 引用故事节点或批注', 'For example, write two more beats where the protagonist discovers the testimony. Type # to choose a task or / to reference a story record or annotation.')}
      onChange={(value, selected) => { setPrompt(value); setTaskId(selected.find((item) => item.type === 'task')?.id ?? 0); setReferences(selected.filter((item) => item.type !== 'task')) }} />
    {prompt.length > 12000 && <p className="error-text" role="alert">{t('创作提示最多 12,000 字符。', 'The prompt can contain up to 12,000 characters.')}</p>}
    {!task && <>
      {!!drafts?.lib.episodes.length && <label className="field">
        <span>{t('正文草稿', 'Chapter draft')}</span>
        <select disabled={busy || active} value={chapter?.id ?? 0} onChange={(event) => setTarget(Number(event.target.value))}>
          <option value={0}>{t('不附带草稿', 'No draft')}</option>
          {drafts.lib.episodes.map((ep) => <option key={ep.id} value={ep.id}>{chapterName(drafts.lib, ep)}</option>)}
        </select>
      </label>}
      <StoryMemory dbPath={dbPath} nodes={nodes} args={{ ...memoryArgs, draft }} value={memory} onChange={setMemory} disabled={busy || active} sent={job?.result?.memory} />
      <OutputMode value={mode} onChange={setMode} disabled={busy || active} />
    </>}
    {needsManuscript && <label className="field"><span>{t('稿件', 'Manuscript')}</span>
      <select value={manuscriptId} disabled={busy || active} onChange={(event) => setManuscript(event.target.value)}>
        <option value="">{t('选择稿件', 'Choose a manuscript')}</option>
        {eligibleManuscripts.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.title ?? '')}</option>)}
      </select>
    </label>}
    <SkillPicker value={skills} onChange={setSkills} disabled={busy || active} />
    <div className="task-actions">
      <button className="primary" disabled={(!task && !prompt.trim() && !skills.length) || Boolean(needsManuscript && !manuscriptId) || prompt.length > 12000 || busy || active} onClick={() => void start()}>{task ? t('提交任务', 'Start Task') : mode === 'reply' ? t('发送问题', 'Send Question') : t('发送', 'Send')}</button>
      {active && <button disabled={job?.cancelRequested} onClick={() => void call('story.tasks.cancel', { id: jobId }).catch((cause) => setError(messageOf(cause)))}>{t('取消生成', 'Cancel Generation')}</button>}
    </div>
    <TaskProgress id={jobId} job={job} />
    {job?.state === 'succeeded' && job.result?.reply && <StoryReply text={job.result.reply} label={t('助手回答', 'Assistant reply')} />}
    <JobOutputs paths={job?.outputs} />
    {job?.state === 'succeeded' && job.kind === 'continuity' && job.result?.issues && job.result.findings &&
      <Continuity result={{ issues: job.result.issues, findings: job.result.findings, warnings: job.result.warnings }}
        onLocate={onLocate} onSuggest={(value) => { setPrompt(value); setTaskId(0); setReferences([]); setMode('edit') }} />}
    {proposal && !!suggestions?.length && <section aria-label="正文修改建议">
      <h3>正文修改建议 · {proposal.title}</h3>
      {drafts && work ? <>
        {drafts.locked.has(proposal.episode) && <p>本章已锁定，请在正文页解锁后采纳。</p>}
        <ProseSuggestions key={jobId} editor={drafts.editor} blocks={work.value.blocks} snapshot={proposal.blocks}
          suggestions={suggestions} locked={drafts.locked.has(proposal.episode) || busy}
          locate={(i) => drafts.locate(proposal.episode, i)}
          patch={(patches, label) => drafts.patch(proposal.episode, patches, label)} />
        <button onClick={() => drafts.locate(proposal.episode, 0)}>查看章节正文</button>
      </> : <p role="status">正在查找对应章节…</p>}
    </section>}
    {job?.kind === 'story_generate' && job.state === 'succeeded' && !job.result?.reply && !suggestions?.length && !changes?.length && <p role="status">{t('没有生成可应用的变更。', 'There are no changes to apply.')}</p>}
    {job?.state === 'failed' && <p role="alert">{job.error?.message || t('生成失败', 'Generation failed')}</p>}
    {pollError && <p role="alert">{pollError} <button onClick={retry}>{t('重试查询', 'Retry')}</button></p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {applied !== undefined ? <>
      <p role="status">已写入 {applied} 项变更</p>
      {createdEpisode && drafts && <button disabled={!drafts.workspace.work[createdEpisode]} onClick={() => drafts.locate(createdEpisode, 0)}>{t('打开新稿第一章', 'Open First Chapter')}</button>}
    </> : changes?.length ? <>
      {newBook && <p>{t('新稿件与第一章将一起写入。原稿和当前草稿保持不变。', 'The new manuscript and its first chapter will be saved together. The original and current draft will remain unchanged.')}</p>}
      <header className="generate-preview-head" ref={previewHead} tabIndex={-1}>
        <h3>核对 {changes.length} 项变更</h3>
        <button className="primary" disabled={busy || !schema || !selected.length || stale} onClick={() => void apply()}>{t('确认并写入', 'Confirm and Save')}</button>
      </header>
      {stale && <p role="status">{t('提示或上下文已修改，请重新生成预览。', 'The prompt or context has changed. Generate a new preview.')}</p>}
      {Boolean(job?.result?.issues?.length) && <div className="continuity-item" role="status">
        <strong>{t('这些变更会引入连续性问题', 'These changes would introduce continuity issues')}</strong>
        {job?.result?.issues?.map((row) => <p key={`${row.issue}:${row.target_id}`}>{reviewIssueLabel(row.issue)} {row.detail}</p>)}
      </div>}
      <ChangePreview key={jobId} changes={changes} edits={edits} onEdits={setEdits} labels={FIELD_LABELS}
        tables={schema?.tables ?? []} nodes={nodes ?? []} nodeTypes={schema?.nodeTypes ?? {}} disabled={busy || !schema} showAll
        selection={newBook ? undefined : { excluded, toggle: (key) => setExcluded((list) => list.includes(key) ? list.filter((item) => item !== key) : [...list, key]) }} />
      <button className="generate-back-top" onClick={() => {
        previewHead.current?.scrollIntoView({ block: 'start' })
        previewHead.current?.focus({ preventScroll: true })
      }}>{t('返回变更顶部 ↑', 'Back to Top ↑')}</button>
    </> : null}
  </section>
}
