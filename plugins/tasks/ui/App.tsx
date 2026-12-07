import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { bridge, USER_INTERACTION_TIMEOUT_MS, type AppLocale } from '@storymaker/plugin-sdk'
import { taskActivity, taskKind, taskState } from '../../../packages/plugin-sdk/src/task-labels'

const sdk = bridge()
const PAGE_SIZE = 20

type JobState = 'queued' | 'running' | 'paused' | 'pausing' | 'cancel_requested' | 'succeeded' | 'failed' | 'cancelled'
type JobAction = 'pause' | 'resume' | 'cancel'

interface Job {
  id: string
  kind?: string
  dbPath?: string
  state: JobState
  cancelRequested?: boolean
  seq?: number
  phase?: string
  activity?: string
  progress?: { percent?: number; done?: number; total?: number; note?: string } | null
  createdAt?: string
  startedAt?: string
  finishedAt?: string
  error?: string | { code?: string; message?: string } | null
  result?: unknown
  outputs?: string[]
  args?: unknown
  warnings?: unknown[]
  usage?: TokenUsage | null
  provider: string
  providerName?: string
}
interface TokenUsage { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
function usageOf(job?: Job | null): TokenUsage | undefined {
  const live = job?.usage
  if (live?.total_tokens != null) return live
  const result = job?.result as { usage?: TokenUsage } | undefined
  return result?.usage ?? live ?? undefined
}

interface ProviderGroup {
  id: string
  name: string
  error: string | null
  count?: number
}

interface ListResult {
  jobs: Job[]
  total: number
  offset: number
  limit: number
  providers: ProviderGroup[]
}

interface DetailResult {
  job: Job
}

interface LogsResult {
  text: string
  truncated: boolean
  bytes: number
  lines: number
}

const jobStates: JobState[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'paused', 'pausing', 'cancel_requested']

function timeText(value: string | undefined, locale: AppLocale): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function progressOf(job: Job): number | null {
  if (job.state === 'succeeded') return 100
  const { percent, done, total } = job.progress ?? {}
  const value = percent ?? (typeof done === 'number' && typeof total === 'number' && total > 0 ? done / total * 100 : NaN)
  return Number.isFinite(value) ? Math.round(Math.min(100, Math.max(0, value))) : null
}

function stateOf(job: Job, pending?: JobAction): JobState {
  if (pending === 'cancel') return 'cancel_requested'
  if (pending === 'pause') return 'pausing'
  if (pending === 'resume') return 'queued'
  return job.cancelRequested && ['queued', 'running', 'pausing', 'paused'].includes(job.state) ? 'cancel_requested' : job.state
}

const jobKey = ({ provider, id }: Pick<Job, 'provider' | 'id'>) => `${provider}:${id}`
const newestJob = (previous: Job | undefined, next: Job) =>
  previous && (previous.seq ?? -1) > (next.seq ?? -1) ? previous : next
const messageOf = (cause: unknown) => cause && typeof cause === 'object' && 'message' in cause
  ? String(cause.message) : String(cause)

function errorText(error: NonNullable<Job['error']>): string {
  if (typeof error === 'string') return error
  return [error.message, error.code].filter(Boolean).join(' · ') || jsonText(error)
}

function jsonText(value: unknown): string {
  if (value === undefined || value === null) return '—'
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function TasksApp(): React.ReactElement {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const tokens = new Intl.NumberFormat(locale)
  const [jobs, setJobs] = useState<Job[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [q, setQ] = useState('')
  const [state, setState] = useState<JobState | ''>('')
  const [providers, setProviders] = useState<ProviderGroup[]>([])
  const [selected, setSelected] = useState<Pick<Job, 'provider' | 'id'> | null>(null)
  const [detail, setDetail] = useState<Job | null>(null)
  const [logs, setLogs] = useState<LogsResult | null>(null)
  const [logsFailed, setLogsFailed] = useState(false)
  const [pending, setPending] = useState<Record<string, JobAction>>({})
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const noticeTimer = useRef<number | undefined>(undefined)
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => sdk.onRequest('window.command', (payload) => {
    if ((payload as { commandId: string }).commandId === 'tasks.search') {
      search.current?.focus()
      search.current?.select()
    }
    return { ok: true }
  }), [])
  const loadSeq = useRef(0)
  const detailSeq = useRef(0)

  const flash = useCallback((text: string) => {
    setNotice(text)
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(null), 3200)
  }, [])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const result = await sdk.request<ListResult>('plugin:tasks', 'tasks.list', {
        offset,
        limit: PAGE_SIZE,
        q: q.trim() || undefined,
        state: state || undefined,
      })
      if (seq !== loadSeq.current) return
      setJobs((previous) => {
        const byKey = new Map(previous.map((job) => [jobKey(job), job]))
        return result.jobs.map((job) => newestJob(byKey.get(jobKey(job)), job))
      })
      setTotal(result.total)
      setProviders(result.providers)
      setError(null)
    } catch (cause) {
      if (seq === loadSeq.current) setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [offset, q, state])

