import { useState, useSyncExternalStore } from 'react'
import { sdk, messageOf } from './api'
import { jobSteps, type StoryJob } from './useStoryJob'
import { taskActivity, taskState } from '../../../packages/plugin-sdk/src/task-labels'

export function TaskManagerButton({ id }: { id?: string }) {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  const [error, setError] = useState('')
  const open = async () => {
    setError('')
    try {
      await sdk.request('plugin:tasks', 'tasks.open', id ? { provider: 'story', id } : undefined)
    } catch (cause) {
      setError(messageOf(cause))
    }
  }
  return <span className="task-manager-link">
    <button type="button" onClick={() => void open()}>{id ? (locale === 'en' ? 'View in Task Manager' : '在任务管理中查看') : (locale === 'en' ? 'Open Task Manager' : '打开任务管理')}</button>
    {error && <span className="error-text" role="alert">{error}</span>}
  </span>
}

export function TaskProgress({ id, job, cancelling = false, summary, label }: {
  id: string; job: StoryJob<unknown> | null; cancelling?: boolean; summary?: string; label?: string
}) {
  const locale = useSyncExternalStore(sdk.onLocaleChanged, sdk.getLocale)
  if (!id) return null
  const state = job?.state ?? 'queued'
  const stopping = (cancelling || job?.cancelRequested) && (state === 'queued' || state === 'running')
  const activity = state === 'running' ? taskActivity(job, locale) ||
    (locale === 'en' ? 'Starting the task' : '正在准备任务') : ''
  const steps = state === 'queued' ? { value: 0, max: 100 } : jobSteps(job)
  const progressLabel = label ?? (locale === 'en' ? 'Task progress' : '任务进度')
  const stateLabel = state === 'succeeded' && locale === 'zh-CN' ? '任务已完成' : taskState(stopping ? 'cancel_requested' : state, locale)
  return <div className="story-task-progress">
    <div role={summary || state === 'running' || state === 'queued' ? 'status' : undefined}>
      <strong>{summary || stateLabel}</strong>
      {activity && <span> · {activity}</span>}
      {!summary && steps.value !== undefined && <span> · {Math.round(100 * steps.value / steps.max)}%</span>}
    </div>
    {(steps.value !== undefined || state === 'running') && <progress {...steps} aria-label={progressLabel} />}
    <TaskManagerButton id={id} />
  </div>
}
