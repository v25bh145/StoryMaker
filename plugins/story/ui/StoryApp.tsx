import { useCallback, useEffect, useMemo, useState } from 'react'
import { call, codeOf, hintOf, messageOf, sdk } from './api'
import { ErrorCard } from './ErrorCard'
import { JobBar, JobsPanel, type JobView } from './Jobs'
import { Beats, DetailPane, Manuscripts, Entities, Overview, Plotlines, Review, type Selection } from './panels'
import type { Project, SelectionKind, StoryState, TabId } from './types'

interface ServiceStatus {
  state: string
  port: number
  version: string
  schema: number
  restarts: number
  error: { code: string; message: string } | null
}

interface StatusPayload {
  ok: boolean
  status: ServiceStatus
  python: { ok: boolean | null; version?: string; source?: string; error?: { code: string; message: string } }
  settingsText: { llm: string; vlm: string; python: string; maxWorkers: number }
  debug?: { fake?: boolean }
  video?: { ffmpeg: boolean; ffprobe: boolean; keys?: { deepseek?: boolean; glm?: boolean } | null } | null
  projects: Project[]
}

interface ProjectState {
  schema?: number
  needsMigration?: boolean
  error?: { code: string; message: string }
}

function shortName(file: string): string {
  const parts = file.split(/[\\/]/)
  return parts[parts.length - 1] || file
}

const TABS: { id: TabId; label: string }[] = [
  { id: 'overview', label: '概览' },
  { id: 'entities', label: '人物' },
  { id: 'plotlines', label: '情节' },
  { id: 'beats', label: '拍' },
  { id: 'manuscripts', label: '稿件' },
  { id: 'review', label: '审阅' },
  { id: 'tasks', label: '任务' },
]

const KIND_BY_TAB: Partial<Record<TabId, SelectionKind>> = {
  entities: 'entity',
  plotlines: 'plotline',
  beats: 'beat',
  manuscripts: 'manuscript',
  review: 'review',
}