  const loadDetail = useCallback(async (provider: string, id: string) => {
    const seq = ++detailSeq.current
    await Promise.all([
      sdk.request<DetailResult>('plugin:tasks', 'tasks.detail', { provider, id }).then(({ job }) => {
        if (seq === detailSeq.current) setDetail((previous) => newestJob(previous ?? undefined, job))
      }).catch((cause) => {
        if (seq === detailSeq.current) flash(`读取详情失败：${cause instanceof Error ? cause.message : String(cause)}`)
      }),
      sdk.request<LogsResult>('plugin:tasks', 'tasks.logs', { provider, id, tail: 200 }).then((result) => {
        if (seq !== detailSeq.current) return
        setLogsFailed(false)
        setLogs(result)
      }).catch(() => {
        if (seq === detailSeq.current) setLogsFailed(true)
      }),
    ])
  }, [flash])

  const select = useCallback((target: Pick<Job, 'provider' | 'id'>) => {
    detailSeq.current += 1
    setSelected({ provider: target.provider, id: target.id })
    sdk.saveState({ provider: target.provider, id: target.id })
    setDetail(null)
    setLogs(null)
    setLogsFailed(false)
  }, [])

  useEffect(() => {
    const focus = (payload: unknown) => {
      const target = payload as Partial<Pick<Job, 'provider' | 'id'>> | null
      if (target?.id && target.provider) select({ id: target.id, provider: target.provider })
    }
    let active = true
    void sdk.whenReady.then(({ state }) => { if (active) focus(state) })
    const unsubscribe = sdk.onEvent('tasks.focus', focus)
    return () => { active = false; unsubscribe() }
  }, [select])

  const listed = jobs.find((job) => selected?.id === job.id && selected.provider === job.provider)
  const current = listed ? newestJob(detail ?? undefined, listed) : detail
  const pendingAction = current ? pending[jobKey(current)] : undefined
  const currentState = current && stateOf(current, pendingAction)
  const selectedError = current?.error || detail?.error
  const usage = usageOf(current) ?? usageOf(detail)

  const applyJob = useCallback((job: Job) => {
    setJobs((previous) => previous.map((item) => jobKey(item) === jobKey(job)
      ? newestJob(item, { ...item, ...job }) : item))
    setDetail((previous) => previous && jobKey(previous) === jobKey(job)
      ? newestJob(previous, { ...previous, ...job }) : previous)
  }, [])

  // A stop request can finish between the regular list and log refreshes.
  useEffect(() => {
    if (!selected || pendingAction || (currentState !== 'pausing' && currentState !== 'cancel_requested')) return
    let active = true
    let timer = 0
    const check = async () => {
      try {
        const { job } = await sdk.request<DetailResult>('plugin:tasks', 'tasks.detail', selected)
        if (active) {
          applyJob(job)
          if (stateOf(job) !== currentState) return
        }
      } catch {
        // The regular refresh will report provider errors.
      }
      if (active) timer = window.setTimeout(() => void check(), 180)
    }
    void check()
    return () => { active = false; window.clearTimeout(timer) }
  }, [selected, pendingAction, currentState, applyJob])

