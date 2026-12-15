import { useCallback, useEffect, useRef, useState } from 'react'
import { useStoryLocale } from './locale'
import { call, codeOf, messageOf, sdk } from './api'

type ModelKind = 'llm' | 'vlm'
interface ModelLimits { contextTokens?: number; maxOutputTokens?: number }
interface ListedModel extends ModelLimits { id: string }
interface ModelForm { provider: string; baseUrl: string; model: string; reasoning: string; key: string; clearKey?: boolean; contextTokens?: string; maxOutputTokens?: string }
interface ModelSettings extends Omit<ModelForm, 'key' | keyof ModelLimits>, ModelLimits { hasKey: boolean }
interface Provider { id: string; label: string; models: Array<ListedModel & { thinking: string[] }> }
const emptyModel = { provider: '', baseUrl: '', model: '', reasoning: '', key: '' }
const limitFields = ['contextTokens', 'maxOutputTokens'] as const
const limitForm = (limits?: ModelLimits) => ({
  contextTokens: limits?.contextTokens?.toString() ?? '', maxOutputTokens: limits?.maxOutputTokens?.toString() ?? '',
})
const effortLabels: Record<string, [string, string]> = {
  '': ['模型默认', 'Model default'], none: ['关闭', 'Off'], enabled: ['开启', 'On'],
  low: ['低', 'Low'], medium: ['中', 'Medium'], high: ['高', 'High'], xhigh: ['很高', 'Very high'], max: ['最高', 'Maximum'],
}

