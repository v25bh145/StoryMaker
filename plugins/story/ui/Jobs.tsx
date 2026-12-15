import { ArrangeFormatPicker, arrangeArgs, type ArrangeFormat } from './ArrangeFormat'
import { pickTaskOutput } from './taskOutput'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { call, codeOf, hintOf, messageOf, sdk } from './api'
import type { ManuscriptRow, Page, Project } from './types'

export interface JobView {
  id: string
  kind: string
  dbPath: string
  state: string
  phase: string
  progress: { done?: number; total?: number } | null
  usage: { calls?: number; total_tokens?: number } | null
  calls?: number
  startedAt?: number | null
  updatedAt?: number
  error: { code?: string; message?: string } | null
  result?: Record<string, unknown> | null
}

const ACTIVE = new Set(['queued', 'running'])

const KIND_LABEL: Record<string, string> = {
  build_text: '构建',
  build_video: '视频构建',
  video_add_episode: '视频续集',
  arrange: '编排',
  render: '渲染',
  template: '模板',
  fake: '假作业',
  story_seed: '生成开场方案',
  story_generate: '创作助手',
  beat_summary: '从摘要整理拍',
  continuity: '连续性校验',
}

const STATE_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '进行中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  cancelling: '取消中',
}

function kindOf(job: JobView): string {
  return KIND_LABEL[job.kind] ?? job.kind
}

function stateOf(job: JobView, cancelling: boolean): string {
  if (cancelling && (job.state === 'queued' || job.state === 'running')) return STATE_LABEL.cancelling
  return STATE_LABEL[job.state] ?? job.state
}

function progressOf(job: JobView): string {
  const done = job.progress?.done
  const total = job.progress?.total
  if (typeof done === 'number' && typeof total === 'number' && total > 0) return `${done}/${total}`
  return ''
}

function callsOf(job: JobView): number {
  const usage = job.usage?.calls
  return Math.max(Number(job.calls ?? 0), Number(usage ?? 0))
}

function elapsedOf(job: JobView, now: number): string {
  const start = job.startedAt ?? job.updatedAt
  if (!start) return ''
  const seconds = Math.max(0, Math.round((now - start) / 1000))
  const minutes = Math.floor(seconds / 60)
  return minutes > 0 ? `${minutes}:${String(seconds % 60).padStart(2, '0')}` : `${seconds}s`
}

function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/* ------------------------------------------------------------------ 任务条 */

export function JobBar(props: {
  jobs: JobView[]
  cancelling: Set<string>
  onCancel: (jobId: string) => void
  onOpenTasks: () => void
}) {
  const active = props.jobs.filter((job) => ACTIVE.has(job.state))
  const now = useTicker(active.length > 0)

  if (active.length === 0) return <span>任务条：空闲</span>
  if (active.length > 1) {
    return (
      <span className="jobbar-multi">
        {active.length} 个作业进行中
        <button type="button" className="link" onClick={props.onOpenTasks}>
          查看
        </button>
      </span>
    )
  }

  const job = active[0]
  const calls = callsOf(job)
  const done = progressOf(job)
  return (
    <span className="jobbar-one">
      <span className="job-kind">{kindOf(job)}</span>
      {job.phase ? <span className="job-phase">{job.phase}</span> : null}
      {done ? <span className="job-progress">{done}</span> : null}
      {calls > 0 ? <span className="job-calls">{calls} 次调用</span> : null}
      <span className="job-elapsed">{elapsedOf(job, now)}</span>
      <span className="job-state">{stateOf(job, props.cancelling.has(job.id))}</span>
      <button
        type="button"
        className="link"
        disabled={props.cancelling.has(job.id)}
        onClick={() => props.onCancel(job.id)}
      >
        取消
      </button>
    </span>
  )
}

/* ---------------------------------------------------------------- 任务面板 */

interface StartRequest {
  kind: string
  path?: string
  source?: string
  manuscriptId?: number
  args?: Record<string, unknown>
}