  useEffect(() => {
    if (!selected || pendingAction || currentState === 'pausing' || currentState === 'cancel_requested') return
    void loadDetail(selected.provider, selected.id)
    if (currentState !== 'queued' && currentState !== 'running') return
    const timer = window.setInterval(() => void loadDetail(selected.provider, selected.id), 3000)
    return () => window.clearInterval(timer)
  }, [selected, currentState, pendingAction, loadDetail])

  useEffect(() => {
    void sdk.request('plugin:tasks', 'tasks.seen').catch(() => undefined)
    void load()
    const timer = window.setInterval(() => void load(), 3000)
    const offChanged = sdk.onEvent('tasks.changed', () => void load())
    const offNotice = sdk.onEvent('tasks.notice', (payload) => {
      const job = (payload as { job?: Job } | null)?.job
      if (job) flash(`${taskState(job.state, locale)} · ${taskKind(job.kind || job.id, locale)}`)
    })
    return () => {
      window.clearInterval(timer)
      offChanged()
      offNotice()
    }
  }, [load, flash, locale])

  useEffect(() => {
    setOffset(0)
  }, [q, state])

  const page = Math.floor(offset / PAGE_SIZE) + 1
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const running = useMemo(() => jobs.filter((job) => job.state === 'running' || job.state === 'queued').length, [jobs])

  const openConcurrency = () => void sdk.request('main', 'settings.open', { section: 'story-settings' }).catch((cause) => flash(String(cause)))

  const control = async (job: Job, action: JobAction) => {
    const key = jobKey(job)
    const name = { pause: t('暂停任务', 'Pause Task'), resume: t('继续任务', 'Resume Task'), cancel: t('取消任务', 'Cancel Task') }[action]
    try {
      if (action === 'cancel') {
        const kind = taskKind(job.kind || job.id, locale)
        const choice = await sdk.request<number>('main', 'dialog.confirm', {
          title: name,
          message: t(`取消「${kind}」？`, `Cancel “${kind}”?`),
          detail: t('已经写入的产物会保留。', 'Files already written will be kept.'),
          buttons: [t('返回', 'Go Back'), name],
          cancelId: 0,
          defaultId: 0,
        }, { timeoutMs: USER_INTERACTION_TIMEOUT_MS })
        if (choice !== 1) return
      }
      setPending((actions) => ({ ...actions, [key]: action }))
      const result = await sdk.request<{ job?: Job }>('plugin:tasks', `tasks.${action}`,
        { provider: job.provider, id: job.id }, { timeoutMs: 12_000 })
      if (result?.job) applyJob({ ...result.job, provider: job.provider })
    } catch (cause) {
      flash(t(`${name}失败：${messageOf(cause)}`, `${name} failed: ${messageOf(cause)}`))
    } finally {
      setPending(({ [key]: _, ...actions }) => actions)
      void load()
    }
  }

  const generate = async (job?: Job) => {
    try {
      await sdk.request('plugin:story', 'story.openGraph', {
        generation: true, ...(job ? { dbPath: job.dbPath, jobId: job.id } : { pickDb: true }),
      }, { timeoutMs: 300_000 })
    } catch (cause) { flash(`打开失败：${(cause as Error).message}`) }
  }

  const copyLogs = async () => {
    if (!logs?.text) return
    try {
      await navigator.clipboard.writeText(logs.text)
      flash('日志已复制')
    } catch {
      flash('复制失败')
    }
  }

