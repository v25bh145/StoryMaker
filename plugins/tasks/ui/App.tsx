import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { bridge } from '@storymaker/plugin-sdk'

const sdk = bridge()
const PAGE_SIZE = 20

type JobState = 'queued' | 'running' | 'cancel_requested' | 'succeeded' | 'failed' | 'cancelled'

interface Job {
  id: string
  kind?: string
  dbPath?: string
  state: JobState
  cancelRequested?: boolean
  phase?: string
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
const tokens = new Intl.NumberFormat('zh-CN')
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

const STATE_LABEL: Record<JobState, string> = {
  queued: '排队中',
  running: '运行中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  cancel_requested: '取消中',
}

function timeText(value?: string): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function progressOf(job: Job): number | null {
  if (job.state === 'succeeded') return 100
  const { percent, done, total } = job.progress ?? {}
  const value = percent ?? (typeof done === 'number' && typeof total === 'number' && total > 0 ? done / total * 100 : NaN)
  return Number.isFinite(value) ? Math.round(Math.min(100, Math.max(0, value))) : null
}

function stateOf(job: Job): JobState {
  return job.cancelRequested && (job.state === 'queued' || job.state === 'running') ? 'cancel_requested' : job.state
}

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
  const [jobs, setJobs] = useState<Job[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [q, setQ] = useState('')
  const [state, setState] = useState<JobState | ''>('')
  const [providers, setProviders] = useState<ProviderGroup[]>([])
  const [selected, setSelected] = useState<Job | null>(null)
  const [detail, setDetail] = useState<Job | null>(null)
  const [logs, setLogs] = useState<LogsResult | null>(null)
  const [logsFailed, setLogsFailed] = useState(false)
  const [busy, setBusy] = useState(false)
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
      setJobs(result.jobs)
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
        if (seq === detailSeq.current) setDetail(job)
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

  const current = jobs.find((job) => selected?.id === job.id && selected.provider === job.provider) ?? detail ?? selected
  const currentState = current?.state
  const selectedError = current?.error || detail?.error
  const usage = usageOf(current) ?? usageOf(detail)
  useEffect(() => {
    if (!selected) return
    void loadDetail(selected.provider, selected.id)
    if (!currentState || !['queued', 'running', 'cancel_requested'].includes(currentState)) return
    const timer = window.setInterval(() => void loadDetail(selected.provider, selected.id), 3000)
    return () => window.clearInterval(timer)
  }, [selected, currentState, loadDetail])

  useEffect(() => {
    void sdk.request('plugin:tasks', 'tasks.seen').catch(() => undefined)
    void load()
    const timer = window.setInterval(() => void load(), 3000)
    const offChanged = sdk.onEvent('tasks.changed', () => void load())
    const offNotice = sdk.onEvent('tasks.notice', (payload) => {
      const job = (payload as { job?: Job } | null)?.job
      if (job) flash(`${STATE_LABEL[job.state]} · ${job.kind || job.id}`)
    })
    return () => {
      window.clearInterval(timer)
      offChanged()
      offNotice()
    }
  }, [load, flash])

  useEffect(() => {
    setOffset(0)
  }, [q, state])

  const page = Math.floor(offset / PAGE_SIZE) + 1
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const running = useMemo(() => jobs.filter((job) => job.state === 'running' || job.state === 'queued').length, [jobs])

  const cancel = async (job: Job) => {
    const choice = await sdk.confirm({
      title: '取消任务',
      message: `取消「${job.kind || job.id}」？`,
      detail: '已经写入的产物会保留；正在运行的任务会在下一个检查点停止。',
      buttons: ['返回', '取消任务'],
      cancelId: 0,
      defaultId: 0,
    })
    if (choice !== 1) return
    setBusy(true)
    try {
      await sdk.request('plugin:tasks', 'tasks.cancel', { provider: job.provider, id: job.id })
      flash('已请求取消')
      await load()
    } catch (cause) {
      flash(`取消失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBusy(false)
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
          <h1>任务管理</h1>
          <p>{running > 0 ? `${running} 个任务进行中` : '后台任务会在这里汇总'}</p>
        </div>
        <div className="detail-actions">
          <button onClick={() => void generate()}>由提示词生成…</button>
          <button onClick={() => void sdk.request('main', 'settings.open', { section: 'tasks-settings' }).catch((cause) => flash(cause.message))}>设置</button>
        </div>
      </header>

      <div className="tasks-toolbar">
        <input
          ref={search}
          value={q}
          placeholder="搜索任务、库或错误"
          onChange={(event) => setQ(event.target.value)}
        />
        <select value={state} onChange={(event) => setState(event.target.value as JobState | '')}>
          <option value="">全部状态</option>
          {Object.entries(STATE_LABEL).map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
        <span className="spacer" />
        <span className="muted">{total} 个任务</span>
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
              <strong>还没有任务</strong>
              <span>发起构建、编排或渲染后，进度会出现在这里。</span>
            </div>
          ) : (
            jobs.map((job) => {
              const rowState = stateOf(job)
              const progress = progressOf(job)
              const totalTokens = usageOf(job)?.total_tokens
              const indeterminate = progress === null && rowState === 'running'
              return (
                <button
                  key={`${job.provider}:${job.id}`}
                  className={`task-row ${selected?.id === job.id && selected.provider === job.provider ? 'active' : ''}`}
                  onClick={() => {
                    if (selected?.id === job.id && selected.provider === job.provider) return
                    detailSeq.current += 1
                    setSelected(job)
                    setDetail(null)
                    setLogs(null)
                    setLogsFailed(false)
                  }}
                >
                  <span className={`state-dot ${rowState}`} />
                  <span className="task-main">
                    <span className="task-title">{job.kind || job.id}</span>
                    <span className="task-sub">{job.providerName || job.provider} · {job.phase || '—'} · {timeText(job.createdAt)}</span>
                    {(indeterminate || progress !== null) && <span className={`task-progress ${indeterminate ? 'indeterminate' : ''}`}><i style={progress === null ? undefined : { width: `${progress}%` }} /></span>}
                  </span>
                  <span className="task-state">
                    <b>{STATE_LABEL[rowState] || rowState}</b>
                    {progress !== null && <small>{progress}%</small>}
                    {totalTokens != null && <small>{tokens.format(totalTokens)} token</small>}
                  </span>
                </button>
              )
            })
          )}
          <div className="pager">
            <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
            <span>{page} / {pages}</span>
            <button disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button>
          </div>
        </section>

        <aside className="task-detail">
          {!current ? (
            <div className="empty detail-empty">
              <strong>选一个任务</strong>
              <span>右侧会显示参数、结果、错误和日志。</span>
            </div>
          ) : (
            <>
              <div className="detail-head">
                <div>
                  <h2>{current.kind || current.id}</h2>
                  <p>{current.providerName || current.provider} · {current.id}</p>
                </div>
                <span className={`pill ${stateOf(current)}`}>{STATE_LABEL[stateOf(current)] || current.state}</span>
              </div>
              <div className="detail-actions">
                {current.kind === 'story_generate' && current.state === 'succeeded' && <button onClick={() => void generate(current)}>审阅生成内容</button>}
                <button
                  className="danger"
                  disabled={busy || !['queued', 'running'].includes(stateOf(current))}
                  onClick={() => void cancel(current)}
                >
                  取消任务
                </button>
              </div>
              <dl className="facts">
                <dt>库</dt><dd>{current.dbPath || '—'}</dd>
                <dt>阶段</dt><dd>{[current.phase, current.progress?.note].filter(Boolean).join(' · ') || '—'}</dd>
                <dt>开始</dt><dd>{timeText(current.startedAt)}</dd>
                <dt>结束</dt><dd>{timeText(current.finishedAt)}</dd>
                <dt>Token 用量</dt><dd>{usage?.total_tokens != null ? `${tokens.format(usage.total_tokens)} token` : '—'}
                  {usage?.prompt_tokens != null && <small> · 输入 {tokens.format(usage.prompt_tokens)}</small>}
                  {usage?.completion_tokens != null && <small> · 输出 {tokens.format(usage.completion_tokens)}</small>}</dd>
              </dl>
              {Boolean((detail?.outputs ?? current.outputs)?.length) && <section aria-label="输出文件" className="task-outputs">
                <h3>输出文件</h3>
                <ul>{(detail?.outputs ?? current.outputs)?.map((path) => <li key={path}>
                  <code>{path}</code><button onClick={() => void sdk.request('main', 'fs.reveal', { path }).catch((cause) => flash(cause.message))}>在文件夹显示</button>
                </li>)}</ul>
              </section>}
              {selectedError && <pre className="error-box">{errorText(selectedError)}</pre>}
              <details>
                <summary>参数</summary>
                <pre>{jsonText(detail?.args ?? current.args)}</pre>
              </details>
              <details>
                <summary>结果</summary>
                <pre>{jsonText(current.result ?? detail?.result)}</pre>
              </details>
              <details>
                <summary>警告与用量</summary>
                <pre>{jsonText({ warnings: detail?.warnings, usage: detail?.usage })}</pre>
              </details>
              <div className="logs-head">
                <strong>日志</strong>
                <span>{logsFailed ? '读取失败' : logs ? `${logs.lines} 行${logs.truncated ? ' · 已截断' : ''}` : '读取中…'}</span>
                <button onClick={() => void copyLogs()} disabled={!logs?.text}>复制</button>
              </div>
              <pre className="logs">{logs?.text || '暂无日志'}</pre>
            </>
          )}
        </aside>
      </div>
      {notice && <div className="toast">{notice}</div>}
    </div>
  )
}


function TaskSettings() {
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
    <h1>任务通知</h1>
    <label className="notify-toggle"><input type="checkbox" checked={notify ?? false} disabled={busy || notify === undefined}
      onChange={(event) => void save(event.target.checked)} />任务结束时显示通知</label>
    {error && <p role="alert">{error}</p>}
  </main>
}

export function App() {
  return sdk.typeId === 'tasks-settings' ? <TaskSettings /> : <TasksApp />
}
