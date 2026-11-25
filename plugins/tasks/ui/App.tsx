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
  phase?: string
  progress?: { percent?: number; message?: string } | null
  createdAt?: string
  startedAt?: string
  finishedAt?: string
  error?: string
  result?: unknown
  args?: unknown
  warnings?: unknown[]
  usage?: unknown
  provider: string
  providerName?: string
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

function progressOf(job: Job): number {
  const value = Number(job.progress?.percent)
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0
}

function jsonText(value: unknown): string {
  if (value === undefined || value === null) return '—'
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function App(): React.ReactElement {
  const [jobs, setJobs] = useState<Job[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [q, setQ] = useState('')
  const [state, setState] = useState<JobState | ''>('')
  const [providers, setProviders] = useState<ProviderGroup[]>([])
  const [selected, setSelected] = useState<Job | null>(null)
  const [detail, setDetail] = useState<Job | null>(null)
  const [logs, setLogs] = useState<LogsResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [notify, setNotify] = useState(true)
  const noticeTimer = useRef<number | undefined>(undefined)
  const loadSeq = useRef(0)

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

  const loadDetail = useCallback(async (job: Job) => {
    setSelected(job)
    setDetail(job)
    setLogs(null)
    try {
      const result = await sdk.request<DetailResult>('plugin:tasks', 'tasks.detail', { provider: job.provider, id: job.id })
      setDetail(result.job)
    } catch (cause) {
      flash(`读取详情失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
    try {
      const result = await sdk.request<LogsResult>('plugin:tasks', 'tasks.logs', { provider: job.provider, id: job.id, tail: 200 })
      setLogs(result)
    } catch {
      setLogs(null)
    }
  }, [flash])

  useEffect(() => {
    void sdk.request('plugin:tasks', 'tasks.seen').catch(() => undefined)
    void sdk.request<{ notify: boolean }>('plugin:tasks', 'tasks.settings.get')
      .then((result) => setNotify(result.notify !== false))
      .catch(() => undefined)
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

  const toggleNotify = async () => {
    const next = !notify
    setNotify(next)
    try {
      await sdk.request('plugin:tasks', 'tasks.settings.set', { notify: next })
    } catch (cause) {
      setNotify(!next)
      flash(`设置失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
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
        <label className="notify-toggle">
          <input type="checkbox" checked={notify} onChange={() => void toggleNotify()} />
          完成通知
        </label>
      </header>

      <div className="tasks-toolbar">
        <input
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
            jobs.map((job) => (
              <button
                key={`${job.provider}:${job.id}`}
                className={`task-row ${selected?.id === job.id && selected.provider === job.provider ? 'active' : ''}`}
                onClick={() => void loadDetail(job)}
              >
                <span className={`state-dot ${job.state}`} />
                <span className="task-main">
                  <span className="task-title">{job.kind || job.id}</span>
                  <span className="task-sub">{job.providerName || job.provider} · {job.phase || '—'} · {timeText(job.createdAt)}</span>
                  <span className="task-progress"><i style={{ width: `${progressOf(job)}%` }} /></span>
                </span>
                <span className="task-state">
                  <b>{STATE_LABEL[job.state] || job.state}</b>
                  <small>{progressOf(job)}%</small>
                </span>
              </button>
            ))
          )}
          <div className="pager">
            <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
            <span>{page} / {pages}</span>
            <button disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</button>
          </div>
        </section>

        <aside className="task-detail">
          {!selected ? (
            <div className="empty detail-empty">
              <strong>选一个任务</strong>
              <span>右侧会显示参数、结果、错误和日志。</span>
            </div>
          ) : (
            <>
              <div className="detail-head">
                <div>
                  <h2>{detail?.kind || selected.kind || selected.id}</h2>
                  <p>{detail?.providerName || selected.providerName || selected.provider} · {selected.id}</p>
                </div>
                <span className={`pill ${selected.state}`}>{STATE_LABEL[selected.state] || selected.state}</span>
              </div>
              <div className="detail-actions">
                <button
                  className="danger"
                  disabled={busy || !['queued', 'running'].includes(selected.state)}
                  onClick={() => void cancel(detail ?? selected)}
                >
                  取消任务
                </button>
              </div>
              <dl className="facts">
                <dt>库</dt><dd>{detail?.dbPath || selected.dbPath || '—'}</dd>
                <dt>阶段</dt><dd>{detail?.phase || selected.phase || '—'}</dd>
                <dt>开始</dt><dd>{timeText(detail?.startedAt || selected.startedAt)}</dd>
                <dt>结束</dt><dd>{timeText(detail?.finishedAt || selected.finishedAt)}</dd>
              </dl>
              {detail?.error && <pre className="error-box">{detail.error}</pre>}
              <details>
                <summary>参数</summary>
                <pre>{jsonText(detail?.args ?? selected.args)}</pre>
              </details>
              <details>
                <summary>结果</summary>
                <pre>{jsonText(detail?.result ?? selected.result)}</pre>
              </details>
              <details>
                <summary>警告与用量</summary>
                <pre>{jsonText({ warnings: detail?.warnings, usage: detail?.usage })}</pre>
              </details>
              <div className="logs-head">
                <strong>日志</strong>
                <span>{logs ? `${logs.lines} 行${logs.truncated ? ' · 已截断' : ''}` : '读取中…'}</span>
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