  return (
    <div className="tasks-app">
      <header className="tasks-head">
        <div>
          <h1>{t('任务管理', 'Task Manager')}</h1>
          <p>{running > 0 ? t(`${running} 个任务进行中`, `${running} active`) : t('后台任务会在这里汇总', 'Background tasks appear here')}</p>
        </div>
        <div className="detail-actions">
          <button onClick={openConcurrency}>{t('并发设置', 'Concurrency Settings')}</button>
          <button onClick={() => void generate()}>{t('由提示词生成…', 'Generate from Prompt…')}</button>
          <button onClick={() => void sdk.request('main', 'settings.open', { section: 'tasks-settings' }).catch((cause) => flash(cause.message))}>{t('设置', 'Settings')}</button>
        </div>
      </header>

      <div className="tasks-toolbar">
        <input
          ref={search}
          value={q}
          placeholder={t('搜索任务、库或错误', 'Search tasks, libraries, or errors')}
          onChange={(event) => setQ(event.target.value)}
        />
        <select value={state} onChange={(event) => setState(event.target.value as JobState | '')}>
          <option value="">{t('全部状态', 'All statuses')}</option>
          {jobStates.map((value) => (
            <option key={value} value={value}>{taskState(value, locale)}</option>
          ))}
        </select>
        <span className="spacer" />
        <span className="muted">{t(`${total} 个任务`, `${total} tasks`)}</span>
      </div>

      {providers.some((provider) => provider.error) && (
        <div className="provider-errors">
          {providers.filter((provider) => provider.error).map((provider) => (
            <div key={provider.id}>「{provider.name}」暂时不可用：{provider.error}</div>
          ))}
        </div>
      )}
      {error && <div className="provider-errors">{error}</div>}

      <div className="tasks-body">
        <section className="task-list">
          {jobs.length === 0 && !error ? (
            <div className="empty">
              <strong>{t('还没有任务', 'No tasks yet')}</strong>
              <span>{t('发起构建、编排或渲染后，进度会出现在这里。', 'Progress appears here when you start a story task.')}</span>
            </div>
          ) : (
            jobs.map((job) => {
              const rowState = stateOf(job, pending[jobKey(job)])
              const progress = progressOf(job)
              const totalTokens = usageOf(job)?.total_tokens
              const indeterminate = progress === null && rowState === 'running'
              return (
                <button
                  key={`${job.provider}:${job.id}`}
                  className={`task-row ${selected?.id === job.id && selected.provider === job.provider ? 'active' : ''}`}
                  onClick={() => {
                    if (selected?.id === job.id && selected.provider === job.provider) return
                    select(job)
                  }}
                >
                  <span className={`state-dot ${rowState}`} />
                  <span className="task-main">
                    <span className="task-title">{taskKind(job.kind || job.id, locale)}</span>
                    <span className="task-sub">{job.providerName || job.provider} · {taskActivity(job, locale) || '—'} · {timeText(job.createdAt, locale)}</span>
                    {(indeterminate || progress !== null) && <span className={`task-progress ${indeterminate ? 'indeterminate' : ''}`}><i style={progress === null ? undefined : { width: `${progress}%` }} /></span>}
                  </span>
                  <span className="task-state">
                    <b>{taskState(rowState, locale)}</b>
                    {progress !== null && <small>{progress}%</small>}
                    {totalTokens != null && <small>{tokens.format(totalTokens)} token</small>}
                  </span>
                </button>
              )
            })
          )}
          <div className="pager">
            <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>{t('上一页', 'Previous')}</button>
            <span>{page} / {pages}</span>
            <button disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>{t('下一页', 'Next')}</button>
          </div>
        </section>

        <aside className="task-detail">
          {!current ? (
            <div className="empty detail-empty">
              <strong>{selected ? t('正在读取任务…', 'Loading task…') : t('选一个任务', 'Select a task')}</strong>
              <span>{t('右侧会显示参数、结果、错误和日志。', 'Task details and logs appear here.')}</span>
            </div>
          ) : (
            <>
              <div className="detail-head">
                <div>
                  <h2>{taskKind(current.kind || current.id, locale)}</h2>
                  <p>{current.providerName || current.provider} · {current.id}</p>
                </div>
                <span role="status" className={`pill ${currentState}`}>{taskState(currentState!, locale)}</span>
              </div>
              <div className="detail-actions">
                {current.kind === 'story_generate' && current.state === 'succeeded' && <button onClick={() => void generate(current)}>{t('审阅生成内容', 'Review Generated Changes')}</button>}
                {current.provider === 'story' && ['queued', 'running'].includes(currentState!) &&
                  <button disabled={Boolean(pendingAction)} onClick={() => void control(current, 'pause')}>{t('暂停任务', 'Pause Task')}</button>}
                {current.provider === 'story' && currentState === 'paused' &&
                  <button onClick={() => void control(current, 'resume')}>{t('继续任务', 'Resume Task')}</button>}
                <button
                  className="danger"
                  disabled={Boolean(pendingAction) || !['queued', 'running', 'pausing', 'paused'].includes(currentState!)}
                  onClick={() => void control(current, 'cancel')}
                >
                  {t('取消任务', 'Cancel Task')}
                </button>
              </div>
              {currentState === 'paused' && <p className="paused-note">{t(
                '可以关闭应用，下次打开任务管理后点击「继续任务」。',
                'You can close the app and choose Resume Task in Task Manager next time.',
              )}</p>}
              <dl className="facts">
                <dt>{t('库', 'Library')}</dt><dd>{current.dbPath || '—'}</dd>
                <dt>{t('阶段', 'Current step')}</dt><dd>{taskActivity(current, locale) || '—'}</dd>
                <dt>{t('开始', 'Started')}</dt><dd>{timeText(current.startedAt, locale)}</dd>
                <dt>{t('结束', 'Finished')}</dt><dd>{timeText(current.finishedAt, locale)}</dd>
                <dt>{t('Token 用量', 'Token usage')}</dt><dd>{usage?.total_tokens != null ? `${tokens.format(usage.total_tokens)} token` : '—'}
                  {usage?.prompt_tokens != null && <small> · 输入 {tokens.format(usage.prompt_tokens)}</small>}
                  {usage?.completion_tokens != null && <small> · 输出 {tokens.format(usage.completion_tokens)}</small>}</dd>
              </dl>
              {Boolean((detail?.outputs ?? current.outputs)?.length) && <section aria-label={t('输出文件', 'Output files')} className="task-outputs">
                <h3>{t('输出文件', 'Output files')}</h3>
                <ul>{(detail?.outputs ?? current.outputs)?.map((path) => <li key={path}>
                  <code>{path}</code><button onClick={() => void sdk.request('main', 'fs.reveal', { path }).catch((cause) => flash(cause.message))}>{t('在文件夹显示', 'Show in Folder')}</button>
                </li>)}</ul>
              </section>}
              {selectedError && <pre className="error-box">{errorText(selectedError)}</pre>}
              <details>
                <summary>{t('参数', 'Inputs')}</summary>
                <pre>{jsonText(detail?.args ?? current.args)}</pre>
              </details>
              <details>
                <summary>{t('结果', 'Results')}</summary>
                <pre>{jsonText(current.result ?? detail?.result)}</pre>
              </details>
              <details>
                <summary>{t('警告与用量', 'Warnings and usage')}</summary>
                <pre>{jsonText({ warnings: detail?.warnings, usage: detail?.usage })}</pre>
              </details>
              <div className="logs-head">
                <strong>{t('日志', 'Logs')}</strong>
                <span>{logsFailed ? t('读取失败', 'Could not load') : logs ? `${logs.lines} 行${logs.truncated ? ' · 已截断' : ''}` : t('读取中…', 'Loading…')}</span>
                <button onClick={() => void copyLogs()} disabled={!logs?.text}>{t('复制', 'Copy')}</button>
              </div>
              <pre className="logs">{logs?.text || t('暂无日志', 'No logs yet')}</pre>
            </>
          )}
        </aside>
      </div>
      {notice && <div className="toast">{notice}</div>}
    </div>
  )
}


function TaskSettings() {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const [notify, setNotify] = useState<boolean>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    void sdk.request<{ notify: boolean }>('plugin:tasks', 'tasks.settings.get')
      .then((result) => setNotify(result.notify)).catch((cause) => setError(cause.message))
  }, [])
  const save = async (value: boolean) => {
    setBusy(true)
    setError('')
    try {
      const result = await sdk.request<{ notify: boolean }>('plugin:tasks', 'tasks.settings.set', { notify: value })
      setNotify(result.notify)
    } catch (cause) { setError((cause as Error).message) }
    finally { setBusy(false) }
  }
  return <main className="task-settings">
    <h1>{t('任务通知', 'Task Notifications')}</h1>
    <label className="notify-toggle"><input type="checkbox" checked={notify ?? false} disabled={busy || notify === undefined}
      onChange={(event) => void save(event.target.checked)} />{t('任务结束时显示通知', 'Show a notification when a task finishes')}</label>
    {error && <p role="alert">{error}</p>}
  </main>
}

export function App() {
  return sdk.typeId === 'tasks-settings' ? <TaskSettings /> : <TasksApp />
}
