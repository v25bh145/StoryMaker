import { useEffect, useState } from 'react'
import { call, messageOf } from './api'

export interface StoryJob<Result> {
  id: string
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  phase?: string
  result?: Result
  error?: { message?: string }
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
        if (next.state === 'running' || next.state === 'queued') timer = window.setTimeout(() => void check(), 800)
      } catch (cause) {
        if (active) setError(messageOf(cause))
      }
    }
    void check()
    return () => { active = false; window.clearTimeout(timer) }
  }, [id, attempt])
  return { job: job?.id === id ? job : null, error, retry: () => setAttempt((value) => value + 1) }
}
