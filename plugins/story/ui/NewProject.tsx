import { useEffect, useState } from 'react'
import { call, messageOf, sdk } from './api'
import { JobOutputs } from './JobOutputs'
import { SkillPicker } from './Skills'
import { isStoryJobActive, jobSteps, useStoryJob, type StoryJob } from './useStoryJob'

type Mode = 'blank' | 'text' | 'video' | 'template'
const modes: Array<{ id: Mode; label: string; extensions?: string[] }> = [
  { id: 'blank', label: '空白故事库' },
  { id: 'text', label: '导入文本', extensions: ['txt', 'md'] },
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
  useEffect(() => {
    void sdk.whenReady.then(({ state }) => {
      const saved = state as { mode?: Mode; source?: string; title?: string; kind?: string; prompt?: string; skills?: string[]; output?: string; jobId?: string } | null
      if (saved) {
        setMode(saved.mode ?? 'blank')
        setSource(saved.source ?? '')
        setTitle(saved.title ?? '')
        setKind(saved.kind ?? 'novel')
        setPrompt(saved.prompt ?? '')
        setSkills(saved.skills ?? [])
        setOutput(saved.output ?? '')
        setJobId(saved.jobId ?? '')
      }
      setRestored(true)
    })
  }, [])
  useEffect(() => {
    if (restored) sdk.saveState({ mode, source, title, kind, prompt, skills, output, jobId })
  }, [restored, mode, source, title, kind, prompt, skills, output, jobId])
  const { job, error: pollError, retry } = useStoryJob(jobId)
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
    setSubmitting(true)
    setError('')
    try {
      const jobKind = { blank: 'init_story', text: 'build_text', video: 'build_video', template: 'template' }[mode]
      const args = mode === 'blank' ? { title: title.trim(), kind }
        : mode === 'template' ? { action: 'instantiate', template_db: source, out_db: output, prompt: prompt.trim() }
          : { source, kind, overwrite: false, ...(title.trim() && mode === 'video' ? { draft_title: title.trim() } : {}) }
      const result = await call<{ job: StoryJob<unknown> }>('story.createProject', { kind: jobKind, dbPath: output, args, skillPaths: mode === 'template' ? skills : [] }, 30_000)
      setJobId(result.job.id)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setSubmitting(false) }
  }
  const status = job?.state === 'succeeded' ? '故事库已创建' : job?.state === 'cancelled' ? '已取消' : job?.state === 'failed' ? job.error?.message || '创建失败' : running ? job?.phase || '等待执行…' : ''
  return <div className="app new-story">
    <header className="bar"><h1>新建故事库</h1></header>
    <main className="body">
      <div className="project-modes">
        {modes.map((entry) => <button key={entry.id} disabled={disabled} aria-pressed={mode === entry.id} onClick={() => {
          setMode(entry.id); setSource(''); setOutput(''); setError(''); setJobId('')
        }}>{entry.label}</button>)}
      </div>
      <section className="card project-form">
        {mode !== 'blank' && <div className="project-file"><button disabled={disabled} onClick={() => void pickSource()}>选择{mode === 'template' ? '模板' : '源文件'}…</button><span title={source}>{source ? basename(source) : '尚未选择'}</span></div>}
        {(mode === 'blank' || mode === 'text') && <label className="field"><span>体裁</span><select disabled={disabled} value={kind} onChange={(event) => setKind(event.target.value)}>{kinds.map(([id, label]) => <option value={id} key={id}>{label}</option>)}</select></label>}
        {(mode === 'blank' || mode === 'video') && <label className="field"><span>{mode === 'blank' ? '故事标题' : '草稿标题（可选）'}</span><input disabled={disabled} value={title} onChange={(event) => setTitle(event.target.value)} /></label>}
        {mode === 'template' && <>
          <label className="field"><span>创作要求</span><textarea rows={4} maxLength={12000} disabled={disabled} value={prompt} onChange={(event) => setPrompt(event.target.value)} /></label>
          <SkillPicker value={skills} onChange={setSkills} disabled={disabled} />
        </>}
        <div className="project-file"><button disabled={disabled} onClick={() => void pickOutput()}>保存位置…</button><span title={output}>{output || '选择一个新的数据库文件'}</span></div>
        <div className="row">
          <button className="primary" disabled={disabled || !output || (mode === 'blank' ? !title.trim() : !source) || (mode === 'template' && !prompt.trim() && !skills.length)} onClick={() => void start()}>{submitting ? '正在提交…' : '创建故事库'}</button>
          {job?.state === 'succeeded' && <button onClick={() => void call('story.openGraph', { path: job.result && (job.result as { db_path?: string }).db_path || output }).catch((cause) => setError(messageOf(cause)))}>打开故事库</button>}
          {running && <button disabled={job?.cancelRequested} onClick={() => void call('story.tasks.cancel', { id: jobId }).catch((cause) => setError(messageOf(cause)))}>取消任务</button>}
          <span role="status">{status}</span>
        </div>
        <JobOutputs paths={job?.outputs} />
        {running && <progress {...jobSteps(job)} aria-label="创建故事库进度" />}
        {(error || pollError) && <div className="error-text">{error || pollError}{pollError && <button onClick={retry}>重试查询</button>}</div>}
      </section>
    </main>
  </div>
}
