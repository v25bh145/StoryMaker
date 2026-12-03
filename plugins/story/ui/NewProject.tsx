import { useEffect, useState } from 'react'
import { call, messageOf, sdk } from './api'
import { JobOutputs } from './JobOutputs'
import { OpeningPreview, type Opening } from './OpeningPreview'
import { SkillPicker } from './Skills'
import { isStoryJobActive, jobSteps, useStoryJob, type StoryJob } from './useStoryJob'

type Mode = 'blank' | 'seed' | 'text' | 'video' | 'template'
const modes: Array<{ id: Mode; label: string; extensions?: string[] }> = [
  { id: 'blank', label: '空白故事库' },
  { id: 'seed', label: '从一句话创建' },
  { id: 'text', label: '导入文本', extensions: ['txt', 'md', 'epub'] },
  { id: 'video', label: '导入视频', extensions: ['mp4', 'mov', 'mkv', 'm4v', 'webm'] },
  { id: 'template', label: '从模板创建', extensions: ['db'] },
]
const kinds = [['novel', '长篇小说'], ['short_story', '短篇小说'], ['script', '剧本'], ['treatment', '故事梗概'], ['outline', '大纲'], ['synopsis', '简介']]
const basename = (path: string) => path.split(/[\\/]/).pop() || path
const stem = (path: string) => basename(path).replace(/\.[^.]+$/, '')

