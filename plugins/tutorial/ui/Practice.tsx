import { useState } from 'react'
import { bridge } from '@storymaker/plugin-sdk'

export type Translate = (zh: string, en: string) => string

type Job = { id: string; state: string; result?: { db_path?: string } }

export async function createPractice(t: Translate, language: number, page: 'graph' | 'writing' | 'assistant') {
  const sdk = bridge()
  const title = t('练习故事库', 'Practice library')
  const file = await sdk.saveFile({ title, defaultName: title + '.db' })
  if (!file) return
  const dbPath = /\.db$/i.test(file) ? file : file + '.db'
  const created = await sdk.request<{ job: Job }>('plugin:story', 'story.createProject', {
    kind: 'init_story', dbPath, args: { title, kind: 'script', tutorial_locale: language ? 'en' : 'zh-CN' },
  }, { timeoutMs: 30000 })
  let job = created.job
  const deadline = Date.now() + 30000
  while (['queued', 'running'].includes(job.state) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 350))
    const result = await sdk.request<{ job: Job }>('plugin:story', 'story.tasks.detail', { id: job.id })
    job = result.job
  }
  if (job.state !== 'succeeded') throw new Error(job.state)
  await sdk.request('plugin:story', 'story.openGraph', {
    path: job.result?.db_path ?? dbPath, page: page === 'assistant' ? undefined : page, generation: page === 'assistant',
  }, { timeoutMs: 30000 })
}

export function CopyExample({ text, t }: { text: string; t: Translate }) {
  const [status, setStatus] = useState('')
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setStatus(t('已复制', 'Copied'))
    } catch {
      // Sandboxed plugin frames may lack Clipboard API permission.
      const field = document.createElement('textarea')
      field.value = text
      field.style.position = 'fixed'
      field.style.opacity = '0'
      const focused = document.activeElement
      document.body.append(field)
      field.select()
      let copied = false
      try { copied = document.execCommand('copy') } catch { /* Manual selection is still available. */ }
      finally {
        field.remove()
        if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
      }
      setStatus(copied ? t('已复制', 'Copied') : t('请选中文本后复制。', 'Select the text to copy it.'))
    }
  }
  return <div className="example">
    <code>{text}</code>
    <button onClick={copy}>{t('复制提示词', 'Copy prompt')}</button>
    <span role="status">{status}</span>
  </div>
}