const VIDEO_KINDS = new Set(['build_video', 'video_add_episode'])

/** 视频作业完成后把「写了多少东西」摆出来：场景/镜头，或追加时各表的写入行数。 */
function countsOf(job: JobView): string {
  const result = (job.result ?? null) as Record<string, unknown> | null
  if (!result) return ''
  const parts: string[] = []
  if (typeof result.scenes === 'number') parts.push(`场景 ${result.scenes}`)
  if (typeof result.shots === 'number') parts.push(`镜头 ${result.shots}`)
  if (typeof result.beats === 'number') parts.push(`情节点 ${result.beats}`)
  const applied = result.applied
  if (applied && typeof applied === 'object') {
    for (const [table, count] of Object.entries(applied as Record<string, unknown>)) {
      if (typeof count === 'number') parts.push(`${table} ${count}`)
    }
  }
  return parts.join(' · ')
}

export function JobsPanel(props: {
  project: Project | null
  jobs: JobView[]
  cancelling: Set<string>
  debug: boolean
  onStarted: () => void
  onOpenSettings: () => void
}) {
  const [prompt, setPrompt] = useState('按情节推进组织各章或各集')
  const [format, setFormat] = useState<ArrangeFormat>('novel')
  const [manuscripts, setManuscripts] = useState<ManuscriptRow[]>([])
  const [manuscriptId, setManuscriptId] = useState<number | null>(null)
  const [overwrite, setOverwrite] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ code: string; message: string; hint?: string; jobId?: string } | null>(null)
  const [notice, setNotice] = useState('')
  const [focusJob, setFocusJob] = useState<string | null>(null)
  const now = useTicker(props.jobs.some((job) => ACTIVE.has(job.state)))

  useEffect(() => {
    if (!props.project) {
      setManuscripts([])
      setManuscriptId(null)
      return
    }
    let alive = true
    void call<Page<ManuscriptRow>>('story.manuscripts', { path: props.project.path }, 20_000)
      .then((payload) => {
        if (!alive) return
        setManuscripts(payload.items ?? [])
        setManuscriptId((current) => current ?? payload.items?.[0]?.id ?? null)
      })
      .catch(() => alive && setManuscripts([]))
    return () => {
      alive = false
    }
  }, [props.project])

  const start = useCallback(
    async (request: StartRequest) => {
      setBusy(true)
      setError(null)
      setNotice('')
      try {
        const topic = VIDEO_KINDS.has(request.kind) ? 'story.video.start' : 'story.jobs.start'
        const payload = await call<{ job?: { id?: string } }>(topic, request, 20_000)
        const id = payload.job?.id
        setNotice(id ? `已提交：${id.slice(0, 8)}` : '已提交')
        props.onStarted()
      } catch (caught) {
        const details = (caught as { details?: { jobId?: string; job_id?: string } })?.details
        setError({
          code: codeOf(caught),
          message: messageOf(caught),
          hint: hintOf(caught),
          jobId: details?.jobId ?? details?.job_id,
        })
      } finally {
        setBusy(false)
      }
    },
    [props.onStarted],
  )

  const cancel = useCallback(
    async (jobId: string) => {
      try {
        await call('story.jobs.cancel', { jobId }, 15_000)
      } catch (caught) {
        if (codeOf(caught) !== 'E_CANCELLED') {
          setError({ code: codeOf(caught), message: messageOf(caught), hint: hintOf(caught) })
        }
      }
    },
    [],
  )

  const build = useCallback(async () => {
    setError(null)
    setNotice('')
    try {
      const files = await sdk.request<string[]>(
        'main',
        'dialog.openFile',
        { title: '选择要构建的文本', defaultPath: props.project?.path },
        { timeoutMs: 5 * 60_000 },
      )
      const source = (files ?? []).find((file) => /\.(md|txt)$/i.test(file))
      if (!source) {
        setNotice('对话框不筛扩展名，请选一个 .md 或 .txt')
        return
      }
      await start({ kind: 'build_text', path: source.replace(/\.(md|txt)$/i, '.db'), args: { source, overwrite } })
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught), hint: hintOf(caught) })
    }
  }, [overwrite, props.project, start])

  const arrange = useCallback(async () => {
    if (!props.project) return
    if (!prompt.trim()) {
      setNotice('编排要给一句意图（prompt）')
      return
    }
    await start({
      kind: 'arrange',
      path: props.project.path,
      args: { db_path: props.project.path, prompt: prompt.trim(), ...arrangeArgs[format] },
    })
  }, [format, prompt, props.project, start])

  const render = useCallback(async () => {
    if (!props.project || manuscriptId === null) {
      setNotice('先选一份稿件')
      return
    }
    const outDir = await pickTaskOutput('render', props.project.path).catch((cause) => { setNotice(messageOf(cause)); return null })
    if (!outDir) return
    await start({
      kind: 'render',
      path: props.project.path,
      args: {
        db_path: props.project.path,
        manuscript_ids: [manuscriptId],
        out_dir: outDir,
        prompt: prompt.trim() || '把这份稿件渲染成剧本',
      },
    })
  }, [manuscriptId, prompt, props.project, start])

  const template = useCallback(async () => {
    if (!props.project) return
    const out = await pickTaskOutput('template', props.project.path).catch((cause) => { setNotice(messageOf(cause)); return null })
    if (!out) return
    await start({
      kind: 'template',
      path: props.project.path,
      args: { action: 'abstract', db_path: props.project.path, out_db: out },
    })
  }, [props.project, start])

  /** 视频：选一个 .mp4/.mov/.mkv，建库或追加一集。 */
  const video = useCallback(
    async (mode: 'build_video' | 'video_add_episode') => {
      setError(null)
      setNotice('')
      try {
        const files = await sdk.request<string[]>(
          'main',
          'dialog.openFile',
          { title: mode === 'build_video' ? '选择要建库的视频' : '选择要追加的一集视频', defaultPath: props.project?.path },
          { timeoutMs: 5 * 60_000 },
        )
        const source = (files ?? []).find((file) => /\.(mp4|mov|mkv|m4v|webm)$/i.test(file))
        if (!source) {
          setNotice('对话框不筛扩展名，请选一个视频文件（.mp4/.mov/.mkv）')
          return
        }
        if (mode === 'video_add_episode') {
          if (!props.project || manuscriptId === null) {
            setNotice('追加一集要先选一本库和一份稿件')
            return
          }
          await start({ kind: 'video_add_episode', path: props.project.path, manuscriptId, source })
          return
        }
        await start({ kind: 'build_video', path: source.replace(/\.[^.]+$/, '.db'), args: { source, overwrite } })
      } catch (caught) {
        setError({ code: codeOf(caught), message: messageOf(caught), hint: hintOf(caught) })
      }
    },
    [manuscriptId, overwrite, props.project, start],
  )

  const fake = useCallback(
    async (steps: number, sleep: number) => {
      await start({ kind: 'fake', args: { steps, sleep } })
    },
    [start],
  )

  const jobError = useMemo(() => error, [error])
  const disabled = busy || !props.project

  return (
    <div className="jobs-panel">
      <div className="jobs-actions">
        <button type="button" onClick={() => void build()} disabled={busy}>
          构建文本…
        </button>
        <label className="check">
          <input type="checkbox" checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)} />
          覆盖已有库
        </label>
        <span className="sep" />
        <button type="button" onClick={() => void arrange()} disabled={disabled}>
          按意图编排
        </button>
        <button type="button" onClick={() => void render()} disabled={disabled || manuscripts.length === 0}>
          渲染稿件
        </button>
        <button type="button" onClick={() => void template()} disabled={disabled}>
          抽取模板
        </button>
        <span className="sep" />
        <button type="button" onClick={() => void video('build_video')} disabled={busy}>
          构建视频…
        </button>
        <button
          type="button"
          onClick={() => void video('video_add_episode')}
          disabled={disabled || manuscripts.length === 0}
        >
          追加一集…
        </button>
        {props.debug ? (
          <>
            <span className="sep" />
            <button type="button" className="ghost" onClick={() => void fake(6, 0.3)} disabled={busy}>
              假作业
            </button>
            <button type="button" className="ghost" onClick={() => void fake(1200, 0)} disabled={busy}>
              长作业（1200 步）
            </button>
          </>
        ) : null}
      </div>

      <div className="jobs-form">
        <ArrangeFormatPicker value={format} onChange={setFormat} disabled={disabled} />
        <label>
          意图 / 渲染要求
          <input value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="例如：按三幕结构编排" />
        </label>
        <label>
          稿件
          <select
            value={manuscriptId ?? ''}
            onChange={(event) => setManuscriptId(event.target.value ? Number(event.target.value) : null)}
          >
            {manuscripts.length === 0 ? <option value="">（这本库还没有稿件）</option> : null}
            {manuscripts.map((manuscript) => (
              <option key={manuscript.id} value={manuscript.id}>
                #{manuscript.id} {manuscript.title || '未命名'} · {manuscript.episodes ?? 0} 集
              </option>
            ))}
          </select>
        </label>
        <span className="muted small">
          构建库落在源文件旁边；渲染产物落在应用数据目录，完成后自动打开第一集的 Markdown。
        </span>
      </div>

      {notice ? <div className="muted small pad">{notice}</div> : null}
      {jobError ? (
        <div className="error-inline">
          <code>{jobError.code}</code> {jobError.message}
          {jobError.code === 'E_LLM_REQUEST' || jobError.code === 'E_VLM_KEY' ? (
            <button type="button" className="link" onClick={props.onOpenSettings}>
              去设置密钥
            </button>
          ) : null}
          {jobError.jobId ? (
            <button
              type="button"
              className="link"
              onClick={() => {
                setFocusJob(jobError.jobId ?? null)
                const row = document.getElementById(`job-${jobError.jobId}`)
                row?.scrollIntoView({ block: 'nearest' })
              }}
            >
              跳到在跑的作业 {jobError.jobId.slice(0, 8)}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="jobs-list">
        <div className="jobs-head">
          <span>作业</span>
          <span className="spacer" />
          <span className="muted small">{props.jobs.length} 条</span>
        </div>
        {props.jobs.length === 0 ? <div className="muted pad">还没有作业。</div> : null}
        {props.jobs.map((job) => {
          const done = progressOf(job)
          const calls = callsOf(job)
          const cancelling = props.cancelling.has(job.id)
          return (
            <div
              key={job.id}
              id={`job-${job.id}`}
              className={`job-row job-${job.state}${focusJob === job.id ? ' focus' : ''}`}
            >
              <span className="job-row-main">
                <span className="job-kind">{kindOf(job)}</span>
                {job.phase ? <span className="job-phase">{job.phase}</span> : null}
                {done ? <span className="job-progress">{done}</span> : null}
                {calls > 0 ? <span className="job-calls">{calls} 次调用</span> : null}
                <span className="job-elapsed">{elapsedOf(job, now)}</span>
                <span className="job-state">{stateOf(job, cancelling)}</span>
              </span>
              {ACTIVE.has(job.state) ? (
                <button
                  type="button"
                  className="link"
                  disabled={cancelling}
                  onClick={() => void cancel(job.id)}
                >
                  取消
                </button>
              ) : null}
              {countsOf(job) ? <span className="job-result">{countsOf(job)}</span> : null}
              {job.error && job.error.message ? (
                <span className="job-error">
                  <code>{job.error.code}</code> {job.error.message}
                  {job.error.code === 'E_LLM_CONTEXT' ? '。可缩小本次处理范围，或在设置中选择上下文更长的模型。' : null}
                </span>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}
