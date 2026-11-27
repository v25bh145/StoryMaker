import { useCallback, useEffect, useState } from 'react'
import { call, codeOf, messageOf, sdk } from './api'

type ModelKind = 'llm' | 'vlm'
interface ModelForm { provider: string; baseUrl: string; model: string; reasoning: string; key: string; clearKey?: boolean }
interface ModelSettings extends Omit<ModelForm, 'key'> { hasKey: boolean }
interface Provider { id: string; label: string; models: Array<{ id: string; thinking: string[] }> }
const emptyModel = { provider: '', baseUrl: '', model: '', reasoning: '', key: '' }
const effortLabels: Record<string, string> = { '': '模型默认', none: '关闭', enabled: '开启', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' }

export function SettingsApp() {
  const [values, setValues] = useState({ llm: emptyModel as ModelForm, vlm: emptyModel as ModelForm, pythonPath: '', maxWorkers: 2 })
  const [saved, setSaved] = useState<{ llm: ModelSettings; vlm: ModelSettings }>()
  const [providers, setProviders] = useState<Record<ModelKind, Provider[]>>({ llm: [], vlm: [] })
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState<{ code: string; message: string } | null>(null)
  const [projects, setProjects] = useState<Array<{ path: string; name: string; addedAt?: number }>>([])
  const [probes, setProbes] = useState<Record<string, { kind?: string; schemaVersion?: number; needsMigration?: boolean; title?: string }>>({})
  const [health, setHealth] = useState<{ apiVersion?: number; serviceVersion?: string; schemaVersion?: number; features?: string[] } | null>(null)

  const load = useCallback(async () => {
    try {
      const payload = await call<{
        modelProviders: Record<ModelKind, Provider[]>
        settings: { pythonPath: string; maxWorkers: number; llm: ModelSettings; vlm: ModelSettings }
      }>('story.settings.get', undefined, 20_000)
      const { llm, vlm, pythonPath, maxWorkers } = payload.settings
      setSaved({ llm, vlm })
      setProviders(payload.modelProviders)
      const form = ({ provider, baseUrl, model, reasoning }: ModelSettings) => ({ provider, baseUrl, model, reasoning, key: '' })
      setValues({ llm: form(llm), vlm: form(vlm), pythonPath, maxWorkers })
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
    setSaving(true)
    try {
      await call(
        'story.settings.set',
        {
          settings: {
            ...Object.fromEntries((['llm', 'vlm'] as const).map((kind) => {
              const { provider, baseUrl, model, reasoning, key, clearKey } = values[kind]
              return [kind, provider ? { provider, model, reasoning, ...(provider === 'custom' ? { baseUrl } : {}),
                ...(clearKey || key ? { key: clearKey ? '' : key } : {}) } : {}]
            })),
            pythonPath: values.pythonPath,
            maxWorkers: values.maxWorkers,
          },
        },
        20_000,
      )
      setMessage('已保存。新任务将使用已保存的模型配置。')
      await load()
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
    finally { setSaving(false) }
  }, [values, load])

  return (
    <div className="app">
      <header className="bar">
        <span className="title">故事设置</span>
      </header>
      <main className="body">
        <div className="card">
          {(['llm', 'vlm'] as const).map((kind) => {
            const value = values[kind]
            const update = (patch: Partial<ModelForm>) => setValues((current) => ({ ...current, [kind]: { ...current[kind], ...patch } }))
            const provider = providers[kind].find((entry) => entry.id === value.provider)
            const efforts = provider?.models.find((entry) => entry.id === value.model)?.thinking ?? []
            const hasKey = saved?.[kind].hasKey && saved[kind].provider === value.provider &&
              (value.provider !== 'custom' || value.baseUrl.trim().replace(/\/+$/, '') === saved[kind].baseUrl)
            return <fieldset className="model-settings" key={kind}>
              <legend>{kind === 'llm' ? 'LLM · 文本' : 'VLM · 视觉'}</legend>
              <label className="field"><span>提供商</span><select aria-label="提供商" value={value.provider} disabled={!saved || saving}
                onChange={(event) => {
                  const id = event.target.value
                  const choice = providers[kind].find((entry) => entry.id === id)
                  update({ provider: id, baseUrl: id === 'custom' ? saved?.[kind].baseUrl ?? '' : '',
                    model: choice?.models[0]?.id ?? (id === saved?.[kind].provider ? saved[kind].model : ''),
                    reasoning: '', key: '', clearKey: false })
                }}>
                <option value="" disabled>选择提供商</option>
                <option value="custom">自定义 API</option>
                {providers[kind].map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
              </select></label>
              {provider && <label className="field"><span>模型</span><select aria-label="模型" value={value.model} disabled={saving}
                onChange={(event) => update({ model: event.target.value, reasoning: '' })}>
                {provider.models.map((entry) => <option key={entry.id} value={entry.id}>{entry.id}</option>)}
              </select></label>}
              {value.provider === 'custom' && <>
                <label className="field"><span>API 地址</span><input type="url" value={value.baseUrl}
                  placeholder="https://example.com/v1" onChange={(event) => update({ baseUrl: event.target.value })} /></label>
                <label className="field"><span>模型</span><input value={value.model}
                  onChange={(event) => update({ model: event.target.value })} /></label>
              </>}
              {efforts.length > 0 && <label className="field"><span>思考强度</span><select aria-label="思考强度" value={value.reasoning} disabled={saving}
                onChange={(event) => update({ reasoning: event.target.value })}>
                {efforts.map((effort) => <option key={effort} value={effort}>{effortLabels[effort]}</option>)}
              </select></label>}
              <label className="field"><span>API 密钥{hasKey ? '（已配置）' : ''}</span><input type="password" autoComplete="off"
                value={value.key} disabled={!value.provider || value.clearKey} onChange={(event) => update({ key: event.target.value })} /></label>
              {hasKey && <label><input type="checkbox" checked={value.clearKey ?? false} onChange={(event) => update({ clearKey: event.target.checked })} /> 清除已保存密钥</label>}
            </fieldset>
          })}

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
            <button type="button" className="primary" disabled={!saved || saving} onClick={() => void save()}>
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
            <button type="button" onClick={() => void call('story.openNewProject').catch((cause) => setError({ code: codeOf(cause), message: messageOf(cause) }))}>新建故事库…</button>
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
          <p className="muted">StoryMaker 故事图谱 · storyDB serve v2 · 支持 schema 25。迁移前会自动提示备份。</p>
          {health && (
            <p className="muted">
              服务 apiVersion {health.apiVersion ?? '?'} · serviceVersion {health.serviceVersion ?? '?'} · schemaVersion {health.schemaVersion ?? '?'}
              {health.features?.length ? ` · ${health.features.join(' / ')}` : ''}
            </p>
          )}
          {health && Number(health.apiVersion) < 2 && <div className="banner warn">当前故事服务版本过旧，缺少 v2 接口；请升级 storyDB。</div>}
        </div>

        <p className="muted">
          密钥只以环境变量交给守护进程，不写进日志、不落进作业事件。设置页只显示「已配置 / 未配置」。
        </p>
      </main>
    </div>
  )
}