export function StoryApp() {
  const [status, setStatus] = useState<StatusPayload | null>(null)
  const [error, setError] = useState<{ code: string; message: string; hint?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [projects, setProjects] = useState<Project[]>([])
  const [projectStates, setProjectStates] = useState<Record<string, ProjectState>>({})
  const [currentPath, setCurrentPath] = useState<string | null>(null)
  const [tab, setTab] = useState<TabId>('overview')
  const [selection, setSelection] = useState<Selection | null>(null)
  const [overview, setOverview] = useState<Record<string, number | string> | null>(null)
  const [overviewError, setOverviewError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmMigrate, setConfirmMigrate] = useState(false)
  const [rebuildSource, setRebuildSource] = useState<string | null>(null)
  const [jobs, setJobs] = useState<JobView[]>([])
  const [cancelling, setCancelling] = useState<Set<string>>(() => new Set())
  const [dataVersion, setDataVersion] = useState(0)
  const [restored, setRestored] = useState(false)

  const current = useMemo(() => projects.find((project) => project.path === currentPath) ?? null, [projects, currentPath])
  const ready = status?.status.state === 'running'

  /* ------------------------------------------------------------ 恢复会话 */

  useEffect(() => {
    void sdk.whenReady.then((init) => {
      const state = (init.state ?? {}) as StoryState
      if (typeof state.projectId === 'string' && state.projectId) setCurrentPath(state.projectId)
      if (state.tab) setTab(state.tab)
      const kind = state.tab ? KIND_BY_TAB[state.tab] : undefined
      if (kind && typeof state.selectedId === 'number') setSelection({ kind, id: state.selectedId, label: '' })
      setRestored(true)
    })
  }, [])

  useEffect(() => {
    // 先等会话恢复完再回写，否则挂载瞬间的空状态会把 shell 里那份覆盖掉。
    if (!restored) return
    sdk.saveState({
      projectId: currentPath,
      tab,
      selectedId: selection?.id ?? null,
    })
  }, [restored, currentPath, tab, selection])

  /* ------------------------------------------------------------ 服务状态 */

  const refresh = useCallback(async () => {
    try {
      const next = await call<StatusPayload>('story.service.status', undefined, 20_000)
      setStatus(next)
      setError(null)
      if (Array.isArray(next.projects)) setProjects(next.projects)
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught), hint: hintOf(caught) })
    }
  }, [])

  const retry = useCallback(async () => {
    setBusy(true)
    try {
      await call<StatusPayload>('story.service.retry', undefined, 30_000)
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught), hint: hintOf(caught) })
    } finally {
      setBusy(false)
      await refresh()
    }
  }, [refresh])

  useEffect(() => {
    void refresh()
    const offStatus = sdk.onEvent('story.service.changed', () => void refresh())
    return () => offStatus()
  }, [refresh])

  useEffect(() => {
    // idle 也要轮询：开窗时状态请求只负责「预热」，服务起来之前状态一直是 idle。
    const state = status?.status.state ?? 'idle'
    if (state === 'running' || state === 'down' || state === 'stopped') return
    const timer = setInterval(() => void refresh(), 1_000)
    return () => clearInterval(timer)
  }, [status?.status.state, refresh])

  const applySnapshot = useCallback((payload: unknown) => {
    const snapshot = payload as { jobs?: JobView[] }
    if (!Array.isArray(snapshot?.jobs)) return
    setJobs(snapshot.jobs)
    setCancelling((current) => {
      if (current.size === 0) return current
      const next = new Set<string>()
      for (const id of current) {
        const job = snapshot.jobs?.find((item) => item.id === id)
        // 终态以服务端为准：本地「取消中」只在作业还没落终态时保留。
        if (job && (job.state === 'queued' || job.state === 'running')) next.add(id)
      }
      return next.size === current.size ? current : next
    })
  }, [])

  useEffect(() => {
    const offProgress = sdk.onEvent('story.progress', applySnapshot)
    const offRefresh = sdk.onEvent('story.refresh', () => {
      setDataVersion((value) => value + 1)
      void refresh()
    })
    return () => {
      offProgress()
      offRefresh()
    }
  }, [applySnapshot, refresh])

  const cancelJob = useCallback(async (jobId: string) => {
    setCancelling((current) => new Set(current).add(jobId))
    try {
      await call('story.jobs.cancel', { jobId }, 15_000)
    } catch (caught) {
      if (codeOf(caught) !== 'E_CANCELLED') {
        setNotice(`${codeOf(caught)}：${messageOf(caught)}`)
      }
      setCancelling((current) => {
        const next = new Set(current)
        next.delete(jobId)
        return next
      })
    }
  }, [])

  const openSettings = useCallback(() => {
    void sdk.request('main', 'settings.open', { section: 'story-settings' })
  }, [])

  useEffect(() => {
    if (!ready) return
    void call<{ snapshot?: { jobs?: JobView[] } }>('story.progress.snapshot', undefined, 10_000)
      .then((payload) => applySnapshot(payload.snapshot))
      .catch(() => undefined)
  }, [ready, applySnapshot])

  /* ------------------------------------------------------------ 项目信息 */

  useEffect(() => {
    if (!ready || projects.length === 0) return
    let alive = true
    void Promise.all(
      projects.map(async (project) => {
        try {
          const payload = await call<{ schema?: number; needsMigration?: boolean }>(
            'story.overview',
            { path: project.path, projectId: project.projectId },
            15_000,
          )
          return [project.path, { schema: payload.schema, needsMigration: payload.needsMigration }] as const
        } catch (caught) {
          return [project.path, { error: { code: codeOf(caught), message: messageOf(caught) } }] as const
        }
      }),
    ).then((entries) => {
      if (alive) setProjectStates(Object.fromEntries(entries))
    })
    return () => {
      alive = false
    }
  }, [ready, projects])

  useEffect(() => {
    if (!ready || !current) {
      setOverview(null)
      return
    }
    let alive = true
    setOverviewError('')
    void call<Record<string, unknown>>('story.overview', { path: current.path, projectId: current.projectId }, 15_000)
      .then((payload) => {
        if (!alive) return
        setOverview(payload as Record<string, number | string>)
        setProjectStates((states) => ({
          ...states,
          [currentPath ?? '']: { schema: Number(payload.schema), needsMigration: payload.needsMigration === true },
        }))
      })
      .catch((caught) => alive && setOverviewError(messageOf(caught)))
    return () => {
      alive = false
    }
  }, [ready, current, currentPath])

  /* ------------------------------------------------------------ 动作 */

  const pickProject = useCallback(async () => {
    setNotice('')
    try {
      const files = await sdk.request<string[]>(
        'main',
        'dialog.openFile',
        { title: '打开故事库', defaultPath: current?.path },
        { timeoutMs: 5 * 60_000 },
      )
      const db = (files ?? []).find((file) => file.toLowerCase().endsWith('.db'))
      if (!db) {
        setNotice('请选择一个 .db 文件（对话框不筛扩展名，多选里取第一个 .db）')
        return
      }
      const payload = await call<{ projects: Project[] }>('story.projects.add', { path: db }, 20_000)
      setProjects(payload.projects)
      setCurrentPath(db)
      setTab('overview')
      setSelection(null)
    } catch (caught) {
      setNotice(`${codeOf(caught)}：${messageOf(caught)}`)
    }
  }, [current])

  const migrate = useCallback(async () => {
    if (!current) return
    setBusy(true)
    try {
      await call('story.migrate', { path: current.path, projectId: current.projectId }, 90_000)
      setConfirmMigrate(false)
      setProjectStates((states) => ({ ...states, [current.path]: { schema: 24, needsMigration: false } }))
      const payload = await call<Record<string, unknown>>('story.overview', { path: current.path, projectId: current.projectId }, 15_000)
      setOverview(payload as Record<string, number | string>)
      setNotice('已升级到 schema v24。')
    } catch (caught) {
      setNotice(`${codeOf(caught)}：${messageOf(caught)}`)
    } finally {
      setBusy(false)
    }
  }, [current])

  /** 审阅里「整次重建」：先让用户挑这库的源文本，再就地覆盖重建。 */
  const chooseRebuildSource = useCallback(async () => {
    if (!current) return
    setBusy(true)
    try {
      const files = await sdk.request<string[]>('main', 'dialog.openFile', {
        title: '选择这本库的源文本（.md / .txt）',
        defaultPath: current.path.replace(/\.db$/i, '.md'),
      }, { timeoutMs: 5 * 60_000 })
      const source = Array.isArray(files) ? files.find((file) => /\.(md|txt)$/i.test(file)) : ''
      if (!source) return
      setRebuildSource(source)
    } catch (caught) {
      setNotice(`${codeOf(caught)}：${messageOf(caught)}`)
    } finally {
      setBusy(false)
    }
  }, [current])

  const rebuild = useCallback(async () => {
    if (!current || !rebuildSource) return
    setBusy(true)
    try {
      await call('story.jobs.start', {
        kind: 'build_text',
        path: current.path,
        args: { source: rebuildSource, db_path: current.path, overwrite: true },
      }, 30_000)
      setRebuildSource(null)
      setNotice('已开始重建；没变的段落会命中缓存，不会全额重算。')
      setTab('tasks')
    } catch (caught) {
      setNotice(`${codeOf(caught)}：${messageOf(caught)}`)
    } finally {
      setBusy(false)
    }
  }, [current, rebuildSource])

  /** 只读类审阅行：按 target_table 跳到能看它的那一页。 */
  const locate = useCallback((row: { target_table: string; target_id: number }) => {
    if (row.target_table === 'T1_2_entity') {
      setTab('entities')
      setSelection({ kind: 'entity', id: row.target_id, label: `实体 #${row.target_id}` })
    } else if (row.target_table === 'T2_1_beat') {
      setTab('beats')
      setSelection({ kind: 'beat', id: row.target_id, label: `情节点 #${row.target_id}` })
    } else if (row.target_table === 'T2_4_foreshadow') {
      setNotice(`伏笔 #${row.target_id}（库里没有单独的伏笔页，看小说的伏笔线得用 render/审阅报告）`)
    } else {
      setNotice(`这一行指向 ${row.target_table} #${row.target_id}`)
    }
  }, [])

  /* ------------------------------------------------------------ 渲染 */

  const pythonError = status?.python?.ok === false ? status.python.error : null
  const serviceError = status?.status.error ?? null
  const schema = current ? projectStates[current.path]?.schema : undefined
  const stale = typeof schema === 'number' && schema < 24

  return (
    <div className="app">
      <header className="bar">
        <span className="title">故事</span>
        <span className={`badge badge-${status?.status.state ?? 'idle'}`}>{status?.status.state ?? '未启动'}</span>
        {status?.status.state === 'running' ? (
          <span className="muted ready">
            已就绪 · 端口 {status.status.port} · schema {status.status.schema} · Python {status.python.version ?? '?'}
          </span>
        ) : null}
        <span className="spacer" />
        <button type="button" onClick={() => void refresh()} disabled={busy}>
          刷新
        </button>
        <button type="button" onClick={() => void sdk.request('main', 'settings.open', { section: 'story-settings' })}>
          设置
        </button>
      </header>

      {stale ? (
        <div className="banner">
          <span>
            这本库是 v{schema}，低于当前 schema v24：拍/场/稿件详情等面板可能读不出来。
          </span>
          <button type="button" onClick={() => setConfirmMigrate(true)}>
            升级到 v24…
          </button>
        </div>
      ) : null}

      {confirmMigrate && current ? (
        <div className="banner warn">
          <span>
            迁移会就地改写 <code>{current.name}</code> 的库文件（先在原目录创建并校验 .backup 备份）。确定升级？
          </span>
          <button type="button" className="primary" onClick={() => void migrate()} disabled={busy}>
            确认迁移
          </button>
          <button type="button" onClick={() => setConfirmMigrate(false)} disabled={busy}>
            取消
          </button>
        </div>
      ) : null}

      {rebuildSource && current ? (
        <div className="banner warn">
          <span>
            用 <code>{shortName(rebuildSource)}</code> 整本重建 <code>{current.name}</code>？
            未变的段落会命中缓存，不会全额重算；这会就地覆盖库文件。
          </span>
          <button type="button" className="primary" onClick={() => void rebuild()} disabled={busy}>
            确认重建
          </button>
          <button type="button" onClick={() => setRebuildSource(null)} disabled={busy}>
            取消
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="body-pad">
          <ErrorCard code={error.code} message={error.message} hint={error.hint} onRetry={() => void refresh()} />
        </div>
      ) : null}

      {!error && pythonError ? (
        <div className="body-pad">
          <ErrorCard
            code={pythonError.code}
            message={pythonError.message}
            hint={hintOf(pythonError)}
            onRetry={() => void retry()}
          />
        </div>
      ) : null}

      {!error && !pythonError && serviceError && !ready ? (
        <div className="body-pad">
          <ErrorCard
            code={serviceError.code}
            message={serviceError.message}
            hint={'检查故事服务配置后重试。'}
            onRetry={() => void retry()}
          />
        </div>
      ) : null}

      {notice ? <div className="body-pad muted">{notice}</div> : null}

      <div className="cols">
        <aside className="rail">
          <div className="rail-head">
            <span>故事库</span>
            <button type="button" onClick={() => void pickProject()}>
              打开…
            </button>
          </div>
          <div className="rail-list">
            {projects.map((project) => {
              const info = projectStates[project.path] ?? {}
              const broken = Boolean(info.error)
              return (
                <button
                  type="button"
                  key={project.path}
                  className={
                    (project.path === currentPath ? 'rail-item active' : 'rail-item') + (broken ? ' broken' : '')
                  }
                  title={broken ? `${info.error?.code}：${info.error?.message}` : project.path}
                  onClick={() => {
                    setCurrentPath(project.path)
                    setSelection(null)
                    setOverview(null)
                  }}
                >
                  <span className="rail-name">{project.name}</span>
                  <span className="rail-meta">
                    {broken ? '不可用' : typeof info.schema === 'number' ? `v${info.schema}` : '…'}
                  </span>
                </button>
              )
            })}
            {projects.length === 0 ? <div className="muted pad">还没有项目。点「打开…」选一本构建好的 .db。</div> : null}
          </div>
          <div className="rail-foot muted small">
            密钥：LLM {status?.settingsText.llm ?? '—'} · VLM {status?.settingsText.vlm ?? '—'} · 并发{' '}
            {status?.settingsText.maxWorkers ?? 2} · ffmpeg {status?.video ? (status.video.ffmpeg ? '✓' : '✗') : '…'} ·
            ffprobe {status?.video ? (status.video.ffprobe ? '✓' : '✗（OpenCV 兜底）') : '…'}
          </div>
        </aside>

        <main className="list">
          <div className="tabs">
            {TABS.map((item) => (
              <button
                type="button"
                key={item.id}
                className={tab === item.id ? 'tab active' : 'tab'}
                onClick={() => setTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          {!current ? (
            <div className="muted pad">从左边选一本故事库，或点「打开…」。</div>
          ) : (
            <div className="panes" key={dataVersion}>
              <div className="pane" hidden={tab !== 'overview'}>
                {overviewError ? <div className="error-text pad">{overviewError}</div> : <Overview overview={overview} />}
              </div>
              <div className="pane" hidden={tab !== 'entities'}>
                <Entities projectPath={current.path} selection={selection} onSelect={setSelection} />
              </div>
              <div className="pane" hidden={tab !== 'plotlines'}>
                <Plotlines projectPath={current.path} selection={selection} onSelect={setSelection} />
              </div>
              <div className="pane" hidden={tab !== 'beats'}>
                <Beats projectPath={current.path} selection={selection} onSelect={setSelection} />
              </div>
              <div className="pane" hidden={tab !== 'manuscripts'}>
                <Manuscripts projectPath={current.path} selection={selection} onSelect={setSelection} />
              </div>
              <div className="pane" hidden={tab !== 'review'}>
                <Review
                  projectPath={current.path}
                  selection={selection}
                  onSelect={setSelection}
                  onLocate={locate}
                  onRebuild={() => void chooseRebuildSource()}
                />
              </div>
              <div className="pane" hidden={tab !== 'tasks'}>
                <JobsPanel
                  project={current}
                  jobs={jobs}
                  cancelling={cancelling}
                  debug={status?.debug?.fake === true}
                  onStarted={() => setTab('tasks')}
                  onOpenSettings={openSettings}
                />
              </div>
            </div>
          )}
        </main>

        <aside className="detail-pane">
          <DetailPane selection={selection} projectPath={current?.path ?? null} />
        </aside>
      </div>

      <footer className="jobsbar muted">
        <JobBar jobs={jobs} cancelling={cancelling} onCancel={(id) => void cancelJob(id)} onOpenTasks={() => setTab('tasks')} />
        {status?.status.state === 'running' ? ` · 服务 v${status.status.version}` : ''}
      </footer>
    </div>
  )
}
