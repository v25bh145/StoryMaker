import { useCallback, useEffect, useState } from 'react'
import { call, codeOf, messageOf, sdk } from './api'

export function SettingsApp() {
  const [values, setValues] = useState({ deepseekKey: '', glmKey: '', pythonPath: '', maxWorkers: 2 })
  const [flags, setFlags] = useState({ hasDeepseekKey: false, hasGlmKey: false })
  const [message, setMessage] = useState('')
  const [error, setError] = useState<{ code: string; message: string } | null>(null)
  const [building, setBuilding] = useState(false)
  const [newKind, setNewKind] = useState('novel')
  const [overwrite, setOverwrite] = useState(false)
  const [projects, setProjects] = useState<Array<{ path: string; name: string; addedAt?: number }>>([])
  const [probes, setProbes] = useState<Record<string, { kind?: string; schemaVersion?: number; needsMigration?: boolean; title?: string }>>({})
  const [health, setHealth] = useState<{ apiVersion?: number; serviceVersion?: string; schemaVersion?: number; features?: string[] } | null>(null)

  const load = useCallback(async () => {
    try {
      const payload = await call<{
        settings: { pythonPath: string; maxWorkers: number; hasDeepseekKey: boolean; hasGlmKey: boolean }
      }>('story.settings.get', undefined, 20_000)
      setFlags({ hasDeepseekKey: payload.settings.hasDeepseekKey, hasGlmKey: payload.settings.hasGlmKey })
      setValues((current) => ({ ...current, pythonPath: payload.settings.pythonPath, maxWorkers: payload.settings.maxWorkers }))
      const list = await call<{ projects: Array<{ path: string; name: string; addedAt?: number }> }>('story.projects.list', undefined, 10_000)
      setProjects(list.projects ?? [])
      try {
        const healthPayload = await call<{ apiVersion?: number; serviceVersion?: string; schemaVersion?: number; features?: string[] }>('story.service.health', undefined, 20_000)
        setHealth(healthPayload ?? null)
      } catch { setHealth(null) }
      if ((list.projects ?? []).length > 0) {
        const result = await call<{ results: Array<{ path: string; kind?: string; schemaVersion?: number; needsMigration?: boolean; title?: string }> }>('story.probePaths', { paths: list.projects.map((item) => item.path) }, 20_000)
        setProbes(Object.fromEntries((result.results ?? []).map((item) => [item.path, item])))
      } else setProbes({})
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])


  const build = useCallback(async (mode: 'text' | 'video') => {
    setError(null)
    setMessage('')
    setBuilding(true)
    try {
      const files = await sdk.request<string[]>('main', 'dialog.openFile', { title: mode === 'text' ? '选择要构建的文本' : '选择要构建的视频' }, { timeoutMs: 5 * 60_000 })
      const pattern = mode === 'text' ? /\.(md|txt)$/i : /\.(mp4|mov|mkv|m4v|webm)$/i
      const source = (files ?? []).find((file) => pattern.test(file))
      if (!source) {
        setMessage(mode === 'text' ? '请选择 .md 或 .txt 文件。' : '请选择 .mp4/.mov/.mkv/.webm 文件。')
        return
      }
      const out = source.replace(/\.[^.]+$/, '.db')
      await call('story.jobs.start', { kind: mode === 'text' ? 'build_text' : 'build_video', dbPath: out, args: { source, overwrite, kind: newKind } }, 30_000)
      setMessage(`已提交${mode === 'text' ? '文本' : '视频'}建库任务：${out}`)
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    } finally {
      setBuilding(false)
    }
  }, [newKind, overwrite])


  const reveal = useCallback(async (path: string) => {
    try { await sdk.request('main', 'fs.reveal', { path }) } catch (caught) { setError({ code: codeOf(caught), message: messageOf(caught) }) }
  }, [])

  const openRecent = useCallback(async (path: string) => {
    try {
      await call('story.projects.add', { path }, 20_000)
      await call('story.openGraph', { path }, 20_000)
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [])

  const removeRecent = useCallback(async (path: string) => {
    try {
      await call('story.projects.remove', { path }, 10_000)
      await load()
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [load])

  const migrate = useCallback(async (path: string) => {
    const confirmed = await sdk.confirm({ title: '迁移故事库', message: '迁移会升级 schema，建议先备份。继续？', buttons: ['取消', '迁移'], cancelId: 0, defaultId: 0 })
    if (confirmed !== 1) return
    try {
      setMessage('正在迁移…')
      await call('story.migrate', { path }, 60_000)
      setMessage('迁移完成。')
      await load()
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [load])

  const openExisting = useCallback(async () => {
    try {
      const files = await sdk.request<string[]>('main', 'dialog.openFile', { title: '打开故事库', filters: [{ name: 'storyDB', extensions: ['db'] }] }, { timeoutMs: 5 * 60_000 })
      const path = (files ?? [])[0]
      if (!path) return
      const probe = await call<{ results: Array<{ path: string; kind?: string }> }>('story.probePaths', { paths: [path] }, 20_000)
      if (probe.results?.[0]?.kind !== 'story') {
        setMessage('这个文件不是 storyDB 故事库。')
        return
      }
      await openRecent(path)
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [openRecent])

  const save = useCallback(async () => {
    setError(null)
    setMessage('')
    try {
      await call(
        'story.settings.set',
        {
          settings: {
            ...(values.deepseekKey ? { deepseekKey: values.deepseekKey } : {}),
            ...(values.glmKey ? { glmKey: values.glmKey } : {}),
            pythonPath: values.pythonPath,
            maxWorkers: values.maxWorkers,
          },
        },
        20_000,
      )
      setValues((current) => ({ ...current, deepseekKey: '', glmKey: '' }))
      setMessage('已保存，服务会在下次使用时用新配置重启。')
      await load()
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [values, load])

  return (
    <div className="app">
      <header className="bar">
        <span className="title">故事设置</span>
      </header>
      <main className="body">
        <div className="card">
          <label className="field">
            <span>DeepSeek 密钥{flags.hasDeepseekKey ? '（已配置，留空不改）' : ''}</span>
            <input
              type="password"
              value={values.deepseekKey}
              placeholder={flags.hasDeepseekKey ? '••••••' : 'sk-…'}
              onChange={(event) => setValues({ ...values, deepseekKey: event.target.value })}
            />
          </label>
          <label className="field">
            <span>GLM 密钥{flags.hasGlmKey ? '（已配置，留空不改）' : ''}</span>
            <input
              type="password"
              value={values.glmKey}
              placeholder={flags.hasGlmKey ? '••••••' : '供视频链路使用'}
              onChange={(event) => setValues({ ...values, glmKey: event.target.value })}
            />
          </label>
          <label className="field">
            <span>Python 路径（留空用内置运行时）</span>
            <input
              type="text"
              value={values.pythonPath}
              placeholder="/path/to/.venv/bin/python"
              onChange={(event) => setValues({ ...values, pythonPath: event.target.value })}
            />
          </label>
          <label className="field">
            <span>并发作业上限</span>
            <input
              type="number"
              min={1}
              max={8}
              value={values.maxWorkers}
              onChange={(event) => setValues({ ...values, maxWorkers: Number(event.target.value) })}
            />
          </label>
          <div className="row">
            <button type="button" className="primary" onClick={() => void save()}>
              保存
            </button>
            <span className="muted">{message}</span>
          </div>
          {error ? (
            <div className="error-text">
              {error.code}：{error.message}
            </div>
          ) : null}
        </div>

        <div className="card">
          <p className="eyebrow">故事库</p>
          <div className="row">
            <button type="button" onClick={() => void openExisting()}>打开已有库…</button>
          </div>
          {projects.length === 0 ? <p className="muted">还没有最近打开的故事库。</p> : (
            <div className="recent-list">
              {projects.map((project) => {
                const probe = probes[project.path]
                return (
                  <div className="recent-row" key={project.path}>
                    <div>
                      <strong>{probe?.title || project.name}</strong>
                      <p className="muted">{project.path}</p>
                      <span className="muted">{probe?.kind === 'story' ? `schema ${probe.schemaVersion ?? '?'}` : '无法读取'}{probe?.needsMigration ? ' · 需要迁移' : ''}</span>
                    </div>
                    <div className="row">
                      <button type="button" onClick={() => void openRecent(project.path)}>打开图谱</button>
                      {probe?.needsMigration ? <button type="button" onClick={() => void migrate(project.path)}>迁移</button> : null}
                      <button type="button" onClick={() => void reveal(project.path)}>在文件夹显示</button>
                      <button type="button" onClick={() => void removeRecent(project.path)}>移除</button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="card">
          <p className="eyebrow">关于</p>
          <p className="muted">StoryMaker 故事图谱 · storyDB serve v2 · 支持 schema 24。迁移前会自动提示备份。</p>
          {health && (
            <p className="muted">
              服务 apiVersion {health.apiVersion ?? '?'} · serviceVersion {health.serviceVersion ?? '?'} · schemaVersion {health.schemaVersion ?? '?'}
              {health.features?.length ? ` · ${health.features.join(' / ')}` : ''}
            </p>
          )}
          {health && Number(health.apiVersion) < 2 && <div className="banner warn">当前故事服务版本过旧，缺少 v2 接口；请升级 storyDB。</div>}
        </div>

        <div className="card">
          <p className="eyebrow">新建故事库</p>
          <p className="muted">从文本或视频建库。输出与源文件同名的 .db；任务提交后可在「任务管理」窗口查看进度。</p>
          <label className="field">
            <span>作品类型</span>
            <select value={newKind} onChange={(event) => setNewKind(event.target.value)}>
              {['novel','short_story','script','treatment','outline','synopsis','template'].map((kind) => <option key={kind} value={kind}>{kind}</option>)}
            </select>
          </label>
          <label className="row"><input type="checkbox" checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)} /> 覆盖已有同名库</label>
          <div className="row">
            <button type="button" onClick={() => void build('text')} disabled={building}>从文本建库…</button>
            <button type="button" onClick={() => void build('video')} disabled={building}>从视频建库…</button>
          </div>
        </div>
        <p className="muted">
          密钥只以环境变量交给守护进程，不写进日志、不落进作业事件。设置页只显示「已配置 / 未配置」。
        </p>
      </main>
    </div>
  )
}
