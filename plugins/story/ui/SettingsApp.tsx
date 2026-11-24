import { useCallback, useEffect, useState } from 'react'
import { call, codeOf, messageOf } from './api'

export function SettingsApp() {
  const [values, setValues] = useState({ deepseekKey: '', glmKey: '', pythonPath: '', maxWorkers: 2 })
  const [flags, setFlags] = useState({ hasDeepseekKey: false, hasGlmKey: false })
  const [message, setMessage] = useState('')
  const [error, setError] = useState<{ code: string; message: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const payload = await call<{
        settings: { pythonPath: string; maxWorkers: number; hasDeepseekKey: boolean; hasGlmKey: boolean }
      }>('story.settings.get', undefined, 20_000)
      setFlags({ hasDeepseekKey: payload.settings.hasDeepseekKey, hasGlmKey: payload.settings.hasGlmKey })
      setValues((current) => ({ ...current, pythonPath: payload.settings.pythonPath, maxWorkers: payload.settings.maxWorkers }))
    } catch (caught) {
      setError({ code: codeOf(caught), message: messageOf(caught) })
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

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
        <p className="muted">
          密钥只以环境变量交给守护进程，不写进日志、不落进作业事件。设置页只显示「已配置 / 未配置」。
        </p>
      </main>
    </div>
  )
}