export function NewProject() {
  const [mode, setMode] = useState<Mode>('blank')
  const [source, setSource] = useState('')
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState('novel')
  const [prompt, setPrompt] = useState('')
  const [skills, setSkills] = useState<string[]>([])
  const [output, setOutput] = useState('')
  const [jobId, setJobId] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [restored, setRestored] = useState(false)
  const [requestId, setRequestId] = useState('')
  const [created, setCreated] = useState('')
  const [seedEdit, setSeedEdit] = useState<{ index: number; opening: Opening }>()
  const [seedInputs, setSeedInputs] = useState('')
  const draftKey = JSON.stringify({ prompt, kind, skills })
  useEffect(() => {
    void sdk.whenReady.then(({ state }) => {
      const saved = state as { mode?: Mode; source?: string; title?: string; kind?: string; prompt?: string; skills?: string[]; output?: string; jobId?: string; requestId?: string; created?: string; seedEdit?: typeof seedEdit; seedInputs?: string } | null
      if (saved) {
        setMode(saved.mode ?? 'blank')
        setSource(saved.source ?? '')
        setTitle(saved.title ?? '')
        setKind(saved.kind ?? 'novel')
        setPrompt(saved.prompt ?? '')
        setSkills(saved.skills ?? [])
        setOutput(saved.output ?? '')
        setJobId(saved.jobId ?? '')
        setCreated(saved.created ?? '')
        setSeedEdit(saved.seedEdit)
        setSeedInputs(saved.seedInputs ?? '')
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
    if (restored) sdk.saveState({ mode, source, title, kind, prompt, skills, output, jobId, requestId, created, seedEdit, seedInputs })
  }, [restored, mode, source, title, kind, prompt, skills, output, jobId, requestId, created, seedEdit, seedInputs])
  const { job, error: pollError, retry } = useStoryJob<{
    openings?: Opening[]; db_path?: string; warnings?: { code: string; message: string }[]
  }>(jobId)
  const running = Boolean(jobId && isStoryJobActive(job))
  const disabled = !restored || submitting || running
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
      const defaultName = `${(title.trim() || (source ? stem(source) : '新故事')).replace(/[\\/:]/g, '－')}${mode === 'template' ? '-新故事' : ''}.db`
      const selected = await sdk.saveFile({ title: '选择数据库保存位置', defaultPath: source ? source.replace(/[^/\\]+$/, '') : defaultName, defaultName })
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
    setSeedInputs(mode === 'seed' ? draftKey : '')
    sdk.saveState({ mode, source, title, kind, prompt, skills, output, jobId: '', requestId, seedInputs: mode === 'seed' ? draftKey : '' })
    try {
      const jobKind = { blank: 'init_story', seed: 'story_seed', text: 'build_text', video: 'build_video', template: 'template' }[mode]
      const args = mode === 'blank' ? { title: title.trim(), kind }
        : mode === 'seed' ? { kind, prompt: prompt.trim() }
        : mode === 'template' ? { action: 'instantiate', template_db: source, out_db: output, prompt: prompt.trim() }
          : { source, kind, overwrite: false, ...(title.trim() && mode === 'video' ? { draft_title: title.trim() } : {}) }
      const result = await call<{ job: StoryJob<unknown> }>('story.createProject', { kind: jobKind, dbPath: output, args, requestId, skillPaths: mode === 'blank' ? [] : skills }, 30_000)
      setJobId(result.job.id)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setSubmitting(false); setRequestId('') }
  }
  const confirmOpening = async (index: number, opening: Opening) => {
    if (seedInputs !== draftKey || submitting || created || !output) return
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
  const status = done ? '故事库已创建' : job?.state === 'succeeded' ? '已生成开场预览' : job?.state === 'cancelled' ? '已取消' : job?.state === 'failed' ? job.error?.message || '创建失败' : running ? job?.phase || '等待执行…' : ''
  return <div className="app new-story">
    <header className="bar"><h1>新建故事库</h1></header>
    <main className="body">
      <div className="project-modes">
        {modes.map((entry) => <button key={entry.id} disabled={disabled} aria-pressed={mode === entry.id} onClick={() => {
          setMode(entry.id); setSource(''); setOutput(''); setError(''); setJobId(''); setCreated(''); setSeedEdit(undefined)
        }}>{entry.label}</button>)}
      </div>
      <section className="card project-form">
        {mode !== 'blank' && mode !== 'seed' && <div className="project-file"><button disabled={disabled} onClick={() => void pickSource()}>选择{mode === 'template' ? '模板' : '源文件'}…</button><span title={source}>{source ? basename(source) : '尚未选择'}</span></div>}
        {(mode === 'blank' || mode === 'text' || mode === 'seed') && <label className="field"><span>体裁</span><select disabled={disabled} value={kind} onChange={(event) => setKind(event.target.value)}>{kinds.map(([id, label]) => <option value={id} key={id}>{label}</option>)}</select></label>}
        {(mode === 'blank' || mode === 'video') && <label className="field"><span>{mode === 'blank' ? '故事标题' : '草稿标题（可选）'}</span><input disabled={disabled} value={title} onChange={(event) => setTitle(event.target.value)} /></label>}
        {(mode === 'template' || mode === 'seed') && <>
          <label className="field"><span>{mode === 'seed' ? '一句话设想' : '创作要求'}</span><textarea rows={4} maxLength={12000} disabled={disabled} placeholder={mode === 'seed' ? '例如：收废品的少年捡到一封明天才会寄出的信。' : undefined} value={prompt} onChange={(event) => setPrompt(event.target.value)} /></label>
        </>}
        {mode !== 'blank' && <SkillPicker value={skills} onChange={setSkills} disabled={disabled} />}
        <div className="project-file"><button disabled={disabled} onClick={() => void pickOutput()}>保存位置…</button><span title={output}>{output || '选择一个新的数据库文件'}</span></div>
        <div className="row">
          <button className="primary" disabled={disabled || (mode !== 'seed' && !output) || (mode === 'blank' ? !title.trim() : mode === 'seed' ? !prompt.trim() : !source) || (mode === 'template' && !prompt.trim() && !skills.length)} onClick={() => void start()}>{submitting ? '正在提交…' : mode === 'seed' ? '生成开场方案' : visionLimited ? '重试导入视频' : '创建故事库'}</button>
          {done && <button onClick={() => void call('story.openGraph', { path: created || job?.result?.db_path || output }).catch((cause) => setError(messageOf(cause)))}>打开故事库</button>}
          {running && <button disabled={job?.cancelRequested} onClick={() => void call('story.tasks.cancel', { id: jobId }).catch((cause) => setError(messageOf(cause)))}>取消任务</button>}
          {visionLimited && <button type="button" onClick={() => {
            void sdk.request('main', 'settings.open', { section: 'story-settings' }).catch((cause) => setError(messageOf(cause)))
          }}>打开模型设置</button>}
          <span role="status">{status}</span>
        </div>
        {mode === 'seed' && !created && job?.state === 'succeeded' && job.result?.openings && (seedInputs === draftKey
          ? <OpeningPreview key={jobId} openings={job.result.openings} disabled={submitting} canConfirm={Boolean(output)} initialEdit={seedEdit}
              onEdit={setSeedEdit} onConfirm={(index, opening) => void confirmOpening(index, opening)} />
          : <p role="status">创作设想、体裁或技能已修改，请重新生成方案。</p>)}
        {running && mode === 'video' && job?.progress?.note && <p className="muted">{job.progress.note}</p>}
        {visionWarning && <p className="banner">{visionWarning.message}</p>}
        <JobOutputs paths={job?.outputs} />
        {running && <progress {...jobSteps(job)} aria-label="创建故事库进度" />}
        {(error || pollError) && <div className="error-text">{error || pollError}{pollError && <button onClick={retry}>重试查询</button>}</div>}
      </section>
    </main>
  </div>
}
