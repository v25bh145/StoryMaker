import { useEffect, useState } from 'react'
import { call, messageOf } from './api'

export interface StoryJob<Result> {
  id: string
  kind?: string
  state: 'queued' | 'running' | 'paused' | 'pausing' | 'succeeded' | 'failed' | 'cancelled'
  phase?: string
  activity?: string
  progress?: { done?: number; total?: number; percent?: number; note?: string }
  cancelRequested?: boolean
  result?: Result
  outputs?: string[]
  error?: { code?: string; message?: string }
}

export function isStoryJobActive(job: StoryJob<unknown> | null) {
  return !job || job.state === 'queued' || job.state === 'running' || job.state === 'pausing' || job.state === 'paused'
}

export function jobSteps(job: StoryJob<unknown> | null) {
  if (job?.state === 'succeeded') return { value: 100, max: 100 }
  const { done, total, percent } = job?.progress ?? {}
  if (typeof percent === 'number' && Number.isFinite(percent)) return { value: percent, max: 100 }
  return typeof done === 'number' && typeof total === 'number' && total > 0 ? { value: done, max: total } : {}
}

export function useStoryJob<Result>(id: string) {
  const [job, setJob] = useState<StoryJob<Result> | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!id) return
    let active = true
    let timer = 0
    setError('')
    const check = async () => {
      try {
        const { job: next } = await call<{ job: StoryJob<Result> }>('story.tasks.detail', { id }, 10_000)
        if (!active) return
        setJob(next)
        setError('')
        if (isStoryJobActive(next)) timer = window.setTimeout(() => void check(), 800)
      } catch (cause) {
        if (active) {
          setError(messageOf(cause))
          timer = window.setTimeout(() => void check(), 3_000)
        }
      }
    }
    void check()
    return () => { active = false; window.clearTimeout(timer) }
  }, [id, attempt])
  return { job: job?.id === id ? job : null, error, retry: () => setAttempt((value) => value + 1) }
}
