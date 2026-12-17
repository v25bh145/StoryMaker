import { useEffect, useState } from 'react'
import { call, messageOf, sdk } from './api'
import { JobOutputs } from './JobOutputs'
import { OpeningPreview, type Opening, type OpeningDraft, type OpeningSchema } from './OpeningPreview'
import { SkillPicker } from './Skills'
import { isStoryJobActive, useStoryJob, type StoryJob } from './useStoryJob'
import { useStoryLocale } from './locale'
import { TaskProgress } from './TaskProgress'

type Mode = 'blank' | 'seed' | 'text' | 'video' | 'template' | 'extract'
const MAX_OPENINGS = 16
type SeedEdit = { index: number; opening: OpeningDraft }
type SeedSession = { output: string; jobId: string; created: string; edit?: SeedEdit }
const basename = (path: string) => path.split(/[\\/]/).pop() || path
const stem = (path: string) => basename(path).replace(/\.[^.]+$/, '')

export function NewProject() {
  const t = useStoryLocale()
  const modes: Array<{ id: Mode; label: string; extensions?: string[] }> = [
    { id: 'blank', label: t('空白故事库', 'Blank Library') },
    { id: 'seed', label: t('从一句话创建', 'Start from a Premise') },
    { id: 'text', label: t('导入文本', 'Import Text'), extensions: ['txt', 'md', 'epub'] },
    { id: 'video', label: t('导入视频', 'Import Video'), extensions: ['mp4', 'mov', 'mkv', 'm4v', 'webm'] },
    { id: 'template', label: t('从模板创建', 'Create from Template'), extensions: ['db'] },
    { id: 'extract', label: t('抽模板', 'Extract Template'), extensions: ['db'] },
  ]
  const kinds = [['novel', t('长篇小说', 'Novel')], ['short_story', t('短篇小说', 'Short story')], ['script', t('剧本', 'Script')], ['treatment', t('故事梗概', 'Treatment')], ['outline', t('大纲', 'Outline')], ['synopsis', t('简介', 'Synopsis')]]

  const [mode, setMode] = useState<Mode>('blank')
  const [source, setSource] = useState('')
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState('novel')
  const [prompt, setPrompt] = useState('')
  const [openingCount, setOpeningCount] = useState(3)
  const [skills, setSkills] = useState<string[]>([])
  const [output, setOutput] = useState('')
  const [jobId, setJobId] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [restored, setRestored] = useState(false)
  const [requestId, setRequestId] = useState('')
  const [created, setCreated] = useState('')
  const [seedEdit, setSeedEdit] = useState<SeedEdit>()
  const [seedSession, setSeedSession] = useState<SeedSession>()
  useEffect(() => {
    void sdk.whenReady.then(({ state }) => {
      const saved = state as { mode?: Mode; source?: string; title?: string; kind?: string; prompt?: string; openingCount?: number; skills?: string[]; output?: string; jobId?: string; requestId?: string; created?: string; seedEdit?: SeedEdit; seedSession?: SeedSession } | null
      if (saved) {
        setMode(saved.mode ?? 'blank')
        setSource(saved.source ?? '')
        setTitle(saved.title ?? '')
        setKind(saved.kind ?? 'novel')
        setPrompt(saved.prompt ?? '')
        if (saved.openingCount && Number.isInteger(saved.openingCount) && saved.openingCount >= 1 && saved.openingCount <= MAX_OPENINGS) setOpeningCount(saved.openingCount)
        setSkills(saved.skills ?? [])
        setOutput(saved.output ?? '')
        setJobId(saved.jobId ?? '')
        setCreated(saved.created ?? '')
        setSeedEdit(saved.seedEdit)
        setSeedSession(saved.seedSession)
        if (!saved.jobId && saved.requestId) {
          setRequestId(saved.requestId)
          setSubmitting(true)
          void call<{ job: StoryJob<unknown> }>('story.creationStatus', { requestId: saved.requestId }, 30_000)
            .then(({ job }) => setJobId(job.id)).catch((cause) => setError(messageOf(cause)))
            .finally(() => { setSubmitting(false); setRequestId('') })
        }
      }
      setRestored(true)
    })
  }, [])
  useEffect(() => {
    if (restored) sdk.saveState({ mode, source, title, kind, prompt, openingCount, skills, output, jobId, requestId, created, seedEdit, seedSession })
  }, [restored, mode, source, title, kind, prompt, openingCount, skills, output, jobId, requestId, created, seedEdit, seedSession])
  const { job, error: pollError, retry } = useStoryJob<{
    openings?: Opening[]; schema?: OpeningSchema; db_path?: string; warnings?: { code: string; message: string }[]
  }>(jobId)
  const openings = job?.result?.openings
  const running = Boolean(jobId && isStoryJobActive(job))
  const disabled = !restored || submitting || running
  const selectMode = (next: Mode) => {
    if (next === mode) return
    if (disabled) {
      setError(t('请等当前任务完成后再切换建立方式。', 'Wait for the current task before switching modes.'))
      return
    }
    if (mode === 'seed') setSeedSession({ output, jobId, created, edit: seedEdit })
    const seed = next === 'seed' ? seedSession : undefined
    setMode(next)
    setSource('')
    setError('')
    setOutput(seed?.output ?? '')
    setJobId(seed?.jobId ?? '')
    setCreated(seed?.created ?? '')
    setSeedEdit(seed?.edit)
  }
  useEffect(() => sdk.onEvent('story.creationMode', (next) => {
    const entry = modes.find(({ id }) => id === next)
    if (entry) selectMode(entry.id)
  }))
  const pickSource = async () => {
    try {
      const selected = modes.find((entry) => entry.id === mode)!
      const files = await sdk.request<string[]>('main', 'dialog.openFile', {
        title: selected.label, filters: [{ name: selected.label, extensions: selected.extensions ?? [] }],
      }, { timeoutMs: 300_000 })
      if (files?.[0]) setSource(files[0])
    } catch (cause) { setError(messageOf(cause)) }
  }
  const pickOutput = async () => {
    try {
      const suffix = mode === 'template' ? t('-新故事', '-new-story') : mode === 'extract' ? t('-模板', '-template') : ''
      const defaultName = `${(title.trim() || (source ? stem(source) : t('新故事', 'New Story'))).replace(/[\\/:]/g, '－')}${suffix}.db`
      const selected = await sdk.saveFile({ title: t('选择数据库保存位置', 'Choose where to save the story library'), defaultPath: source ? source.replace(/[^/\\]+$/, '') : defaultName, defaultName })
      if (selected) setOutput(/\.db$/i.test(selected) ? selected : `${selected}.db`)
    } catch (cause) { setError(messageOf(cause)) }
  }
  const start = async () => {
    const requestId = crypto.randomUUID()
    setSubmitting(true)
    setError('')
    setJobId('')
    setRequestId(requestId)
    setCreated('')
    setSeedEdit(undefined)
    sdk.saveState({ mode, source, title, kind, prompt, openingCount, skills, output, jobId: '', requestId, seedSession })
    try {
      const jobKind = { blank: 'init_story', seed: 'story_seed', text: 'build_text', video: 'build_video', template: 'template', extract: 'template' }[mode]
      const args = mode === 'blank' ? { title: title.trim(), kind }
        : mode === 'seed' ? { kind, prompt: prompt.trim(), opening_count: openingCount }
        : mode === 'template' ? { action: 'instantiate', template_db: source, out_db: output, prompt: prompt.trim() }
        : mode === 'extract' ? { action: 'abstract', db_path: source, out_db: output }
          : { source, kind, overwrite: false, ...(title.trim() && mode === 'video' ? { manuscript_title: title.trim() } : {}) }
      const result = await call<{ job: StoryJob<unknown> }>('story.createProject', { kind: jobKind, dbPath: output, args, requestId, skillPaths: mode === 'blank' || mode === 'extract' ? [] : skills }, 30_000)
      setJobId(result.job.id)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setSubmitting(false); setRequestId('') }
  }
  const confirmOpening = async (index: number, opening: OpeningDraft) => {
    if (submitting || created || !output) return
    setSubmitting(true)
    setError('')
    try {
      const result = await call<{ db_path: string }>('story.applySeed', { path: output, jobId, confirm: true, index, opening }, 30_000)
      setCreated(result.db_path)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setSubmitting(false) }
  }
  const done = mode === 'seed' ? Boolean(created) : job?.state === 'succeeded'
  const visionLimited = mode === 'video' && job?.state === 'failed' && job.error?.code === 'E_VLM_RATE_LIMIT'
  const visionWarning = mode === 'video' && job?.result?.warnings?.find(({ code }) => code === 'video.vision')
  const status = done ? (mode === 'extract' ? t('模板已创建', 'Template created') : t('故事库已创建', 'Story library created')) : job?.state === 'succeeded' ? t('已生成开场预览', 'Opening previews are ready') : job?.state === 'cancelled' ? t('已取消', 'Cancelled') : job?.state === 'failed' ? job.error?.message || t('创建失败', 'Could not create the story library') : ''
  return <div className="app new-story">
    <header className="bar"><h1>{t('新建故事库', 'New Story Library')}</h1></header>
    <main className="body">
      <div className="project-modes">
        {modes.map((entry) => <button key={entry.id} disabled={disabled} aria-pressed={mode === entry.id} onClick={() => selectMode(entry.id)}>{entry.label}</button>)}
      </div>
      <section className="card project-form">
        {mode !== 'blank' && mode !== 'seed' && <div className="project-file"><button disabled={disabled} onClick={() => void pickSource()}>{mode === 'template' ? t('选择模板…', 'Choose Template…') : mode === 'extract' ? t('选择故事库…', 'Choose Story Library…') : t('选择源文件…', 'Choose Source File…')}</button><span title={source}>{source ? basename(source) : t('尚未选择', 'No file selected')}</span></div>}
        {(mode === 'blank' || mode === 'text' || mode === 'seed') && <label className="field"><span>{t('体裁', 'Genre')}</span><select disabled={disabled} value={kind} onChange={(event) => setKind(event.target.value)}>{kinds.map(([id, label]) => <option value={id} key={id}>{label}</option>)}</select></label>}
        {(mode === 'blank' || mode === 'video') && <label className="field"><span>{mode === 'blank' ? t('故事标题', 'Story title') : t('稿件标题（可选）', 'Manuscript title (optional)')}</span><input disabled={disabled} value={title} onChange={(event) => setTitle(event.target.value)} /></label>}
        {(mode === 'template' || mode === 'seed') && <>
          <label className="field"><span>{mode === 'seed' ? t('一句话设想', 'Premise in one sentence') : t('创作要求', 'Writing instructions')}</span><textarea rows={4} maxLength={12000} disabled={disabled} placeholder={mode === 'seed' ? t('写下角色遇到的麻烦，或故事开始时发生的变化。', 'Describe the trouble a character faces or what changes at the start of the story.') : undefined} value={prompt} onChange={(event) => setPrompt(event.target.value)} /></label>
        </>}
        {mode === 'seed' && <label className="field"><span>{t('开场方案数量', 'Number of openings')}</span>
          <select value={openingCount} disabled={disabled} onChange={(event) => setOpeningCount(Number(event.target.value))}>
            {Array.from({ length: MAX_OPENINGS }, (_, index) => index + 1).map((count) => <option key={count} value={count}>{count}</option>)}
          </select>
        </label>}
        {mode !== 'blank' && mode !== 'extract' && <SkillPicker value={skills} onChange={setSkills} disabled={disabled} />}
        <div className="project-file"><button disabled={disabled} onClick={() => void pickOutput()}>{t('保存位置…', 'Save Location…')}</button><span title={output}>{output || t('选择一个新的数据库文件', 'Choose a new library file')}</span></div>
        <div className="row">
          <button className="primary" disabled={disabled || (mode !== 'seed' && !output) || (mode === 'blank' ? !title.trim() : mode === 'seed' ? !prompt.trim() : !source) || (mode === 'template' && !prompt.trim() && !skills.length)} onClick={() => void start()}>{submitting ? t('正在提交…', 'Submitting…') : mode === 'seed' ? t('生成开场方案', 'Generate Openings') : visionLimited ? t('重试导入视频', 'Retry Video Import') : t('创建故事库', 'Create Story Library')}</button>
          {done && mode !== 'extract' && <button onClick={() => void call('story.openGraph', { path: created || job?.result?.db_path || output }).catch((cause) => setError(messageOf(cause)))}>{t('打开故事库', 'Open Story Library')}</button>}
          {running && <button disabled={job?.cancelRequested} onClick={() => void call('story.tasks.cancel', { id: jobId }).catch((cause) => setError(messageOf(cause)))}>{t('取消任务', 'Cancel Task')}</button>}
          {visionLimited && <button type="button" onClick={() => {
            void sdk.request('main', 'settings.open', { section: 'story-settings' }).catch((cause) => setError(messageOf(cause)))
          }}>{t('打开模型设置', 'Open Model Settings')}</button>}
        </div>
        {mode === 'seed' && !created && job?.state === 'succeeded' && openings && openings.length > 0 && <OpeningPreview key={jobId} openings={openings} schema={job.result?.schema} disabled={submitting} canConfirm={Boolean(output)} initialEdit={seedEdit}
              onEdit={setSeedEdit} onConfirm={(index, opening) => void confirmOpening(index, opening)} />}
        {visionWarning && <p className="banner">{visionWarning.message}</p>}
        <JobOutputs paths={job?.outputs} />
        <TaskProgress id={jobId} job={job} summary={status} label={t('创建故事库进度', 'Library creation progress')} />
        {(error || pollError) && <div className="error-text">{error || pollError}{pollError && <button onClick={retry}>{t('重试查询', 'Retry')}</button>}</div>}
      </section>
    </main>
  </div>
}