export function SettingsApp() {
  const t = useStoryLocale()
  const [values, setValues] = useState({ llm: emptyModel as ModelForm, vlm: emptyModel as ModelForm, pythonPath: '', maxWorkers: 2 })
  const [saved, setSaved] = useState<{ llm: ModelSettings; vlm: ModelSettings }>()
  const [providers, setProviders] = useState<Record<ModelKind, Provider[]>>({ llm: [], vlm: [] })
  const [modelLists, setModelLists] = useState<Partial<Record<ModelKind, { models?: ListedModel[]; loading?: boolean; error?: string }>>>({})
  const [manualModels, setManualModels] = useState<Partial<Record<ModelKind, boolean>>>({})
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<[string, string]>()
  const [error, setError] = useState<{ code: string; message: string } | null>(null)
  const [projects, setProjects] = useState<Array<{ path: string; name: string; addedAt?: number }>>([])
  const [probes, setProbes] = useState<Record<string, { kind?: string; schemaVersion?: number; needsMigration?: boolean; title?: string }>>({})
  const projectRequest = useRef(0)

  const loadSettings = useCallback(async () => {
    const payload = await call<{
      modelProviders: Record<ModelKind, Provider[]>
      settings: { pythonPath: string; maxWorkers: number; llm: ModelSettings; vlm: ModelSettings }
    }>('story.settings.get', undefined, 20_000)
    const { llm, vlm, pythonPath, maxWorkers } = payload.settings
    setSaved({ llm, vlm })
    setProviders(payload.modelProviders)
    const form = ({ provider, baseUrl, model, reasoning, ...limits }: ModelSettings) => ({
      provider, baseUrl, model, reasoning, key: '', ...limitForm(limits),
    })
    setValues({ llm: form(llm), vlm: form(vlm), pythonPath, maxWorkers })
  }, [])

  const loadProjects = useCallback(async () => {
    const request = ++projectRequest.current
    const { projects = [] } = await call<{ projects: Array<{ path: string; name: string; addedAt?: number }> }>('story.projects.list', undefined, 10_000)
    if (request !== projectRequest.current) return
    setProjects(projects)
    if (projects.length === 0) {
      setProbes({})
      return
    }
    const { results = [] } = await call<{ results: Array<{ path: string; kind?: string; schemaVersion?: number; needsMigration?: boolean; title?: string }> }>(
      'story.probePaths', { paths: projects.map((item) => item.path) }, 20_000,
    )
    if (request === projectRequest.current) setProbes(Object.fromEntries(results.map((item) => [item.path, item])))
  }, [])

  useEffect(() => {
    const showError = (cause: unknown) => setError({ code: codeOf(cause), message: messageOf(cause) })
    const unsubscribe = sdk.onEvent('story.projects.changed', () => void loadProjects().catch(showError))
    void Promise.all([loadSettings(), loadProjects()]).catch(showError)
    return unsubscribe
  }, [loadSettings, loadProjects])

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
      await loadProjects()
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [loadProjects])

  const migrate = useCallback(async (path: string) => {
    const confirmed = await sdk.confirm({ title: t('迁移故事库', 'Update Story Library'), message: t('将在原目录创建并校验 .backup 备份后升级。继续？', 'Create and verify a .backup file beside the library before updating. Continue?'), buttons: [t('取消', 'Cancel'), t('迁移', 'Update')], cancelId: 0, defaultId: 0 })
    if (confirmed !== 1) return
    try {
      setMessage(['正在迁移…', 'Updating…'])
      await call('story.migrate', { path }, 60_000)
      setMessage(['迁移完成。', 'Library updated.'])
      await loadProjects()
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [loadProjects, t])

  const openExisting = useCallback(async () => {
    try {
      const files = await sdk.request<string[]>('main', 'dialog.openFile', { title: t('打开故事库', 'Open Story Library'), filters: [{ name: 'storyDB', extensions: ['db'] }] }, { timeoutMs: 5 * 60_000 })
      const path = (files ?? [])[0]
      if (!path) return
      const probe = await call<{ results: Array<{ path: string; kind?: string }> }>('story.probePaths', { paths: [path] }, 20_000)
      if (probe.results?.[0]?.kind !== 'story') {
        setMessage(['这个文件不是 storyDB 故事库。', 'This file is not a StoryDB library.'])
        return
      }
      await openRecent(path)
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [openRecent, t])

  const fetchModels = async (kind: ModelKind) => {
    const { baseUrl, key, clearKey, model } = values[kind]
    setModelLists((current) => ({ ...current, [kind]: { loading: true } }))
    try {
      const { models } = await call<{ models: ListedModel[] }>('story.settings.models', { kind, baseUrl, key, clearKey }, 15_000)
      setModelLists((current) => ({ ...current, [kind]: { models } }))
      setManualModels((current) => ({ ...current, [kind]: false }))
      const selected = model ? models.find((entry) => entry.id === model) : models.length === 1 ? models[0] : undefined
      if (selected) setValues((current) => {
        const discovered = Object.fromEntries(limitFields.flatMap((field) => selected[field] ? [[field, String(selected[field])]] : []))
        return { ...current, [kind]: { ...current[kind], model: selected.id, ...discovered } }
      })
    } catch (cause) {
      setModelLists((current) => ({ ...current, [kind]: { error: messageOf(cause) } }))
    }
  }

  const save = useCallback(async () => {
    setError(null)
    setMessage(undefined)
    setSaving(true)
    try {
      if (!Number.isInteger(values.maxWorkers) || values.maxWorkers < 1 || values.maxWorkers > 8) {
        throw new Error(t('任务并发数必须是 1 至 8 之间的整数。', 'Concurrent tasks must be a whole number from 1 to 8.'))
      }
      for (const kind of ['llm', 'vlm'] as const) {
        if (values[kind].provider === 'custom' && limitFields.some((field) => {
          const value = values[kind][field]
          return value && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
        })) {
          throw new Error(t('Token 上限必须是正整数。', 'Token limits must be positive integers.'))
        }
      }
      await call(
        'story.settings.set',
        {
          settings: {
            ...Object.fromEntries((['llm', 'vlm'] as const).map((kind) => {
              const { provider, baseUrl, model, reasoning, key, clearKey, contextTokens, maxOutputTokens } = values[kind]
              return [kind, provider ? { provider, model, reasoning, ...(provider === 'custom' ? { baseUrl, contextTokens, maxOutputTokens } : {}),
                ...(clearKey || key ? { key: clearKey ? '' : key } : {}) } : {}]
            })),
            pythonPath: values.pythonPath,
            maxWorkers: values.maxWorkers,
          },
        },
        20_000,
      )
      setMessage(['已保存。新任务将使用已保存的模型配置。', 'Saved. New tasks will use these model settings.'])
      await loadSettings()
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
    finally { setSaving(false) }
  }, [values, loadSettings, t])

  return (
    <div className="app">
      <header className="bar story-settings-head">
        <h1 className="title">{t('故事设置', 'Story Settings')}</h1>
        <div className="row">
          <button type="button" onClick={() => void openExisting()}>{t('打开已有库…', 'Open Existing Library…')}</button>
          <button type="button" onClick={() => void call('story.openNewProject').catch((cause) => setError({ code: codeOf(cause), message: messageOf(cause) }))}>{t('新建故事库…', 'New Story Library…')}</button>
        </div>
      </header>
      <main className="body">
        <div className="card">
          {(['llm', 'vlm'] as const).map((kind) => {
            const value = values[kind]
            const list = modelLists[kind]
            const custom = value.provider === 'custom'
            const update = (patch: Partial<ModelForm>) => {
              if (Object.keys(patch).some((key) => ['provider', 'baseUrl', 'key', 'clearKey'].includes(key))) {
                setModelLists((current) => ({ ...current, [kind]: undefined }))
              }
              setValues((current) => ({ ...current, [kind]: { ...current[kind], ...patch } }))
            }
            const provider = providers[kind].find((entry) => entry.id === value.provider)
            const currentModel = provider?.models.find((entry) => entry.id === value.model)
            const models = provider?.models ?? list?.models ?? []
            const manual = custom && (manualModels[kind] || !models.some((entry) => entry.id === value.model))
            const efforts = currentModel?.thinking ?? []
            const chooseModel = (id: string) => {
              if (id === value.model) return
              const selected = list?.models?.find((entry) => entry.id === id)
                ?? [...providers.llm, ...providers.vlm].flatMap((entry) => entry.models).find((entry) => entry.id === id)
              update({ model: id, ...limitForm(selected) })
            }
            const hasKey = saved?.[kind].hasKey && saved[kind].provider === value.provider &&
              (value.provider !== 'custom' || value.baseUrl.trim().replace(/\/+$/, '') === saved[kind].baseUrl.replace(/\/+$/, ''))
            return <fieldset className="model-settings" key={kind} disabled={!saved || saving || list?.loading}>
              <legend>{kind === 'llm' ? t('LLM · 文本', 'LLM · Text') : t('VLM · 视觉', 'VLM · Vision')}</legend>
              <label className="field"><span>{t('提供商', 'Provider')}</span><select aria-label={t('提供商', 'Provider')} value={value.provider} disabled={!saved || saving}
                onChange={(event) => {
                  const id = event.target.value
                  const choice = providers[kind].find((entry) => entry.id === id)
                  const initial = id === saved?.[kind].provider ? saved[kind] : undefined
                  setManualModels((current) => ({ ...current, [kind]: false }))
                  update({ provider: id, baseUrl: id === 'custom' ? saved?.[kind].baseUrl ?? '' : '',
                    model: initial?.model ?? choice?.models[0]?.id ?? '', ...limitForm(initial),
                    reasoning: '', key: '', clearKey: false })
                }}>
                <option value="" disabled>{t('选择提供商', 'Choose a provider')}</option>
                <option value="custom">{t('自定义 API', 'Custom API')}</option>
                {providers[kind].map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
              </select></label>
              {custom && <>
                <label className="field"><span>{t('API 地址', 'API address')}</span><input type="url" value={value.baseUrl}
                  placeholder="https://example.com/v1" onChange={(event) => update({ baseUrl: event.target.value, ...limitForm() })} /></label>
                <button type="button" disabled={!value.baseUrl.trim()} onClick={() => void fetchModels(kind)}>
                  {list?.loading ? t('正在获取模型…', 'Fetching Models…') : t('获取模型', 'Fetch Models')}
                </button>
                {list?.error && <p role="alert" className="error-text">{list.error}</p>}
                {list?.models && <p role="status" className="muted">
                  {list.models.length ? t(`已获取 ${list.models.length} 个模型`, `Found ${list.models.length} models`) : t('服务未列出模型，可以直接填写模型名称。', 'The provider returned no models. You can enter a model name.')}
                </p>}
              </>}
              {(provider || models.length > 0) && <label className="field"><span>{t('模型', 'Model')}</span>
                <select aria-label={t('模型', 'Model')} value={manual ? '' : value.model} onChange={(event) => {
                  const id = event.target.value
                  if (custom) {
                    setManualModels((current) => ({ ...current, [kind]: !id }))
                    if (id) chooseModel(id)
                  } else update({ model: id, reasoning: '' })
                }}>
                  {custom && <option value="">{t('手动填写模型名称', 'Enter model name manually')}</option>}
                  {models.map(({ id }) => <option key={id} value={id}>{id}</option>)}
                </select>
              </label>}
              {manual && <label className="field"><span>{t('模型名称', 'Model name')}</span><input value={value.model}
                placeholder={t('填写模型名称', 'Enter the model name')} onChange={(event) => chooseModel(event.target.value)} /></label>}
              {value.provider && <div className="model-limits">
                {limitFields.map((field) => <label className="field" key={field}>
                  <span>{field === 'contextTokens' ? t('上下文窗口（token）', 'Context window (tokens)') : t('最大输出（token）', 'Maximum output (tokens)')}</span>
                  <input type="number" min={1} step={1} readOnly={value.provider !== 'custom'}
                    value={currentModel?.[field] ?? value[field] ?? ''} placeholder={t('自动或手动填写', 'Auto or enter a limit')}
                    onChange={(event) => update({ [field]: event.target.value })} />
                </label>)}
              </div>}
              {efforts.length > 0 && <label className="field"><span>{t('思考强度', 'Reasoning effort')}</span><select aria-label={t('思考强度', 'Reasoning effort')} value={value.reasoning} disabled={saving}
                onChange={(event) => update({ reasoning: event.target.value })}>
                {efforts.map((effort) => <option key={effort} value={effort}>{t(...effortLabels[effort])}</option>)}
              </select></label>}
              <label className="field"><span>{t('API 密钥', 'API key')}{hasKey ? t('（已配置）', ' (saved)') : ''}</span><input type="password" autoComplete="off"
                value={value.key} disabled={!value.provider || value.clearKey} onChange={(event) => update({ key: event.target.value })} /></label>
              {hasKey && <label><input type="checkbox" checked={value.clearKey ?? false} onChange={(event) => update({ clearKey: event.target.checked })} /> {t('清除已保存密钥', 'Clear the saved key')}</label>}
            </fieldset>
          })}

          <label className="field">
            <span>{t('Python 路径（留空用内置运行时）', 'Python path (leave blank to use the built-in runtime)')}</span>
            <input
              type="text"
              value={values.pythonPath}
              placeholder="/path/to/.venv/bin/python"
              onChange={(event) => setValues({ ...values, pythonPath: event.target.value })}
            />
          </label>
          <label className="field">
            <span>{t('任务并发数', 'Concurrent tasks')}</span>
            <input
              type="number"
              min={1}
              max={8}
              value={values.maxWorkers}
              onChange={(event) => setValues({ ...values, maxWorkers: Number(event.target.value) })}
            />
          </label>
          <div className="row">
            <button type="button" className="primary" disabled={!saved || saving || Object.values(modelLists).some((list) => list?.loading)} onClick={() => void save()}>
              {t('保存', 'Save')}
            </button>
            <span className="muted">{message && t(...message)}</span>
          </div>
          {error ? (
            <div className="error-text">
              {error.code}：{error.message}
            </div>
          ) : null}
        </div>

        <div className="card">
          <p className="eyebrow">{t('故事库', 'Story libraries')}</p>
          {projects.length === 0 ? <p className="muted">{t('还没有最近打开的故事库。', 'No recent story libraries.')}</p> : (
            <div className="recent-list">
              {projects.map((project) => {
                const probe = probes[project.path]
                return (
                  <div className="recent-row" key={project.path}>
                    <div>
                      <strong>{probe?.title || project.name}</strong>
                      <p className="muted">{project.path}</p>
                      <span className="muted">{probe?.kind === 'story' ? t(`库版本 ${probe.schemaVersion ?? '?'}`, `Library version ${probe.schemaVersion ?? '?'}`) : t('无法读取', 'Unavailable')}{probe?.needsMigration ? t(' · 需要迁移', ' · Update required') : ''}</span>
                    </div>
                    <div className="row">
                      <button type="button" onClick={() => void openRecent(project.path)}>{t('打开图谱', 'Open Graph')}</button>
                      {probe?.needsMigration ? <button type="button" onClick={() => void migrate(project.path)}>{t('迁移', 'Update')}</button> : null}
                      <button type="button" onClick={() => void reveal(project.path)}>{t('在文件夹显示', 'Show in Folder')}</button>
                      <button type="button" onClick={() => void removeRecent(project.path)}>{t('移除', 'Remove')}</button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <p className="muted">{t('模型密钥保存在此设备上。保存后可以替换或清除密钥。',
          'Model keys are saved on this device. You can replace or clear a saved key here.')}</p>
      </main>
    </div>
  )
}
